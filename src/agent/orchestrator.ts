import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { Clock } from "../clock";
import type { Config } from "../config";
import { describeLlmError, type Llm } from "../llm/client";
import { compileMemory, renderMemory, type MemoryPacket } from "../memory/recall";
import type { EpisodeRow, Store } from "../memory/store";
import type { SearchService } from "../search/service";
import type { SearchOutcome } from "../search/types";
import { formatLongNow, formatOffset, isValidTimeZone } from "../time/tz";
import { planRows, renderVerification, verifyClaims } from "../verify/engine";
import type { AgentEvent, Emit, TurnTrace, VerifyRow } from "./events";
import { runAgentLoop } from "./loop";
import { WEB_SEARCH_TOOL, nativeSearchTool, systemBlocks } from "./prompts";
import { routeTurn, type PlannedSearch, type Route } from "./router";
import { SourceRegistry, formatOutcomeForModel, type TurnSource } from "./sources";

export interface AgentDeps {
  config: Config;
  store: Store;
  llm: Llm;
  /** null → Anthropic server-side search. */
  search: SearchService | null;
  clock: Clock;
  /** Called after an episode is stored; schedules write-behind extraction. */
  onEpisodeComplete?: (episodeId: string) => void;
}

export interface TurnInput {
  threadId?: string | null;
  message: string;
  tz?: string | null;
  origin?: string;
}

export interface TurnResult {
  threadId: string;
  episodeId: string;
  answer: string;
  trace: TurnTrace;
}

const HISTORY_EPISODES = 8;
const PREFETCH_TIMEOUT_MS = 4500;
const VERIFY_PREFETCH_TIMEOUT_MS = 7000;

export class Agent {
  constructor(private deps: AgentDeps) {}

  /**
   * One turn, end to end:
   *   persist question → compile memory (ms) → route (µs) → search-ahead and
   *   claim verification in parallel → stream the answer → persist answer,
   *   evidence and trace → schedule extraction (off the critical path).
   */
  async runTurn(input: TurnInput, emit: Emit, signal?: AbortSignal): Promise<TurnResult> {
    const { store, config, clock } = this.deps;
    const t0 = performance.now();
    const wall0 = Date.now();
    const now = clock.now();
    const tz = isValidTimeZone(input.tz) ? input.tz : config.defaultTz;
    const message = input.message.trim();

    // 1. Persist the question before anything can fail: "what did I ask" must
    //    be answerable even for turns that errored.
    let thread = input.threadId ? store.getThread(input.threadId) : undefined;
    if (!thread) thread = store.createThread(titleFrom(message), now, input.threadId ?? undefined);
    const history = store.threadEpisodes(thread.id, HISTORY_EPISODES).filter((e) => e.status === "complete" && e.answer);
    const episode = store.createEpisode({ threadId: thread.id, askedAt: now, tz, question: message, origin: input.origin });
    emit({ type: "turn", threadId: thread.id, episodeId: episode.id, askedAt: now });

    const registry = new SourceRegistry();
    const traceSearches: TurnTrace["searches"] = [];
    let route: Route | undefined;
    let memory: MemoryPacket | undefined;

    try {
      // 2. Memory.
      emit({ type: "status", phase: "recall", label: "Checking memory…" });
      memory = compileMemory(store, { text: message, now, tz, excludeEpisodeIds: [episode.id, ...history.map((h) => h.id)] });
      emit(memoryEvent(memory));

      // 3. Route.
      const clientSearch = this.deps.search !== null;
      route = routeTurn(message, memory, { now, tz, clientSearch });
      emit({ type: "route", intent: route.intents, effort: route.effort, prefetch: route.prefetch.length, reasons: route.reasons });

      // 4. Stale-while-revalidate: show what we said then immediately, then
      //    verify while the user is already reading.
      let verifyRows: VerifyRow[] | null = null;
      if (route.verify) {
        verifyRows = planRows(route.verify.claims);
        emit({ type: "verify_plan", since: route.verify.since, rows: verifyRows });
      }

      // 5. Search-ahead (and verification evidence) in parallel.
      const tPrefetch = performance.now();
      let prefetchBlock = "";
      let searchMs: number | undefined;
      let verificationBlock = "";
      if (route.prefetch.length && this.deps.search) {
        emit({ type: "status", phase: route.verify ? "verify" : "prefetch", label: route.verify ? "Re-checking what I told you…" : "Searching ahead…" });
        const outcomes = await this.prefetch(route.prefetch, route.verify ? "verify" : "prefetch", episode.id, emit, signal, route.verify ? VERIFY_PREFETCH_TIMEOUT_MS : PREFETCH_TIMEOUT_MS);
        const blocks: string[] = [];
        const evidence: TurnSource[] = [];
        for (const o of outcomes) {
          const added = registry.addOutcome(o);
          evidence.push(...added);
          if (added.length) emit({ type: "sources", sources: added });
          traceSearches.push({ query: o.request.query, lane: route.verify ? "verify" : "prefetch", ms: o.latencyMs, results: added.length, cached: o.fromCache });
          blocks.push(formatOutcomeForModel(o, added, tz));
        }
        prefetchBlock = `<prefetched_search>\n${blocks.join("\n\n---\n\n")}\n</prefetched_search>`;
        searchMs = Math.round(performance.now() - tPrefetch);

        if (route.verify && verifyRows) {
          const tVerify = performance.now();
          emit({ type: "status", phase: "verify", label: "Comparing old claims with fresh evidence…" });
          verifyRows = await verifyClaims(
            { claims: route.verify.claims, evidence: dedupeSources(evidence), llm: this.deps.llm, model: config.backgroundModel, tz, signal },
            registry,
          );
          emit({ type: "verify_result", rows: verifyRows });
          verificationBlock = renderVerification(verifyRows, tz);
          (route as Route & { verifyMs?: number }).verifyMs = Math.round(performance.now() - tVerify);
        }
      }
      const prefetchMs = route.prefetch.length ? searchMs : undefined;

      // 6. The model.
      emit({ type: "status", phase: "thinking", label: route.intents.includes("smalltalk") ? "…" : "Thinking…" });
      const context = [
        "<turn_context>",
        `<now>${formatLongNow(now, tz)} (${tz}, ${formatOffset(now, tz)})</now>`,
        clientSearch ? "" : "<search_mode>Server-side search: each web_search call runs one query; cite results by their bracketed numbers as they appear in the answer.</search_mode>",
        renderMemory(memory, now, tz),
        prefetchBlock,
        verificationBlock,
        // A short reminder next to the question: models with weaker
        // instruction-following drop citations from long system prompts.
        prefetchBlock || verificationBlock ? "<reminder>Cite each fact you take from the sources above with its [n] number, inline, including in tables.</reminder>" : "",
        "</turn_context>",
        `<user_message>\n${message}\n</user_message>`,
      ]
        .filter(Boolean)
        .join("\n");

      const messages: BetaMessageParam[] = [...historyMessages(history), { role: "user", content: context }];
      const result = await runAgentLoop({
        llm: this.deps.llm,
        model: config.model,
        system: systemBlocks(),
        tools: [clientSearch ? WEB_SEARCH_TOOL : nativeSearchTool(tz)],
        messages,
        effort: route.effort,
        search: this.deps.search,
        registry,
        episodeId: episode.id,
        tz,
        emit,
        signal,
      });

      // 7. Persist.
      const answer = result.text.trim();
      const aborted = signal?.aborted || result.stopReason === "aborted";
      const trace: TurnTrace = {
        model: config.model,
        provider: this.deps.search?.name ?? "anthropic",
        effort: route.effort,
        intent: route.intents,
        timings: {
          recallMs: memory.timings.ms,
          prefetchMs,
          verifyMs: (route as Route & { verifyMs?: number }).verifyMs,
          firstTokenMs: result.firstTokenAt ? result.firstTokenAt - wall0 : undefined,
          totalMs: Math.round(performance.now() - t0),
        },
        rounds: result.rounds,
        searches: [...traceSearches, ...result.searches],
        usage: result.usage,
        memory: { episodes: memory.episodes.length, windows: memory.windows.length },
      };
      this.persist(episode, answer, registry, trace, aborted ? "aborted" : "complete", verifyRows);
      const done: AgentEvent = { type: "done", episodeId: episode.id, threadId: thread.id, answer, trace };
      emit(done);
      if (!aborted && answer) this.deps.onEpisodeComplete?.(episode.id);
      return { threadId: thread.id, episodeId: episode.id, answer, trace };
    } catch (err) {
      const msg = describeLlmError(err);
      store.completeEpisode(episode.id, { answer: "", status: signal?.aborted ? "aborted" : "error", answeredAt: clock.now(), trace: { error: msg } });
      emit({ type: "error", message: msg });
      throw err;
    }
  }

  private async prefetch(plan: PlannedSearch[], lane: "prefetch" | "verify", episodeId: string, emit: Emit, signal: AbortSignal | undefined, timeoutMs: number): Promise<SearchOutcome[]> {
    const search = this.deps.search!;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const sig = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
    try {
      const outcomes = await Promise.all(
        plan.map(async (p, i) => {
          const id = `${lane}:${i}`;
          emit({ type: "search", id, query: p.req.query, lane, state: "start" });
          // Verification may use pre-warmed evidence up to 6 h old; it is still "today".
          const o = await search.search(p.req, { episodeId, lane, signal: sig, maxAgeMs: lane === "verify" && p.req.kind !== "news" ? 6 * 3600_000 : undefined });
          emit({ type: "search", id, query: p.req.query, lane, state: "done", results: o.hits.length, ms: o.latencyMs, cached: o.fromCache, error: o.error });
          return o;
        }),
      );
      return outcomes;
    } finally {
      clearTimeout(timer);
    }
  }

  private persist(episode: EpisodeRow, answer: string, registry: SourceRegistry, trace: TurnTrace, status: "complete" | "aborted", verifyRows: VerifyRow[] | null): void {
    const { store, clock } = this.deps;
    const cited = SourceRegistry.citedIn(answer);
    store.tx(() => {
      store.completeEpisode(episode.id, { answer, status, answeredAt: clock.now(), trace: { ...trace, verification: verifyRows ?? undefined } });
    });
    store.saveSources(
      episode.id,
      registry.all().map((s) => ({
        idx: s.idx,
        url: s.url,
        title: s.title,
        domain: s.domain,
        publishedAt: s.publishedAt,
        snippet: s.snippet,
        retrievedAt: s.retrievedAt,
        cited: cited.has(s.idx),
      })),
    );
  }
}

function titleFrom(message: string): string {
  const t = message.replace(/\s+/g, " ").trim();
  return t.length > 60 ? t.slice(0, 57).replace(/\s+\S*$/, "") + "…" : t;
}

/** Earlier turns of this thread as plain text: no thinking blocks are replayed, so nothing can fail the preserved-thinking prefix check, and the prefix stays cache-stable turn to turn. */
function historyMessages(history: EpisodeRow[]): BetaMessageParam[] {
  const out: BetaMessageParam[] = [];
  for (const e of history) {
    out.push({ role: "user", content: e.question });
    out.push({ role: "assistant", content: e.answer });
  }
  return out;
}

function dedupeSources(list: TurnSource[]): TurnSource[] {
  const seen = new Set<number>();
  return list.filter((s) => (seen.has(s.idx) ? false : (seen.add(s.idx), true)));
}

function memoryEvent(m: MemoryPacket): AgentEvent {
  return {
    type: "memory",
    ms: m.timings.ms,
    windows: m.windows.map((w) => ({
      phrase: w.window.phrase,
      label: w.usedAlternative && w.window.alternative ? w.window.alternative.label : w.window.label,
      found: w.episodeIds.length,
      alternative: w.window.alternative?.label,
    })),
    episodes: m.episodes.map((e) => ({ id: e.episode.id, askedAt: e.episode.asked_at, question: e.episode.question, why: e.reasons.join("; ") })),
    collections: m.collections.map((c) => ({ name: c.name, members: JSON.parse(c.members_json) as string[] })),
    coverage: m.coverage,
  };
}

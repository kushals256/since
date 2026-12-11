import type {
  BetaContentBlockParam,
  BetaMessage,
  BetaMessageParam,
  BetaTextBlockParam,
  BetaToolResultBlockParam,
  BetaToolUnion,
  BetaToolUseBlock,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { z } from "zod";
import { describeLlmError, type Effort, type Llm } from "../llm/client";
import type { SearchService } from "../search/service";
import type { SearchRequest } from "../search/types";
import type { Emit } from "./events";
import { formatOutcomeForModel, type SourceRegistry } from "./sources";

const SearchInput = z.object({
  queries: z
    .array(
      // Some models send bare strings; accept them as {query}.
      z.preprocess((q) => (typeof q === "string" ? { query: q } : q), z.object({
        query: z.string().min(1),
        since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        recency: z.enum(["any", "day", "week", "month", "year"]).optional(),
        kind: z.enum(["general", "news"]).optional(),
        depth: z.enum(["fast", "deep"]).optional(),
      })),
    )
    .min(1)
    .max(5),
});

export interface LoopInput {
  llm: Llm;
  model: string;
  system: BetaTextBlockParam[];
  tools: BetaToolUnion[];
  messages: BetaMessageParam[];
  effort: Effort;
  /** null when using Anthropic's server-side search. */
  search: SearchService | null;
  registry: SourceRegistry;
  episodeId: string;
  tz: string;
  emit: Emit;
  signal?: AbortSignal;
  maxRounds?: number;
}

export interface LoopResult {
  text: string;
  rounds: number;
  stopReason: string | null;
  firstTokenAt: number | null;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
  searches: { query: string; lane: string; ms: number; results: number; cached: boolean }[];
}

/**
 * The agent loop: stream → run tool calls in parallel → append → repeat.
 *
 * History is append-only within the turn (each assistant message goes back
 * byte-for-byte, thinking blocks included), which is what both the prompt
 * cache and Opus 5.5's preserved-thinking check require. The tool set never
 * changes mid-turn; when the search budget is spent we say so in the tool
 * result instead of removing the tool.
 */
export async function runAgentLoop(input: LoopInput): Promise<LoopResult> {
  const { llm, emit, registry } = input;
  const maxRounds = input.maxRounds ?? 5;
  const messages = [...input.messages];
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const searches: LoopResult["searches"] = [];
  let text = "";
  let firstTokenAt: number | null = null;
  let stopReason: string | null = null;
  let rounds = 0;
  let pauses = 0;
  let retriesLeft = 2;

  while (rounds < maxRounds + 2) {
    rounds++;
    const roundText: string[] = [];
    let emittedAnything = false;
    const citedUrls = new Map<number, Set<string>>(); // content index → cited URLs (native search)
    let message: BetaMessage;

    try {
      const stream = llm.stream(
        {
          model: input.model,
          max_tokens: 32000,
          system: input.system,
          tools: input.tools,
          messages,
          thinking: { type: "adaptive", display: "summarized" },
          output_config: { effort: input.effort },
          cache_control: { type: "ephemeral" },
        },
        input.signal,
      );

      for await (const ev of stream) {
        if (ev.type === "content_block_start") {
          const b = ev.content_block;
          if (b.type === "server_tool_use") {
            emit({ type: "status", phase: "searching", label: "Searching the web…" });
          } else if (b.type === "web_search_tool_result" && Array.isArray(b.content)) {
            const added = b.content.map((r) =>
              registry.add({ url: r.url, title: r.title, publishedAt: r.page_age ?? null, snippet: "", retrievedAt: Date.now() }),
            );
            emit({ type: "sources", sources: added });
            emit({ type: "search", id: b.tool_use_id, query: "web search", lane: "model", state: "done", results: added.length });
            searches.push({ query: "(server-side)", lane: "model", ms: 0, results: added.length, cached: false });
          }
        } else if (ev.type === "content_block_delta") {
          const d = ev.delta;
          if (d.type === "text_delta") {
            if (firstTokenAt === null) firstTokenAt = Date.now();
            if (!emittedAnything && text && !text.endsWith("\n")) {
              text += "\n\n";
              emit({ type: "delta", text: "\n\n" });
            }
            emittedAnything = true;
            roundText.push(d.text);
            text += d.text;
            emit({ type: "delta", text: d.text });
          } else if (d.type === "thinking_delta") {
            emit({ type: "thinking", text: d.thinking });
          } else if (d.type === "citations_delta" && d.citation.type === "web_search_result_location") {
            const set = citedUrls.get(ev.index) ?? new Set<string>();
            set.add(d.citation.url);
            citedUrls.set(ev.index, set);
          }
        } else if (ev.type === "content_block_stop") {
          // Native search: render citations as [n] markers right after the cited span.
          const urls = citedUrls.get(ev.index);
          if (urls?.size) {
            const nums = [...urls].map((u) => registry.byUrlLookup(u)?.idx).filter((n): n is number => !!n);
            if (nums.length) {
              const marker = ` [${[...new Set(nums)].sort((a, b) => a - b).join(", ")}]`;
              text += marker;
              emit({ type: "delta", text: marker });
            }
          }
        }
      }
      message = await stream.finalMessage();
    } catch (err) {
      if (input.signal?.aborted) {
        stopReason = "aborted";
        break;
      }
      // Retry a dropped connection or unparseable tool JSON, or a 400 caused
      // by an optional feature the client can turn off, but only if nothing
      // reached the user yet (otherwise the answer would duplicate).
      const isApiError = err instanceof Error && "status" in err;
      const degraded = isApiError && !!llm.degrade?.(err);
      if (!emittedAnything && retriesLeft-- > 0 && (!isApiError || degraded)) {
        rounds--;
        continue;
      }
      throw new Error(describeLlmError(err));
    }

    usage.input += message.usage.input_tokens ?? 0;
    usage.output += message.usage.output_tokens ?? 0;
    usage.cacheRead += message.usage.cache_read_input_tokens ?? 0;
    usage.cacheWrite += message.usage.cache_creation_input_tokens ?? 0;
    stopReason = message.stop_reason;

    if (message.stop_reason === "refusal") {
      emit({ type: "notice", level: "warn", text: "The model declined to continue this request." });
      break;
    }
    if (message.stop_reason === "pause_turn") {
      // Server-side search hit its iteration limit: resend unchanged to resume.
      messages.push({ role: "assistant", content: message.content as BetaContentBlockParam[] });
      if (++pauses > 3) break;
      continue;
    }

    const toolUses = message.content.filter((b): b is BetaToolUseBlock => b.type === "tool_use");
    if (!toolUses.length || !input.search) break;
    if (message.stop_reason === "max_tokens") {
      emit({ type: "notice", level: "warn", text: "Response hit the length limit." });
      break;
    }

    messages.push({ role: "assistant", content: message.content as BetaContentBlockParam[] });
    const results = await Promise.all(toolUses.map((tu) => runSearchTool(tu, input, searches)));
    const content: (BetaToolResultBlockParam | BetaTextBlockParam)[] = results;
    if (rounds >= maxRounds) {
      content.push({
        type: "text",
        text: "Search budget for this turn is used up. Answer now from the evidence you have, and say plainly what you could not verify.",
      });
    }
    messages.push({ role: "user", content });
    emit({ type: "status", phase: "thinking", label: "Reading results…" });
  }

  return { text, rounds, stopReason, firstTokenAt, usage, searches };
}

async function runSearchTool(tu: BetaToolUseBlock, input: LoopInput, log: LoopResult["searches"]): Promise<BetaToolResultBlockParam> {
  const parsed = SearchInput.safeParse(tu.input);
  if (!parsed.success) {
    return {
      type: "tool_result",
      tool_use_id: tu.id,
      is_error: true,
      content: `Invalid input: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}. Expected {"queries":[{"query":"..."}]}.`,
    };
  }
  const { emit, registry, search } = input;
  const blocks = await Promise.all(
    parsed.data.queries.map(async (q, i) => {
      const id = `${tu.id}:${i}`;
      emit({ type: "search", id, query: q.query, lane: "model", state: "start" });
      const outcome = await search!.search(q as SearchRequest, { episodeId: input.episodeId, lane: "model", signal: input.signal });
      const added = registry.addOutcome(outcome);
      emit({ type: "search", id, query: q.query, lane: "model", state: "done", results: added.length, ms: outcome.latencyMs, cached: outcome.fromCache, error: outcome.error });
      if (added.length) emit({ type: "sources", sources: added });
      log.push({ query: q.query, lane: "model", ms: outcome.latencyMs, results: added.length, cached: outcome.fromCache });
      return formatOutcomeForModel(outcome, added, input.tz);
    }),
  );
  return { type: "tool_result", tool_use_id: tu.id, content: blocks.join("\n\n---\n\n") };
}

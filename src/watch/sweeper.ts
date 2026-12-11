import { EventEmitter } from "node:events";
import { z } from "zod";
import type { Clock } from "../clock";
import type { Config } from "../config";
import { nativeSearchTool, systemBlocks } from "../agent/prompts";
import { planVerificationSearches, topicCategory } from "../agent/router";
import { runAgentLoop } from "../agent/loop";
import { SourceRegistry, formatOutcomeForModel } from "../agent/sources";
import type { JobQueue } from "../jobs";
import type { Llm } from "../llm/client";
import { isCheckable } from "../memory/freshness";
import type { ClaimRow, NudgeRow, Store, WatchRow } from "../memory/store";
import type { SearchService } from "../search/service";
import { DAY_MS, formatDay, localDateKey } from "../time/tz";
import { notifyMac } from "./notify";

export type AmbientEvent =
  | { type: "nudge"; nudge: NudgeRow }
  | { type: "memory"; episodeId: string }
  | { type: "watch"; watch: WatchRow; state: "created" | "checking" | "checked" };

const JudgeSchema = z.object({
  material_change: z.boolean().describe("True only for changes the user would want to be interrupted for."),
  headline: z.string().describe("Under 90 chars, e.g. 'HubSpot raised Sales Hub Pro to $100/seat'."),
  details: z.string().describe("2-4 sentences: what changed, from what to what, since when; cite [n]."),
  source_numbers: z.array(z.number()),
});

const JUDGE_SYSTEM = `You decide whether something a user is watching has materially changed since it was last checked.
Material: price or plan changes, a significant launch or deprecation, acquisition, shutdown, outage or security incident, leadership change, a policy/terms change affecting customers.
Not material: marketing posts, minor features, articles restating known facts, anything published before the last check.
Be conservative: interrupting the user with noise is worse than waiting for the next check. Use only the evidence given.`;

/**
 * Background loop for the "pings you at the right moment" half of the app.
 *  - Watches: topics the user asked to keep an eye on (or clicked "Watch").
 *    Re-checked every WATCH_INTERVAL_MINUTES; a nudge is created only when a
 *    judge call says the change is material. Quiet the rest of the time.
 *  - Pre-warming: for volatile claims from the last 30 days, run the exact
 *    state-lane searches the router would plan for a re-check, so a later
 *    "has anything changed?" finds fresh evidence already in the cache.
 *    Search credits only; no LLM calls.
 */
export class Sweeper {
  readonly bus = new EventEmitter();
  private timer: NodeJS.Timeout | null = null;
  private lastPrewarm = 0;

  constructor(
    private deps: { store: Store; llm: Llm; search: SearchService | null; config: Config; clock: Clock; queue: JobQueue },
  ) {
    this.bus.setMaxListeners(100);
  }

  emit(e: AmbientEvent): void {
    this.bus.emit("ambient", e);
  }

  start(): void {
    const tick = () => {
      try {
        this.tick();
      } catch (e) {
        console.error("[sweeper]", e);
      }
    };
    setTimeout(tick, 20_000).unref();
    this.timer = setInterval(tick, 10 * 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  tick(): void {
    const { store, config, clock, queue } = this.deps;
    const now = clock.now();
    for (const w of store.dueWatches(now - config.watchIntervalMinutes * 60_000)) {
      queue.push(`watch:${w.id}`, () => this.checkWatch(w.id), { key: `watch:${w.id}`, retries: 0 });
    }
    if (config.prewarm && this.deps.search && now - this.lastPrewarm > 3 * 3600_000) {
      this.lastPrewarm = now;
      queue.push("prewarm", () => this.prewarm(), { key: "prewarm", retries: 0 });
    }
  }

  async prewarm(): Promise<number> {
    const { store, clock, config } = this.deps;
    const search = this.deps.search;
    if (!search) return 0;
    const now = clock.now();
    const recent = store.episodesBetween(now - 30 * DAY_MS, now, 200).filter((e) => e.status === "complete");
    // Plan per episode, most recent first, exactly as a re-check of that
    // episode would (same entities, same category word), so the cache keys
    // match and the re-check finds warm results.
    const plan: ReturnType<typeof planVerificationSearches> = [];
    const seenEntities = new Set<string>();
    const seenQueries = new Set<string>();
    for (const ep of recent.reverse()) {
      if (seenEntities.size >= 8) break;
      const claims = store.claimsForEpisode(ep.id).filter((c) => isCheckable(c) && c.volatility !== "slow" && !seenEntities.has(c.entity.toLowerCase()));
      if (!claims.length) continue;
      const entities = [...new Set(claims.map((c) => c.entity))].slice(0, 8 - seenEntities.size);
      for (const e of entities) seenEntities.add(e.toLowerCase());
      const kept = claims.filter((c) => entities.includes(c.entity));
      for (const p of planVerificationSearches({ claims: kept, since: now - 7 * DAY_MS, category: topicCategory(ep.question, entities) }, { now, tz: config.defaultTz })) {
        if (p.req.kind === "news" || seenQueries.has(p.req.query)) continue;
        seenQueries.add(p.req.query);
        plan.push(p);
      }
    }
    await Promise.all(plan.map((p) => search.search(p.req, { lane: "prewarm", maxAgeMs: 2 * 3600_000 })));
    return plan.length;
  }

  async checkWatch(watchId: number): Promise<NudgeRow | null> {
    const { store, llm, config, clock } = this.deps;
    const watch = store.getWatch(watchId);
    if (!watch || watch.status !== "active") return null;
    const now = clock.now();
    const tz = config.defaultTz;
    const lastChecked = watch.last_checked_at ?? watch.created_at;
    this.emit({ type: "watch", watch, state: "checking" });

    const entities = JSON.parse(watch.entities_json) as string[];
    const baseline = entities.flatMap((e) => store.activeClaimsForEntity(e, 6)).slice(0, 20);
    const registry = new SourceRegistry();
    let evidence = "";

    if (this.deps.search) {
      const since = localDateKey(lastChecked - DAY_MS, tz);
      const reqs = [
        { query: watch.query, depth: "deep" as const, maxResults: 6 },
        ...entities.slice(0, 3).map((e) => ({ query: `${e} news`, kind: "news" as const, since, maxResults: 4 })),
      ];
      const outcomes = await Promise.all(reqs.map((r) => this.deps.search!.search(r, { lane: "watch", maxAgeMs: 60 * 60_000 })));
      evidence = outcomes.map((o) => formatOutcomeForModel(o, registry.addOutcome(o), tz)).join("\n\n---\n\n");
    } else {
      // Server-side search: let the model gather evidence, then judge its report.
      const r = await runAgentLoop({
        llm,
        model: config.backgroundModel,
        system: systemBlocks(),
        tools: [nativeSearchTool(tz)],
        messages: [{ role: "user", content: `Find any news or changes since ${formatDay(lastChecked, tz)} about: ${watch.description}. Search query hint: ${watch.query}. Report only facts with dates and sources.` }],
        effort: "low",
        search: null,
        registry,
        episodeId: "",
        tz,
        emit: () => {},
        maxRounds: 3,
      });
      evidence = r.text;
    }

    const baselineText = baseline.length
      ? baseline.map((c) => `- ${c.entity} — ${c.attribute}: ${c.value} (as of ${formatDay(c.observed_at, tz)})`).join("\n")
      : "(no stored claims)";
    let verdict: z.infer<typeof JudgeSchema>;
    try {
      verdict = await llm.structured({
        model: config.backgroundModel,
        system: JUDGE_SYSTEM,
        user: `<watch>${watch.description}</watch>\n<last_checked>${formatDay(lastChecked, tz)}</last_checked>\n<known_state>\n${baselineText}\n</known_state>\n<evidence>\n${evidence || "(none)"}\n</evidence>`,
        schema: JudgeSchema,
        effort: "low",
        maxTokens: 3000,
      });
    } finally {
      store.markWatchChecked(watch.id, now);
    }
    this.emit({ type: "watch", watch: store.getWatch(watch.id)!, state: "checked" });
    if (!verdict.material_change) return null;

    const srcs = verdict.source_numbers.map((n) => registry.get(n)).filter((s): s is NonNullable<typeof s> => !!s);
    const nudge = store.createNudge({ watchId: watch.id, title: verdict.headline, body: verdict.details, sources: srcs.map((s) => ({ url: s.url, title: s.title })), now });
    this.emit({ type: "nudge", nudge });
    if (config.notifyMacos) notifyMac("Since", verdict.headline, watch.description);
    return nudge;
  }
}

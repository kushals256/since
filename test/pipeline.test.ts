import { beforeEach, describe, expect, it } from "vitest";
import type { BetaMessageStreamParams } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { createApp, type App } from "../src/app";
import type { AgentEvent } from "../src/agent/events";
import { SourceRegistry } from "../src/agent/sources";
import { ManualClock } from "../src/clock";
import type { StructuredRequest } from "../src/llm/client";
import type { ClaimRow } from "../src/memory/store";
import type { SearchHit } from "../src/search/types";
import { verifyClaims } from "../src/verify/engine";
import { FakeLlm, FakeSearch, lastUserText } from "./fakes";

const TZ = "Asia/Kolkata";
const TUESDAY = Date.parse("2026-12-08T14:03:00+05:30");
const FRIDAY = Date.parse("2026-12-11T13:45:00+05:30");

// The "web": Supabase raises its Pro price between Tuesday and Friday.
let supabasePrice = "$25/month";
const page = (q: string): SearchHit[] => {
  const neon: SearchHit = { url: "https://neon.com/pricing", title: "Neon Pricing", snippet: "Free — $0. Launch — $19/month, 10 GB storage. Scale — $69/month.", publishedAt: null };
  const supa: SearchHit = { url: "https://supabase.com/pricing?utm_source=x", title: "Supabase Pricing", snippet: `Free — $0. Pro — ${supabasePrice}, 8 GB database. Team — $599/month.`, publishedAt: null };
  const news: SearchHit = { url: "https://supabase.com/blog/new-pricing", title: "Supabase: updated Pro pricing", snippet: `From December 10, Pro is ${supabasePrice}.`, publishedAt: "2026-12-10" };
  const ql = q.toLowerCase();
  if (ql.includes("news") || ql.includes("announcement")) return ql.includes("supabase") ? [news] : [];
  if (ql.includes("neon") && !ql.includes("supabase")) return [neon];
  if (ql.includes("supabase") && !ql.includes("neon")) return [supa];
  return [neon, supa];
};

function claimIds(user: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of user.matchAll(/C(\d+): (\w+)/g)) out[m[2]!.toLowerCase()] = Number(m[1]);
  return out;
}
function sourceIdx(user: string, title: string): number {
  const m = new RegExp(`\\[(\\d+)\\] ${title}`).exec(user);
  return m ? Number(m[1]) : -1;
}

function structured(req: StructuredRequest<never>): unknown {
  if (req.system.includes("long-term memory")) {
    return {
      summary: "Compared Neon and Supabase managed Postgres pricing",
      thread_title: "Postgres hosting pricing",
      entities: [
        { name: "Neon", kind: "company", aliases: ["neon.com", "Neon Postgres"] },
        { name: "Supabase", kind: "company", aliases: ["supabase.com"] },
      ],
      claims: [
        { entity: "Neon", attribute: "Launch plan price", value: "$19/month", volatility: "volatile", source_numbers: [1], evidence_quote: "Launch — $19/month", source_date: null },
        { entity: "Supabase", attribute: "Pro plan price", value: "$25/month", volatility: "volatile", source_numbers: [2], evidence_quote: "Pro — $25/month", source_date: null },
      ],
      collections: [],
      user_facts: [{ key: "company stage", value: "small startup" }],
      watch: { requested: false, description: "", entities: [], query: "" },
    };
  }
  if (req.system.includes("You check old factual claims")) {
    const ids = claimIds(req.user);
    // Claims are checked one entity per call; answer only for those present.
    const results = [];
    if (ids.neon) results.push({ claim_id: ids.neon, current_value: "$19/month", quote: "Launch — $19/month", source: sourceIdx(req.user, "Neon Pricing"), assessment: "same", original_seems_wrong: false, note: "" });
    if (ids.supabase) results.push({ claim_id: ids.supabase, current_value: "$35/month", quote: "Pro — $35/month", source: sourceIdx(req.user, "Supabase Pricing"), assessment: "different", original_seems_wrong: false, note: "" });
    return { results };
  }
  if (req.system.includes("materially changed")) {
    return { material_change: true, headline: "Supabase raised Pro to $35/month", details: "Pro went from $25 to $35/month on 10 Dec [1].", source_numbers: [1] };
  }
  throw new Error("unexpected structured call");
}

function script(params: BetaMessageStreamParams): { blocks: never[] } | ReturnType<typeof answer> {
  const last = params.messages[params.messages.length - 1]!;
  const ctx = lastUserText(params);
  const isToolResult = Array.isArray(last.content);
  if (ctx.includes("<verification>")) {
    return answer("On Tue 8 Dec you asked about Postgres hosting. Neon held at $19/month [1]; Supabase Pro changed from $25 to $35/month [2].");
  }
  if (ctx.includes('episodes="0"')) return answer("I don't have any conversation on record on Tue 3 Nov 2026.");
  if (!isToolResult && ctx.includes("Compare")) {
    return { blocks: [{ type: "tool_use", id: "toolu_1", name: "web_search", input: { queries: [{ query: "Neon pricing" }, { query: "Supabase pricing" }] } }] } as never;
  }
  return answer("Neon's Launch plan is $19/month [1]. Supabase Pro is $25/month [2].");
}
const answer = (text: string) => ({ blocks: [{ type: "text" as const, text }] });

describe("end-to-end turn pipeline (fake model, fake web, fixed clock)", () => {
  let app: App;
  let llm: FakeLlm;
  let search: FakeSearch;
  let clock: ManualClock;

  beforeEach(() => {
    supabasePrice = "$25/month";
    clock = new ManualClock(TUESDAY);
    llm = new FakeLlm(script as never, structured as never);
    search = new FakeSearch((r) => page(r.query));
    app = createApp({ config: { dbPath: ":memory:", defaultTz: TZ, prewarm: false }, clock, llm, provider: search });
  });

  async function turn(message: string, threadId?: string) {
    const events: AgentEvent[] = [];
    const r = await app.agent.runTurn({ message, tz: TZ, threadId }, (e) => events.push(e));
    await app.queue.idle();
    return { ...r, events };
  }

  it("answers, cites, stores evidence, then extracts grounded claims in the background", async () => {
    const r = await turn("Compare managed Postgres hosting prices for a small startup: Neon vs Supabase");
    expect(r.answer).toContain("$19/month [1]");
    // search-ahead ran before the model, and the model's own searches were deduped into the same numbering
    expect(r.events.some((e) => e.type === "search" && e.lane === "prefetch")).toBe(true);
    expect(r.events.some((e) => e.type === "search" && e.lane === "model")).toBe(true);
    const sources = app.store.sourcesFor(r.episodeId);
    expect(sources.filter((s) => s.cited).map((s) => s.domain)).toEqual(["neon.com", "supabase.com"]);

    const claims = app.store.claimsForEpisode(r.episodeId);
    expect(claims.map((c) => `${c.entity}|${c.value}`)).toEqual(["Neon|$19/month", "Supabase|$25/month"]);
    expect(claims[0]!.evidence).toBe("Launch — $19/month"); // grounded quote kept
    expect(app.store.getEpisode(r.episodeId)!.summary).toContain("Neon");
    expect(app.store.listFacts()[0]).toMatchObject({ key: "company stage", value: "small startup" });

    // The system prompt is static → cacheable; the clock lives in the user turn.
    expect(JSON.stringify(llm.calls[0]!.system)).not.toMatch(/2026/);
    expect(lastUserText(llm.calls[0]!)).toContain("<now>Tuesday 8 December 2026, 14:03");
  });

  it("'Last Tuesday I asked about Postgres hosting — has pricing changed?' → recall, verify, code-decided verdicts", async () => {
    await turn("Compare managed Postgres hosting prices for a small startup: Neon vs Supabase");
    clock.set(FRIDAY);
    supabasePrice = "$35/month";
    const r = await turn("Last Tuesday I asked you about Postgres hosting. Has any pricing changed since then?");

    const mem = r.events.find((e) => e.type === "memory");
    expect(mem && mem.type === "memory" && mem.windows[0]).toMatchObject({ label: "Tue 8 Dec 2026", found: 1 });

    const route = r.events.find((e) => e.type === "route");
    expect(route && route.type === "route" && route.intent).toContain("verify");

    // Stale-while-revalidate: the plan (old claims, "checking") is emitted before any search finishes.
    const planAt = r.events.findIndex((e) => e.type === "verify_plan");
    const firstSearchDone = r.events.findIndex((e) => e.type === "search" && e.state === "done");
    expect(planAt).toBeGreaterThan(-1);
    expect(planAt).toBeLessThan(firstSearchDone);

    // Two lanes per entity: current state + news since the original answer.
    expect(search.requests.filter((q) => q.kind === "news").every((q) => q.since === "2026-12-08")).toBe(true);

    const result = r.events.find((e) => e.type === "verify_result");
    const verdicts = result && result.type === "verify_result" ? Object.fromEntries(result.rows.map((x) => [x.entity, x.verdict])) : {};
    expect(verdicts).toEqual({ Neon: "held", Supabase: "changed" });

    const ctx = lastUserText(llm.calls[llm.calls.length - 1]!);
    expect(ctx).toContain('verdict="changed"');
    expect(ctx).toContain("Tue 8 Dec 2026");
    expect(r.answer).toContain("changed from $25 to $35");

    // The new answer's claims supersede the old ones once extracted.
    expect(app.store.claimHistory("Supabase", "Pro plan price").length).toBeGreaterThanOrEqual(2);
  });

  it("background pre-warming plans the same queries a re-check runs, so the re-check starts from cache", async () => {
    await turn("Compare managed Postgres hosting prices for a small startup: Neon vs Supabase");
    clock.set(FRIDAY);
    const warmed = await app.sweeper.prewarm();
    expect(warmed).toBeGreaterThan(0);
    const r = await turn("Last Tuesday I asked you about Postgres hosting. Has any pricing changed since then?");
    const state = r.events.filter((e) => e.type === "search" && e.lane === "verify" && e.state === "done" && !/change OR/.test(e.query));
    expect(state.length).toBeGreaterThan(0);
    expect(state.every((e) => e.type === "search" && e.cached)).toBe(true);
    expect(state.every((e) => e.type === "search" && /Postgres/.test(e.query))).toBe(true);
  });

  it("'What did I ask you on 3 November?' with no record → says so, never invents", async () => {
    await turn("Compare managed Postgres hosting prices for a small startup: Neon vs Supabase");
    clock.set(FRIDAY);
    const r = await turn("What did I ask you on 3 November? Is your answer still correct today?");
    const ctx = lastUserText(llm.calls[llm.calls.length - 1]!);
    expect(ctx).toContain('episodes="0"');
    expect(ctx).toContain("No conversations on record");
    expect(ctx).toMatch(/Nearest activity — after: Tue 8 Dec 2026/);
    expect(r.answer).toContain("don't have any conversation");
    expect(r.events.some((e) => e.type === "verify_plan")).toBe(false);
  });

  it("thread history is replayed as plain text (no thinking blocks) and the question is persisted even on failure", async () => {
    const a = await turn("Compare managed Postgres hosting prices for a small startup: Neon vs Supabase");
    await turn("thanks", a.threadId);
    const last = llm.calls[llm.calls.length - 1]!;
    expect(last.messages[0]).toEqual({ role: "user", content: "Compare managed Postgres hosting prices for a small startup: Neon vs Supabase" });
    expect(typeof last.messages[1]!.content).toBe("string");

    const failing = createApp({
      config: { dbPath: ":memory:", defaultTz: TZ, prewarm: false },
      clock,
      llm: new FakeLlm(() => {
        throw new Error("boom");
      }),
      provider: search,
    });
    await expect(failing.agent.runTurn({ message: "hello there", tz: TZ }, () => {})).rejects.toThrow();
    expect(failing.store.timeline()[0]).toMatchObject({ question: "hello there", status: "error" });
  });

  it("watches: a material change creates a nudge; forgetting an episode removes its claims, watches and nudges", async () => {
    const r = await turn("Compare managed Postgres hosting prices for a small startup: Neon vs Supabase");
    const w = app.store.createWatch({ episodeId: r.episodeId, description: "Supabase pricing", entities: ["Supabase"], query: "Supabase pricing", now: TUESDAY });
    clock.set(FRIDAY);
    supabasePrice = "$35/month";
    const nudge = await app.sweeper.checkWatch(w.id);
    expect(nudge?.title).toContain("$35");
    expect(app.store.unseenNudges()).toHaveLength(1);

    app.store.deleteEpisode(r.episodeId);
    expect(app.store.claimsForEpisode(r.episodeId)).toHaveLength(0);
    expect(app.store.timeline()).toHaveLength(0);
    expect(app.store.listWatches()).toHaveLength(0);
    expect(app.store.unseenNudges()).toHaveLength(0);
  });
});

describe("verification engine guards", () => {
  const claim = (over: Partial<ClaimRow>): ClaimRow => ({
    id: 1, episode_id: "e", entity: "Neon", attribute: "Launch plan price", value: "$19/month", volatility: "volatile",
    observed_at: TUESDAY, source_date: null, source_urls: "[]", evidence: "Launch — $19/month", status: "active", superseded_by: null, ...over,
  });

  async function check(c: ClaimRow, reply: object, snippet = "Launch — $25/month") {
    const reg = new SourceRegistry();
    const s = reg.add({ url: "https://neon.com/pricing", title: "Neon Pricing", snippet, publishedAt: null, retrievedAt: FRIDAY });
    const llm = new FakeLlm(() => ({ blocks: [] }), () => ({ results: [{ claim_id: c.id, source: s.idx, original_seems_wrong: false, note: "", ...reply }] }));
    return (await verifyClaims({ claims: [c], evidence: [s], llm, model: "m", tz: TZ }, reg))[0]!;
  }

  it("a quote that isn't in the page can't produce 'changed'", async () => {
    const r = await check(claim({}), { current_value: "$29/month", quote: "Launch — $29/month", assessment: "different" });
    expect(r.verdict).toBe("unverified");
  });

  it("the model saying 'different' doesn't override equal numbers", async () => {
    const r = await check(claim({}), { current_value: "$19/mo", quote: "Launch — $19/month", assessment: "different" }, "Launch — $19/month");
    expect(r.verdict).toBe("held");
  });

  it("'corrected' when the original evidence never supported the original value", async () => {
    const r = await check(claim({ value: "$15/month", evidence: "Launch — $19/month" }), { current_value: "$25/month", quote: "Launch — $25/month", assessment: "different" });
    expect(r.verdict).toBe("corrected");
  });

  it("'changed' when the original was supported and the world moved", async () => {
    const r = await check(claim({}), { current_value: "$25/month", quote: "Launch — $25/month", assessment: "different" });
    expect(r.verdict).toBe("changed");
  });
});

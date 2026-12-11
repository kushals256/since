import { describe, expect, it } from "vitest";
import { routeTurn, searchableQuestion } from "../src/agent/router";
import type { MemoryPacket } from "../src/memory/recall";
import type { ClaimRow, EpisodeRow } from "../src/memory/store";

const NOW = Date.parse("2026-12-11T13:45:00+05:30");
const opts = { now: NOW, tz: "Asia/Kolkata", clientSearch: true };

function packet(over: Partial<MemoryPacket> = {}): MemoryPacket {
  return {
    windows: [], episodes: [], collections: [], entityClaims: [], facts: [], nudges: [],
    coverage: { first: null, count: 0 }, recallCue: false, matchedEntities: [], timings: { ms: 1 }, ...over,
  };
}

const claim = (entity: string, attribute: string, volatility: ClaimRow["volatility"] = "volatile"): ClaimRow & { freshness: { ageMs: number; ttlMs: number; stale: boolean } } => ({
  id: Math.floor(Math.random() * 1e6), episode_id: "e1", entity, attribute, value: "$19/month", volatility,
  observed_at: NOW - 3 * 86400_000, source_date: null, source_urls: "[]", evidence: "", status: "active", superseded_by: null,
  freshness: { ageMs: 0, ttlMs: 0, stale: false },
});

const recalled = (claims: ReturnType<typeof claim>[]) => ({
  episode: { id: "e1", asked_at: NOW - 3 * 86400_000 } as EpisodeRow,
  score: 5, reasons: ["asked Tue 8 Dec 2026"], claims, sources: [],
});

describe("routeTurn", () => {
  it("smalltalk: low effort, no search", () => {
    const r = routeTurn("thanks!", packet(), opts);
    expect(r).toMatchObject({ intents: ["smalltalk"], effort: "low", prefetch: [], verify: null });
  });

  it("fresh question: searches ahead with the question itself", () => {
    const r = routeTurn("What's the latest stable release of Python?", packet(), opts);
    expect(r.intents).toContain("fresh");
    expect(r.prefetch).toHaveLength(1);
    expect(r.prefetch[0]!.req.query).toContain("Python");
  });

  it("no search-ahead with server-side search (the model searches inside its own call)", () => {
    expect(routeTurn("What's the latest stable release of Python?", packet(), { ...opts, clientSearch: false }).prefetch).toHaveLength(0);
  });

  it("'has pricing changed since' with recalled claims → verify, two lanes per entity, medium effort", () => {
    const mem = packet({ recallCue: true, windows: [{} as never], episodes: [recalled([claim("Neon", "Launch plan price"), claim("Supabase", "Pro plan price"), claim("Postgres", "first release year", "stable")])] });
    const r = routeTurn("Last Tuesday I asked you about Postgres hosting. Has any pricing changed since then?", mem, opts);
    expect(r.intents).toEqual(expect.arrayContaining(["recall", "verify"]));
    expect(r.effort).toBe("medium");
    expect(r.verify!.claims.map((c) => c.entity)).toEqual(["Neon", "Supabase"]); // stable facts are not re-checked
    expect(r.prefetch.map((p) => p.req.kind ?? "general")).toEqual(["general", "news", "general", "news"]);
    expect(r.prefetch[1]!.req.since).toBe("2026-12-08");
  });

  it("memory-only question with nothing to verify: no wasted search-ahead", () => {
    const mem = packet({ recallCue: true, windows: [{} as never] });
    const r = routeTurn("What did I ask you on 3 November? Is your answer still correct today?", mem, opts);
    expect(r.prefetch).toHaveLength(0);
    expect(r.verify).toBeNull();
  });

  it("strips conversational filler from search-ahead queries", () => {
    expect(searchableQuestion("Hey, can you tell me what Neon charges for Launch?")).toBe("what Neon charges for Launch?");
  });
});

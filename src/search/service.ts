import { createHash } from "node:crypto";
import type { Clock } from "../clock";
import type { Store } from "../memory/store";
import type { SearchHit, SearchOutcome, SearchProvider, SearchRequest } from "./types";

/**
 * Wraps a provider with the things an agent needs from search beyond "call
 * the API":
 *
 *  - A persistent cache whose max-age is chosen by the *reader*, not the
 *    writer: a news query accepts 15-minute-old results, a "what does this
 *    pricing page say" check during verification accepts 6 hours (that's
 *    what idle-time pre-warming fills).
 *  - Privacy: obvious personal identifiers are scrubbed from queries before
 *    they leave the machine.
 *  - Normalisation: URL dedupe and tracking-parameter stripping.
 *  - An evidence log: every search (query, params, latency, cache hit) is
 *    written against the episode it served.
 */

export type Lane = "model" | "prefetch" | "verify" | "watch" | "prewarm";

export interface SearchContext {
  episodeId?: string | null;
  lane: Lane;
  /** Oldest cached result acceptable for this read. */
  maxAgeMs?: number;
  signal?: AbortSignal;
}

const DEFAULT_MAX_AGE = 30 * 60_000;
const NEWS_MAX_AGE = 15 * 60_000;

export function scrubQuery(q: string): string {
  return q
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "") // emails
    .replace(/\b(?:\d[ -]?){13,19}\b/g, "") // card-like numbers
    .replace(/\+?\d[\d ().-]{7,}\d/g, (m) => (m.replace(/\D/g, "").length >= 9 ? "" : m)) // phone numbers
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function normalizeUrl(u: string): string {
  try {
    const url = new URL(u);
    url.hash = "";
    for (const k of [...url.searchParams.keys()]) {
      if (/^(utm_|ref$|ref_|fbclid|gclid|mc_|ocid)/i.test(k)) url.searchParams.delete(k);
    }
    url.hostname = url.hostname.replace(/^www\./, "");
    return url.toString().replace(/\/$/, "");
  } catch {
    return u;
  }
}

export function cacheKey(provider: string, req: SearchRequest): string {
  const canon = JSON.stringify({
    p: provider,
    q: req.query.toLowerCase().replace(/\s+/g, " ").trim(),
    r: req.recency ?? "any",
    s: req.since ?? null,
    k: req.kind ?? "general",
    d: req.depth ?? "fast",
    n: req.maxResults ?? null,
  });
  return createHash("sha1").update(canon).digest("hex");
}

export class SearchService {
  private inflight = new Map<string, Promise<SearchOutcome>>();

  constructor(
    readonly provider: SearchProvider,
    private store: Store,
    private clock: Clock,
  ) {}

  get name(): string {
    return this.provider.name;
  }

  async search(raw: SearchRequest, ctx: SearchContext): Promise<SearchOutcome> {
    const req: SearchRequest = { ...raw, query: scrubQuery(raw.query) || raw.query };
    const key = cacheKey(this.provider.name, req);
    const maxAge = ctx.maxAgeMs ?? (req.kind === "news" || req.recency === "day" ? NEWS_MAX_AGE : DEFAULT_MAX_AGE);
    const startedAt = this.clock.now();
    const t0 = performance.now();

    const cached = this.store.cacheGet(key, maxAge, startedAt);
    if (cached) {
      const outcome: SearchOutcome = {
        request: req,
        hits: cached.response as SearchHit[],
        provider: this.provider.name,
        retrievedAt: cached.retrievedAt,
        latencyMs: Math.round(performance.now() - t0),
        fromCache: true,
      };
      this.log(outcome, ctx, startedAt);
      return outcome;
    }

    // Coalesce identical concurrent searches (prefetch and model often overlap).
    const existing = this.inflight.get(key);
    if (existing) return existing;

    const p = (async (): Promise<SearchOutcome> => {
      try {
        const hits = dedupe(await this.provider.search(req, ctx.signal));
        const retrievedAt = this.clock.now();
        this.store.cachePut(key, hits, retrievedAt);
        return { request: req, hits, provider: this.provider.name, retrievedAt, latencyMs: Math.round(performance.now() - t0), fromCache: false };
      } catch (e) {
        return {
          request: req,
          hits: [],
          provider: this.provider.name,
          retrievedAt: this.clock.now(),
          latencyMs: Math.round(performance.now() - t0),
          fromCache: false,
          error: e instanceof Error ? e.message : String(e),
        };
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, p);
    const outcome = await p;
    this.log(outcome, ctx, startedAt);
    return outcome;
  }

  private log(o: SearchOutcome, ctx: SearchContext, startedAt: number): void {
    try {
      this.store.logSearch({
        episodeId: ctx.episodeId ?? null,
        query: o.request.query,
        params: o.request,
        provider: o.provider,
        lane: ctx.lane,
        startedAt,
        latencyMs: o.latencyMs,
        resultCount: o.hits.length,
        fromCache: o.fromCache,
      });
    } catch {
      /* the evidence log must never fail a search */
    }
  }
}

function dedupe(hits: SearchHit[]): SearchHit[] {
  const seen = new Set<string>();
  const out: SearchHit[] = [];
  for (const h of hits) {
    const k = normalizeUrl(h.url);
    if (!h.url || seen.has(k)) continue;
    seen.add(k);
    out.push(h);
  }
  return out;
}

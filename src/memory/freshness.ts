import type { ClaimRow, Volatility } from "./store";

/**
 * How long a claim of each volatility class can be repeated without
 * re-checking. The extractor labels each claim; these TTLs decide when a
 * recalled claim is flagged stale in the prompt and when pre-warming
 * refreshes the evidence behind it.
 */
export const TTL_MS: Record<Volatility, number> = {
  live: 60 * 60 * 1000, // scores, stock prices, outages
  volatile: 7 * 24 * 60 * 60 * 1000, // pricing, versions, rankings, availability
  slow: 90 * 24 * 60 * 60 * 1000, // who runs a company, specs, policies
  stable: Number.POSITIVE_INFINITY, // history, definitions
};

export interface Freshness {
  ageMs: number;
  ttlMs: number;
  stale: boolean;
}

export function freshness(claim: Pick<ClaimRow, "observed_at" | "volatility">, now: number): Freshness {
  const ttlMs = TTL_MS[claim.volatility] ?? TTL_MS.volatile;
  const ageMs = Math.max(0, now - claim.observed_at);
  return { ageMs, ttlMs, stale: ageMs > ttlMs };
}

/** Claims worth re-verifying when the user asks "is that still right?": everything but stable facts. */
export function isCheckable(claim: Pick<ClaimRow, "volatility">): boolean {
  return claim.volatility !== "stable";
}

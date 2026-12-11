// Deterministic value comparison and quote grounding. The model proposes;
// this code disposes. A "changed" verdict requires both a quote that really
// appears in the cited page and a value difference code can see.

export interface Amount {
  value: number;
  currency: string | null;
}

const CURRENCY: Record<string, string> = {
  $: "USD", usd: "USD", "us$": "USD",
  "€": "EUR", eur: "EUR",
  "£": "GBP", gbp: "GBP",
  "₹": "INR", inr: "INR", rs: "INR", "rs.": "INR",
  "¥": "JPY", jpy: "JPY",
};

const AMOUNT_RE =
  /(us\$|\$|€|£|₹|¥|\b(?:usd|eur|gbp|inr|jpy|rs\.?)\s?)?\s?(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s?(k|m|bn|b)?\b\s?(usd|eur|gbp|inr)?/gi;

export function extractAmounts(s: string): Amount[] {
  const out: Amount[] = [];
  for (const m of s.matchAll(AMOUNT_RE)) {
    const curRaw = (m[1] ?? m[4] ?? "").trim().toLowerCase();
    const currency = curRaw ? (CURRENCY[curRaw] ?? null) : null;
    let value = Number(m[2]!.replace(/,/g, ""));
    if (Number.isNaN(value)) continue;
    // Bare 4-digit years and small ordinals are not amounts.
    if (!currency && /^(19|20)\d{2}$/.test(m[2]!)) continue;
    const mult = (m[3] ?? "").toLowerCase();
    if (mult === "k") value *= 1e3;
    else if (mult === "m") value *= 1e6;
    else if (mult === "bn" || mult === "b") value *= 1e9;
    out.push({ value, currency });
  }
  return out;
}

export type Period = "month" | "year" | "hour" | "one-time" | null;

export function extractPeriod(s: string): Period {
  const t = s.toLowerCase();
  if (/\b(per|a|\/)\s?(mo|month)\b|monthly|\/mo\b|p\/m\b/.test(t)) return "month";
  if (/\b(per|a|\/)\s?(yr|year|annum)\b|annual(ly)?|yearly|\/yr\b/.test(t)) return "year";
  if (/\b(per|an|\/)\s?(hr|hour)\b|hourly|\/hr\b/.test(t)) return "hour";
  if (/one[- ]time|lifetime/.test(t)) return "one-time";
  return null;
}

export type Comparison = "same" | "different" | "unknown";

export function compareValues(then: string, now: string): Comparison {
  const a = extractAmounts(then);
  const b = extractAmounts(now);
  if (a.length && b.length) {
    const pa = extractPeriod(then);
    const pb = extractPeriod(now);
    // "$228/year" vs "$19/month" is a normalisation problem, not a price change.
    if (pa && pb && pa !== pb) return "unknown";
    const ca = a.find((x) => x.currency)?.currency;
    const cb = b.find((x) => x.currency)?.currency;
    if (ca && cb && ca !== cb) return "unknown";
    const va = a.map((x) => x.value).sort((x, y) => x - y);
    const vb = b.map((x) => x.value).sort((x, y) => x - y);
    // Compare the headline amount (first mentioned) and the full set.
    const close = (x: number, y: number) => Math.abs(x - y) <= Math.max(0.005 * Math.max(x, y), 0.001);
    if (close(a[0]!.value, b[0]!.value) && va.length === vb.length && va.every((x, i) => close(x, vb[i]!))) return "same";
    if (close(a[0]!.value, b[0]!.value)) return "same";
    return "different";
  }
  const na = normText(then);
  const nb = normText(now);
  if (!na || !nb) return "unknown";
  if (na === nb) return "same";
  return "unknown"; // non-numeric differences are judged by the model, flagged as such
}

export function normText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[‘’‛]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—−]/g, "-")
    .replace(/ /g, " ")
    .replace(/[^a-z0-9$€£₹¥.%' -]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Is `quote` really in `source`? Tolerates whitespace, case, punctuation and
 * "…" elisions, but every fragment of at least 8 characters must appear.
 */
export function quoteIsGrounded(quote: string, source: string): boolean {
  const src = normText(source);
  const fragments = quote
    .split(/\s*(?:\.\.\.|…)\s*/)
    .map(normText)
    .filter((f) => f.length >= 8);
  if (!fragments.length) return false;
  return fragments.every((f) => src.includes(f));
}

/** Does the original evidence actually contain the value we claimed? Used to tell "corrected" from "changed". */
export function evidenceSupports(value: string, evidence: string): boolean | null {
  if (!evidence.trim()) return null;
  const amounts = extractAmounts(value);
  if (amounts.length) {
    const ev = extractAmounts(evidence).map((x) => x.value);
    return amounts.every((a) => ev.some((v) => Math.abs(v - a.value) <= 0.005 * Math.max(v, a.value)));
  }
  return normText(evidence).includes(normText(value)) ? true : null;
}

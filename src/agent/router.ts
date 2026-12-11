import type { Effort } from "../llm/client";
import { isCheckable } from "../memory/freshness";
import type { MemoryPacket } from "../memory/recall";
import type { ClaimRow } from "../memory/store";
import type { SearchRequest } from "../search/types";
import { localDateKey } from "../time/tz";
import { FRESH_CUE, RECALL_CUE, SMALLTALK, VERIFY_CUE, contentTerms } from "./cues";

export type Intent = "smalltalk" | "recall" | "verify" | "fresh" | "research";

export interface PlannedSearch {
  req: SearchRequest;
  /** Why it was planned (shown in the trace). */
  why: string;
}

export interface Route {
  intents: Intent[];
  effort: Effort;
  prefetch: PlannedSearch[];
  /** Claims to re-verify, grouped by the episode time they were made. */
  /** `category` is the domain word from the original question ("Postgres", "CRM"), used to keep searches on topic. */
  verify: { claims: ClaimRow[]; since: number; category: string } | null;
  reasons: string[];
}

const MAX_VERIFY_ENTITIES = 6;
const MAX_VERIFY_CLAIMS = 18;

/**
 * Deterministic routing. No LLM call: the decisions are cheap to make from
 * cues plus what recall found, and every millisecond here is a millisecond
 * before the first token. Wrong guesses are cheap too: if the router plans no
 * search, the model can still search; if it prefetches needlessly, the cost
 * is one search call that ran in parallel with nothing else.
 */
export function routeTurn(text: string, memory: MemoryPacket, opts: { now: number; tz: string; clientSearch: boolean }): Route {
  const reasons: string[] = [];
  const intents: Intent[] = [];

  if (SMALLTALK.test(text)) {
    return { intents: ["smalltalk"], effort: "low", prefetch: [], verify: null, reasons: ["greeting/smalltalk"] };
  }

  const hasEpisodes = memory.episodes.length > 0;
  const recall = memory.recallCue || memory.windows.length > 0 || RECALL_CUE.test(text);
  if (recall) intents.push("recall");

  // Verification needs a past claim to verify and a cue asking about change/correctness.
  const verifyCue = VERIFY_CUE.test(text) || (recall && /\b(since|now|today|current|anymore|still)\b/i.test(text));
  // Stable facts (EOL dates, founding years) are normally skipped, but an
  // explicit "is that still correct?" about an answer made only of stable
  // facts still deserves a real check.
  let checkable = collectCheckableClaims(memory, false);
  if (verifyCue && !checkable.claims.length) checkable = collectCheckableClaims(memory, true);
  let verify: Route["verify"] = null;
  if (verifyCue && checkable.claims.length) {
    intents.push("verify");
    verify = checkable;
    reasons.push(`re-check ${checkable.claims.length} claims from ${new Set(checkable.claims.map((c) => c.entity)).size} entities`);
  } else if (verifyCue && recall && !hasEpisodes) {
    reasons.push("asks about change but nothing recalled");
  }

  const fresh = FRESH_CUE.test(text) || verifyCue;
  if (fresh) intents.push("fresh");

  const entityCount = new Set([...memory.matchedEntities, ...(verify?.claims.map((c) => c.entity) ?? [])]).size;
  const comparative = /\b(compare|comparison|vs\.?|versus|better|best|shortlist|options|alternatives|which (one|should))\b/i.test(text);
  if (comparative || entityCount >= 3) intents.push("research");

  // Effort: verification and multi-entity research earn more thinking;
  // memory-only questions and simple lookups answer best fast.
  const effort: Effort = verify || intents.includes("research") ? "medium" : "low";

  // Speculative search-ahead: only with a client-side provider, and only
  // when the question clearly needs the web. Saves a full model round-trip.
  const prefetch: PlannedSearch[] = [];
  if (opts.clientSearch) {
    if (verify) {
      prefetch.push(...planVerificationSearches(verify, opts));
    } else if (fresh && !memory.recallCue) {
      // A question about our own history ("what did I ask…") with nothing to
      // re-verify is answered from memory; the model can still search if needed.
      const q = searchableQuestion(text);
      if (q) {
        prefetch.push({ req: { query: q, kind: /\b(news|announce|launch|released?|shipped)\b/i.test(text) ? "news" : "general" }, why: "question needs fresh information" });
      }
    }
  }
  if (prefetch.length) reasons.push(`search-ahead ${prefetch.length} quer${prefetch.length === 1 ? "y" : "ies"}`);
  if (!intents.length) intents.push("research");

  return { intents, effort, prefetch, verify, reasons };
}

function collectCheckableClaims(memory: MemoryPacket, includeStable: boolean): { claims: ClaimRow[]; since: number; category: string } {
  const claims: ClaimRow[] = [];
  let since = Number.POSITIVE_INFINITY;
  let question = "";
  // Prefer claims from episodes the time window matched, then other recalled ones.
  const ordered = [...memory.episodes].sort(
    (a, b) => Number(b.reasons.some((r) => r.startsWith("asked"))) - Number(a.reasons.some((r) => r.startsWith("asked"))) || b.score - a.score,
  );
  for (const ep of ordered) {
    for (const c of ep.claims) {
      if ((!includeStable && !isCheckable(c)) || claims.length >= MAX_VERIFY_CLAIMS) continue;
      if (claims.some((x) => x.entity.toLowerCase() === c.entity.toLowerCase() && x.attribute.toLowerCase() === c.attribute.toLowerCase())) continue;
      claims.push(c);
      since = Math.min(since, c.observed_at);
    }
    if (claims.length) {
      question = ep.episode?.question ?? "";
      break; // verify the most relevant episode's claims, not everything ever said
    }
  }
  const entities = [...new Set(claims.map((c) => c.entity))].slice(0, MAX_VERIFY_ENTITIES);
  const kept = claims.filter((c) => entities.includes(c.entity));
  return { claims: kept, since: Number.isFinite(since) ? since : Date.now(), category: topicCategory(question, entities) };
}

const GENERIC = new Set(
  "compare comparison price prices pricing cost costs plan plans tier tiers paid starting cheapest best top shortlist options tools tool small startup team company current latest version versions monthly seat per need likely each list".split(" "),
);

/**
 * The domain word of a question, without an LLM: entity names are often
 * ambiguous ("Neon" is also a Gemini model, "Render" a verb), so searches
 * carry the category. Acronyms and capitalised words win ("CRM", "Postgres");
 * otherwise the first non-generic content word.
 */
export function topicCategory(question: string, entities: string[]): string {
  // Whole names and first words only: "CRM" in "Zoho CRM" is still a category.
  const entityWords = new Set(entities.flatMap((e) => [e.toLowerCase(), e.toLowerCase().split(/\s+/)[0]!]));
  const words = (question ?? "").replace(/^\s*\S+/, "").match(/[A-Za-z][A-Za-z0-9.+#-]*/g) ?? []; // skip the sentence's first word
  const proper = words.find((w) => /^[A-Z]/.test(w) && !entityWords.has(w.toLowerCase()) && !GENERIC.has(w.toLowerCase()) && contentTerms(w, 1).length > 0);
  if (proper) return proper.replace(/[.]+$/, "");
  return contentTerms(question ?? "", 12).find((t) => !entityWords.has(t) && !GENERIC.has(t) && !/^\d|'/.test(t)) ?? "";
}

/** Two lanes per entity: current state (pricing page/docs) and dated news since the original answer. */
export function planVerificationSearches(v: { claims: ClaimRow[]; since: number; category?: string }, opts: { now: number; tz: string }): PlannedSearch[] {
  const month = new Intl.DateTimeFormat("en-GB", { timeZone: opts.tz, month: "long", year: "numeric" }).format(new Date(opts.now));
  const sinceDay = localDateKey(v.since, opts.tz);
  const byEntity = new Map<string, string[]>();
  for (const c of v.claims) {
    const attrs = byEntity.get(c.entity) ?? [];
    attrs.push(c.attribute);
    byEntity.set(c.entity, attrs);
  }
  const out: PlannedSearch[] = [];
  for (const [entity, attrs] of byEntity) {
    const topic = summarizeAttributes(attrs);
    const cat = v.category && !entity.toLowerCase().includes(v.category.toLowerCase()) ? `${v.category} ` : "";
    out.push({ req: { query: `${entity} ${cat}${topic} ${month}`, depth: "deep", maxResults: 5 }, why: `current ${topic} for ${entity}` });
    out.push({ req: { query: `${entity} ${cat}${topic === "pricing" ? "pricing change OR new plan OR launch" : "announcement OR launch OR release"}`, kind: "news", since: sinceDay, maxResults: 4 }, why: `${entity} news since ${sinceDay}` });
  }
  return out;
}

function summarizeAttributes(attrs: string[]): string {
  const joined = attrs.join(" ").toLowerCase();
  if (/price|pricing|cost|plan|tier|seat|\$|fee/.test(joined)) return "pricing";
  if (/version|release/.test(joined)) return "latest version";
  return contentTerms(attrs.join(" "), 3).join(" ") || "latest";
}

/** Turn a conversational question into a search query without an LLM. */
export function searchableQuestion(text: string): string {
  const cleaned = text
    .replace(/\b(can you|could you|please|tell me|i want to know|do you know|hey|hi|quick question)\b[,:]?/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 220 ? contentTerms(cleaned, 12).join(" ") : cleaned;
}

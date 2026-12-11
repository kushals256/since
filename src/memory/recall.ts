import { RECALL_CUE, ftsQuery } from "../agent/cues";
import { describeWindow, resolveTimeReferences, type TimeWindow } from "../time/resolve";
import { DAY_MS, formatDay, formatDayTime, relativeDays } from "../time/tz";
import { freshness, type Freshness } from "./freshness";
import type { ClaimRow, CollectionRow, EpisodeRow, FactRow, NudgeRow, SourceRow, Store } from "./store";

/**
 * The context compiler. Runs before the model on every turn, in a few
 * milliseconds, and decides what the model should remember right now.
 *
 * Signals, in order of authority:
 *   1. Time windows resolved from the message ("last Tuesday" → a day).
 *   2. Entities the message names that memory already knows (Neon, HubSpot…).
 *   3. BM25 full-text match over past questions, answers and summaries.
 *   4. Collections ("the 5 CRM tools we shortlisted") created in a window
 *      or containing a named entity.
 *   5. Recency, as a tie-breaker.
 *
 * Memory is not a model-callable tool. The model keeps a single tool (web
 * search), and pre-compiling memory removes a model round-trip from every
 * memory question.
 */

export interface RecalledEpisode {
  episode: EpisodeRow;
  score: number;
  reasons: string[];
  claims: (ClaimRow & { freshness: Freshness })[];
  sources: SourceRow[];
}

export interface WindowRecall {
  window: TimeWindow;
  usedAlternative: boolean;
  episodeIds: string[];
  nearest?: { before?: EpisodeRow; after?: EpisodeRow };
}

export interface MemoryPacket {
  windows: WindowRecall[];
  episodes: RecalledEpisode[];
  collections: CollectionRow[];
  entityClaims: (ClaimRow & { freshness: Freshness })[];
  facts: FactRow[];
  nudges: NudgeRow[];
  coverage: { first: number | null; count: number };
  recallCue: boolean;
  matchedEntities: string[];
  timings: { ms: number };
}

export interface RecallInput {
  text: string;
  now: number;
  tz: string;
  /** Episodes already present verbatim in the thread history sent to the model. */
  excludeEpisodeIds?: string[];
}

const MAX_EPISODES = 6;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function matchEntities(text: string, known: { name: string; aliases: string[] }[]): string[] {
  const hits: string[] = [];
  for (const e of known) {
    for (const n of [e.name, ...e.aliases]) {
      if (n.length < 2) continue;
      if (new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(n)}($|[^\\p{L}\\p{N}])`, "iu").test(text)) {
        hits.push(e.name);
        break;
      }
    }
  }
  return hits;
}

export function compileMemory(store: Store, input: RecallInput): MemoryPacket {
  const t0 = performance.now();
  const { text, now, tz } = input;
  const exclude = new Set(input.excludeEpisodeIds ?? []);
  const recallCue = RECALL_CUE.test(text);
  const scored = new Map<string, { episode: EpisodeRow; score: number; reasons: string[] }>();

  const bump = (ep: EpisodeRow, score: number, reason: string) => {
    const cur = scored.get(ep.id) ?? { episode: ep, score: 0, reasons: [] };
    cur.score += score;
    if (!cur.reasons.includes(reason)) cur.reasons.push(reason);
    scored.set(ep.id, cur);
  };

  // 1. Time windows.
  const windows: WindowRecall[] = [];
  for (const w of resolveTimeReferences(text, now, tz)) {
    if (w.start > now) continue;
    // "is it still correct today?" uses today as the comparison point, not as a recall window.
    if (/^(today|right now)$/i.test(w.phrase.trim()) && /\b(still|correct|true|valid|accurate|current|changed?)\b[^.?!]{0,40}\btoday\b/i.test(text)) continue;
    let eps = store.episodesBetween(w.start, Math.min(w.end, now), 20);
    let usedAlternative = false;
    if (!eps.length && w.alternative) {
      const alt = store.episodesBetween(w.alternative.start, w.alternative.end, 20);
      if (alt.length) {
        eps = alt;
        usedAlternative = true;
      }
    }
    const weight = recallCue ? 4 : 1.5;
    for (const ep of eps) bump(ep, weight, `asked ${usedAlternative ? w.alternative!.label : w.label}`);
    const wr: WindowRecall = { window: w, usedAlternative, episodeIds: eps.map((e) => e.id) };
    if (!eps.length) wr.nearest = store.nearestEpisodes(w.start, w.end);
    windows.push(wr);
  }

  // 2. Known entities named in the message.
  const matchedEntities = matchEntities(text, store.allEntities());
  for (const ep of store.episodesForEntities(matchedEntities, 8)) bump(ep, 2, "mentions " + matchedEntities.slice(0, 3).join(", "));

  // 3. Lexical (BM25). Rank-normalised so scores compose with the others.
  const lexical = store.searchEpisodes(ftsQuery(text), 10);
  lexical.forEach(({ episode }, i) => bump(episode, 2.5 * (1 - i / Math.max(lexical.length, 1)), "similar topic"));

  // 5. Recency tie-breaker; drop episodes already in the visible thread.
  for (const s of scored.values()) s.score += 0.5 * Math.exp(-(now - s.episode.asked_at) / (30 * DAY_MS));
  const ranked = [...scored.values()]
    .filter((s) => !exclude.has(s.episode.id))
    .filter((s) => s.score >= 1.2 || s.reasons.some((r) => r.startsWith("asked")))
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_EPISODES);

  // Within the same day, present episodes chronologically.
  const episodes: RecalledEpisode[] = ranked.map((s) => ({
    ...s,
    claims: store.claimsForEpisode(s.episode.id).map((c) => ({ ...c, freshness: freshness(c, now) })),
    sources: store.sourcesFor(s.episode.id).filter((x) => x.cited).slice(0, 6),
  }));

  // 4. Collections: created in a referenced window, by a recalled episode, or containing a named entity.
  const collMap = new Map<number, CollectionRow>();
  for (const w of windows) {
    const range = w.usedAlternative && w.window.alternative ? w.window.alternative : w.window;
    for (const c of store.collectionsBetween(range.start, range.end)) collMap.set(c.id, c);
  }
  for (const c of store.collectionsForEpisodes(episodes.map((e) => e.episode.id))) collMap.set(c.id, c);
  if (/\b(shortlist|list|options|candidates|tools|vendors|picks)\b/i.test(text) && collMap.size === 0) {
    for (const c of store.recentCollections(3)) collMap.set(c.id, c);
  }
  const collections = [...collMap.values()].slice(0, 4);

  // Latest known claims for named entities that the recalled episodes don't already carry.
  const carried = new Set(episodes.flatMap((e) => e.claims.map((c) => c.id)));
  const entityClaims = matchedEntities
    .flatMap((n) => store.activeClaimsForEntity(n, 6))
    .filter((c) => !carried.has(c.id))
    .slice(0, 16)
    .map((c) => ({ ...c, freshness: freshness(c, now) }));

  // Nudges the user hasn't seen yet are always worth knowing about.
  const nudges = store.unseenNudges().slice(0, 3);

  return {
    windows,
    episodes,
    collections,
    entityClaims,
    facts: store.listFacts(),
    nudges,
    coverage: store.coverage(),
    recallCue,
    matchedEntities,
    timings: { ms: Math.round((performance.now() - t0) * 10) / 10 },
  };
}

// ------------------------------------------------------------------ render

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n).replace(/\s+\S*$/, "") + " …";
}

function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function renderClaim(c: ClaimRow & { freshness: Freshness }, now: number, tz: string): string {
  const age = relativeDays(c.observed_at, now, tz);
  const srcs = (JSON.parse(c.source_urls) as string[]).map(domainOf).slice(0, 2).join(", ");
  const state = c.status === "superseded" ? " status=\"superseded by a later observation\"" : "";
  return `    <claim id="C${c.id}" entity="${esc(c.entity)}" attribute="${esc(c.attribute)}" value="${esc(c.value)}" observed="${formatDay(c.observed_at, tz)} (${age})" volatility="${c.volatility}" ${c.freshness.stale ? 'stale="true"' : 'stale="false"'}${srcs ? ` sources="${esc(srcs)}"` : ""}${state}/>`;
}

/** Renders the packet as the <memory> block of the turn context. */
export function renderMemory(p: MemoryPacket, now: number, tz: string): string {
  const lines: string[] = ["<memory>"];
  lines.push(
    p.coverage.count
      ? `  <coverage>Memory holds ${p.coverage.count} past question${p.coverage.count === 1 ? "" : "s"}, the earliest on ${formatDay(p.coverage.first!, tz)}. Anything before that, or not listed here, you do not remember.</coverage>`
      : "  <coverage>Memory is empty: this is the first conversation on record. You have no past questions or answers to draw on.</coverage>",
  );

  for (const w of p.windows) {
    if (w.episodeIds.length) {
      const note = w.usedAlternative ? ` (nothing on ${w.window.label}; matched the other reading, ${w.window.alternative!.label})` : "";
      lines.push(`  <time_reference resolved='${esc(describeWindow(w.window))}' episodes="${w.episodeIds.length}"${note ? ` note="${esc(note.trim())}"` : ""}/>`);
    } else {
      const near: string[] = [];
      if (w.nearest?.before) near.push(`before: ${formatDay(w.nearest.before.asked_at, tz)} ("${esc(truncate(w.nearest.before.question, 80))}")`);
      if (w.nearest?.after) near.push(`after: ${formatDay(w.nearest.after.asked_at, tz)} ("${esc(truncate(w.nearest.after.question, 80))}")`);
      lines.push(
        `  <time_reference resolved='${esc(describeWindow(w.window))}' episodes="0">No conversations on record in this window.${near.length ? ` Nearest activity — ${near.join("; ")}.` : ""}</time_reference>`,
      );
    }
  }

  p.episodes.forEach((r, i) => {
    const e = r.episode;
    const budget = i < 3 ? 1600 : 500;
    lines.push(
      `  <episode id="E${i + 1}" asked="${formatDayTime(e.asked_at, e.tz)} ${esc(e.tz)} (${relativeDays(e.asked_at, now, tz)})" why="${esc(r.reasons.join("; "))}"${e.status !== "complete" ? ` status="${e.status}"` : ""}>`,
    );
    lines.push(`    <question>${esc(e.question)}</question>`);
    if (e.answer) lines.push(`    <your_answer>${esc(truncate(e.answer, budget))}</your_answer>`);
    else lines.push("    <your_answer>(no answer was recorded)</your_answer>");
    if (r.claims.length) {
      lines.push("    <claims_at_the_time>");
      for (const c of r.claims.slice(0, 14)) lines.push(renderClaim(c, now, tz));
      lines.push("    </claims_at_the_time>");
    }
    if (r.sources.length) {
      lines.push(`    <sources_then>${r.sources.map((s) => `${esc(domainOf(s.url))}${s.published_at ? ` (${esc(s.published_at.slice(0, 10))})` : ""}`).join(", ")}</sources_then>`);
    }
    lines.push("  </episode>");
  });

  for (const c of p.collections) {
    const members = JSON.parse(c.members_json) as string[];
    lines.push(`  <collection name="${esc(c.name)}" created="${formatDay(c.created_at, tz)} (${relativeDays(c.created_at, now, tz)})" members="${esc(members.join(", "))}">${esc(c.description)}</collection>`);
  }

  if (p.entityClaims.length) {
    lines.push("  <latest_known_claims>");
    for (const c of p.entityClaims) lines.push(renderClaim(c, now, tz));
    lines.push("  </latest_known_claims>");
  }

  if (p.facts.length) {
    lines.push(`  <about_the_user>${p.facts.map((f) => `${esc(f.key)}: ${esc(f.value)}`).join("; ")}</about_the_user>`);
  }

  for (const n of p.nudges) {
    lines.push(`  <unseen_nudge created="${formatDay(n.created_at, tz)}">${esc(n.title)} — ${esc(truncate(n.body, 300))}</unseen_nudge>`);
  }

  lines.push("</memory>");
  return lines.join("\n");
}

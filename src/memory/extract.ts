import { z } from "zod";
import type { Llm } from "../llm/client";
import { formatDayTime } from "../time/tz";
import { quoteIsGrounded } from "../verify/compare";
import { matchEntities } from "./recall";
import type { Store } from "./store";

/**
 * Write-behind memory. After an answer has streamed to the user, one
 * structured-output call turns the episode into durable, queryable memory:
 *
 *   summary      one line, indexed for full-text recall
 *   entities     canonical names + aliases (the recall index)
 *   claims       atomic (entity, attribute, value) facts with volatility,
 *                source numbers and a verbatim evidence quote — what later
 *                "is that still true?" questions re-verify
 *   collections  named sets the conversation created ("CRM shortlist")
 *   user_facts   durable facts about the user ("sales team size: 20")
 *   watch        whether the user asked to be told about future changes
 *
 * Canonicalisation: the extractor is shown the entity names and attribute
 * keys memory already uses, so "Neon"/"Neon Postgres"/"neon.tech" and
 * "Launch plan price"/"Launch tier monthly price" converge on one key,
 * which is what makes claim versioning (superseded_by) work.
 */

export const ExtractionSchema = z.object({
  summary: z.string().describe("One line under 140 chars: what the user wanted and the gist of the answer."),
  thread_title: z.string().describe("3-6 word title for the conversation."),
  entities: z.array(
    z.object({
      name: z.string().describe("Canonical name, reusing an existing name from <known_entities> when it refers to the same thing."),
      kind: z.enum(["company", "product", "person", "place", "technology", "organization", "other"]),
      aliases: z.array(z.string()).describe("Other names used for it, including domain names."),
    }),
  ),
  claims: z.array(
    z.object({
      entity: z.string(),
      attribute: z.string().describe("Short, reusable key such as 'Pro plan price' or 'latest stable version'. Reuse keys from <known_attributes> for the same fact."),
      value: z.string().describe("The value exactly as stated in the answer, with units, currency and billing period."),
      volatility: z.enum(["live", "volatile", "slow", "stable"]).describe("live: changes hourly (scores, stock prices). volatile: can change any week (prices, plans, versions, rankings). slow: changes over months (leadership, specs, policies). stable: won't change (history, definitions)."),
      source_numbers: z.array(z.number()).describe("The [n] sources the answer cited for this claim; empty if uncited."),
      evidence_quote: z.string().describe("A short verbatim quote from those sources that states the value; empty string if none."),
      source_date: z.string().nullable().describe("YYYY-MM-DD publish date of the main source if known."),
    }),
  ),
  collections: z.array(
    z.object({
      name: z.string().describe("e.g. 'CRM shortlist for 20-person sales team'"),
      description: z.string(),
      members: z.array(z.string()),
    }),
  ).describe("Only when the conversation explicitly creates or settles on a named set or shortlist of options."),
  user_facts: z.array(z.object({ key: z.string(), value: z.string() })).describe("Durable facts the USER stated about themselves or their situation. Not facts about the world."),
  watch: z.object({
    requested: z.boolean().describe("True only if the user asked to be told or kept updated about future changes."),
    description: z.string(),
    entities: z.array(z.string()),
    query: z.string().describe("A web search query that would surface a change."),
  }),
});
export type Extraction = z.infer<typeof ExtractionSchema>;

const SYSTEM = `You maintain the long-term memory of a chat assistant. Given one exchange, extract structured memory.
- Claims: only concrete, checkable facts that the ANSWER asserted about the world (prices, plans, versions, dates, people in roles, counts, rankings). One fact per claim. At most 20, most important first. Skip vague or subjective statements.
- Never invent values, quotes or sources. If the answer hedged ("about", "reportedly"), keep the hedge in the value.
- Collections: when the user or answer establishes a set of options (a shortlist, a comparison set), record it with all members.
- User facts: only what the user said about themselves (team size, role, stack, location, budget, preferences).`;

export interface ExtractDeps {
  store: Store;
  llm: Llm;
  model: string;
  now: () => number;
}

export async function extractEpisode(deps: ExtractDeps, episodeId: string): Promise<Extraction | null> {
  const { store } = deps;
  const ep = store.getEpisode(episodeId);
  if (!ep || ep.status !== "complete" || !ep.answer) return null;
  const sources = store.sourcesFor(episodeId);
  const cited = sources.filter((s) => s.cited);
  const sourceText = (cited.length ? cited : sources.slice(0, 8))
    .map((s) => `[${s.idx}] ${s.title} — ${s.domain}${s.published_at ? ` · ${s.published_at}` : ""}\n${s.snippet.slice(0, 1500)}`)
    .join("\n\n");

  const known = store.allEntities();
  const mentioned = matchEntities(`${ep.question}\n${ep.answer}`, known);
  const attrs = store.attributesFor(mentioned);

  const user = [
    `<asked_at>${formatDayTime(ep.asked_at, ep.tz)} ${ep.tz}</asked_at>`,
    `<question>\n${ep.question}\n</question>`,
    `<answer>\n${ep.answer}\n</answer>`,
    sourceText ? `<sources>\n${sourceText}\n</sources>` : "<sources>none</sources>",
    `<known_entities>${known.slice(0, 200).map((e) => e.name).join(", ") || "none"}</known_entities>`,
    `<known_attributes>${attrs.map((a) => `${a.entity}: ${a.attribute}`).join("; ") || "none"}</known_attributes>`,
  ].join("\n");

  const x = await deps.llm.structured({ model: deps.model, system: SYSTEM, user, schema: ExtractionSchema, effort: "low", maxTokens: 8000 });
  applyExtraction(store, ep.id, ep.asked_at, x, deps.now());
  return x;
}

/** Pure persistence of an extraction; separated so tests can feed fixtures. */
export function applyExtraction(store: Store, episodeId: string, observedAt: number, x: Extraction, now: number): { watchId?: number } {
  const ep = store.getEpisode(episodeId);
  if (!ep) return {};
  const sources = store.sourcesFor(episodeId);
  const byIdx = new Map(sources.map((s) => [s.idx, s]));
  let watchId: number | undefined;

  store.tx(() => {
    for (const e of x.entities) {
      if (!e.name.trim()) continue;
      store.upsertEntity(e.name.trim(), e.kind, e.aliases.filter((a) => a && a.toLowerCase() !== e.name.toLowerCase()), observedAt);
      store.linkEntity(episodeId, e.name.trim());
    }
  });

  for (const c of x.claims.slice(0, 20)) {
    if (!c.entity.trim() || !c.attribute.trim() || !c.value.trim()) continue;
    const srcs = c.source_numbers.map((n) => byIdx.get(n)).filter((s): s is NonNullable<typeof s> => !!s);
    // Keep the evidence quote only if it really is in one of the cited pages.
    const grounded = c.evidence_quote && srcs.some((s) => quoteIsGrounded(c.evidence_quote, `${s.title} ${s.snippet}`));
    store.insertClaim({
      episodeId,
      entity: c.entity.trim(),
      attribute: c.attribute.trim(),
      value: c.value.trim(),
      volatility: c.volatility,
      observedAt,
      sourceDate: c.source_date,
      sourceUrls: srcs.map((s) => s.url),
      evidence: grounded ? c.evidence_quote : srcs.map((s) => s.snippet).join(" … ").slice(0, 1000),
    });
  }

  store.tx(() => {
    for (const col of x.collections) {
      if (col.members.length) store.addCollection({ episodeId, name: col.name, description: col.description, members: col.members, createdAt: observedAt });
    }
    for (const f of x.user_facts) if (f.key.trim() && f.value.trim()) store.upsertFact(f.key.trim(), f.value.trim(), now, episodeId);
    store.setExtracted(episodeId, x.summary, x.entities.map((e) => e.name), now);
    if (ep.seq === 1 && x.thread_title.trim()) store.setThreadTitle(ep.thread_id, x.thread_title.trim().slice(0, 80));
  });

  if (x.watch.requested && x.watch.query.trim()) {
    watchId = store.createWatch({ episodeId, description: x.watch.description || x.summary, entities: x.watch.entities, query: x.watch.query, now }).id;
  }
  return { watchId };
}

import { z } from "zod";
import type { VerifyRow } from "../agent/events";
import type { SourceRegistry, TurnSource } from "../agent/sources";
import type { Llm } from "../llm/client";
import type { ClaimRow } from "../memory/store";
import { formatDay } from "../time/tz";
import { compareValues, evidenceSupports, quoteIsGrounded } from "./compare";

/**
 * Claim-level re-verification ("is your answer still correct?").
 *
 *   1. The model reads fresh evidence and, for every old claim, proposes the
 *      current value plus a verbatim quote and the source number.
 *   2. Code checks the quote is really in that source (grounding), compares
 *      old and new values numerically where it can (currency- and
 *      period-aware), and checks whether the *original* evidence supported
 *      the original value.
 *   3. Code assigns the verdict:
 *        held        new value equals old value, grounded
 *        changed     values differ, grounded, and the original was supported
 *        corrected   values differ, and the original evidence did not support
 *                    the old value (we were wrong then, the world didn't move)
 *        unverified  no grounded evidence either way
 *
 * The narrative model downstream receives these verdicts as facts. It never
 * gets to decide on its own that a price changed.
 */

const CheckSchema = z.object({
  results: z.array(
    z.object({
      claim_id: z.number().describe("The C-number of the claim being checked."),
      current_value: z.string().nullable().describe("The value as the evidence states it today, in the same units as the old value if possible; null if the evidence doesn't say."),
      quote: z.string().nullable().describe("A short verbatim quote (under 200 chars) copied exactly from the source that states the current value; null if none."),
      source: z.number().nullable().describe("The [n] number of the source the quote comes from."),
      assessment: z.enum(["same", "different", "not_found"]),
      original_seems_wrong: z.boolean().describe("True only if the evidence shows the old value was already wrong when it was stated (e.g. a source dated before then shows a different value)."),
      note: z.string().describe("At most one short sentence, e.g. 'Plan renamed from Pro to Launch' or 'Only annual price listed'."),
    }),
  ),
});

const SYSTEM = `You check old factual claims against fresh web evidence. For each claim, find what the evidence says now.
Rules:
- Copy quotes exactly, character for character, from the numbered source text. Never paraphrase inside a quote.
- If the evidence doesn't clearly state the attribute, use assessment "not_found" with null value/quote/source. Don't guess.
- Watch for traps: a different plan or tier, monthly vs annual billing, a different currency or region, a promotional price, an outdated article. Mention them in the note.
- If a plan was renamed, compare the equivalent plan and say so in the note.`;

export interface VerifyInput {
  claims: ClaimRow[];
  evidence: TurnSource[];
  llm: Llm;
  model: string;
  tz: string;
  signal?: AbortSignal;
}

export function planRows(claims: ClaimRow[]): VerifyRow[] {
  return claims.map((c) => ({
    claimId: c.id,
    entity: c.entity,
    attribute: c.attribute,
    then: c.value,
    thenDate: c.observed_at,
    verdict: "checking" as const,
  }));
}

/**
 * Checks claims one entity at a time, in parallel. Each call sees only the
 * evidence that mentions its entity: smaller prompts, shorter JSON, and the
 * slowest entity sets the wall time instead of the sum of all of them.
 */
export async function verifyClaims(input: VerifyInput, registry: SourceRegistry): Promise<VerifyRow[]> {
  const groups = new Map<string, ClaimRow[]>();
  for (const c of input.claims) groups.set(c.entity, [...(groups.get(c.entity) ?? []), c]);
  if (groups.size <= 1) return verifyGroup(input, registry);
  const results = await Promise.all(
    [...groups.entries()].map(([entity, claims]) => {
      const evidence = evidenceFor(entity, input.evidence);
      return verifyGroup({ ...input, claims, evidence: evidence.length ? evidence : input.evidence }, registry);
    }),
  );
  const byId = new Map(results.flat().map((r) => [r.claimId, r]));
  return planRows(input.claims).map((r) => byId.get(r.claimId) ?? r);
}

/** Sources that mention the entity (its full name, or its distinctive first word). */
function evidenceFor(entity: string, evidence: VerifyInput["evidence"]): VerifyInput["evidence"] {
  const names = [entity.toLowerCase(), entity.toLowerCase().split(/\s+/)[0]!].filter((n) => n.length >= 3);
  return evidence.filter((s) => {
    const hay = `${s.title} ${s.url} ${s.snippet}`.toLowerCase();
    return names.some((n) => hay.includes(n));
  });
}

async function verifyGroup(input: VerifyInput, registry: SourceRegistry): Promise<VerifyRow[]> {
  const rows = planRows(input.claims);
  if (!input.evidence.length) {
    return rows.map((r) => ({ ...r, verdict: "unverified", note: "No fresh evidence could be retrieved." }));
  }

  const claimsText = input.claims
    .map((c) => `C${c.id}: ${c.entity} — ${c.attribute} = "${c.value}" (stated ${formatDay(c.observed_at, input.tz)})`)
    .join("\n");
  const evidenceText = input.evidence
    .map((s) => `[${s.idx}] ${s.title} — ${s.domain}${s.publishedAt ? ` · published ${s.publishedAt}` : ""}\n${s.snippet}`)
    .join("\n\n");

  let parsed: z.infer<typeof CheckSchema>;
  try {
    parsed = await input.llm.structured({
      model: input.model,
      system: SYSTEM,
      user: `<claims>\n${claimsText}\n</claims>\n\n<evidence>\n${evidenceText}\n</evidence>`,
      schema: CheckSchema,
      effort: "low",
      maxTokens: 6000,
      signal: input.signal,
    });
  } catch (e) {
    return rows.map((r) => ({ ...r, verdict: "unverified", note: `Checker failed: ${e instanceof Error ? e.message : String(e)}` }));
  }

  const byId = new Map(parsed.results.map((r) => [r.claim_id, r]));
  return rows.map((row) => {
    const claim = input.claims.find((c) => c.id === row.claimId)!;
    const r = byId.get(row.claimId);
    if (!r || r.assessment === "not_found" || !r.current_value) {
      return { ...row, verdict: "unverified", note: r?.note || "Not stated in the fresh evidence." };
    }
    const src = r.source != null ? registry.get(r.source) : undefined;
    const grounded = !!(src && r.quote && quoteIsGrounded(r.quote, `${src.title} ${src.snippet}`));
    if (!grounded) {
      return {
        ...row,
        verdict: "unverified",
        now: r.current_value,
        sourceIdx: src?.idx,
        note: "The checker's quote could not be found in the cited page, so this is not treated as verified.",
      };
    }

    const cmp = compareValues(claim.value, r.current_value);
    // Code decides when it can; the model's assessment only breaks "unknown".
    const same = cmp === "same" || (cmp === "unknown" && r.assessment === "same");
    const base = { ...row, now: r.current_value, quote: r.quote!, sourceIdx: src!.idx, note: r.note || undefined };
    if (same) return { ...base, verdict: "held" };

    const supported = evidenceSupports(claim.value, claim.evidence);
    const publishedBeforeThen = src!.publishedAt ? Date.parse(src!.publishedAt) < claim.observed_at - 86_400_000 : false;
    const corrected = supported === false || (r.original_seems_wrong && publishedBeforeThen);
    const judged = cmp === "unknown" ? " (difference judged by the model; units or wording differ)" : "";
    return {
      ...base,
      verdict: corrected ? "corrected" : "changed",
      note: [r.note, judged.trim()].filter(Boolean).join(" ") || undefined,
    };
  });
}

/** The <verification> block injected into the narrative model's context. */
export function renderVerification(rows: VerifyRow[], tz: string): string {
  const lines = rows.map((r) => {
    const now = r.now ? ` now="${r.now}"` : "";
    const src = r.sourceIdx ? ` source="[${r.sourceIdx}]"` : "";
    const quote = r.quote ? ` quote="${r.quote.replace(/"/g, "'")}"` : "";
    const note = r.note ? ` note="${r.note.replace(/"/g, "'")}"` : "";
    return `  <row entity="${r.entity}" attribute="${r.attribute}" then="${r.then}" then_date="${formatDay(r.thenDate, tz)}"${now} verdict="${r.verdict}"${src}${quote}${note}/>`;
  });
  return `<verification>\n${lines.join("\n")}\n</verification>`;
}

/**
 * npm run eval — replayable end-to-end evaluation against the live APIs.
 *
 *  1. Builds backdated history in a throwaway database (same as `npm run seed`).
 *  2. Asks each probe from scripts/scenarios.ts at the real current time.
 *  3. Scores each answer two ways:
 *       - deterministic checks on the event stream (did recall find the
 *         episode? did verification run? did it cite? did it search for "thanks"?)
 *       - an LLM judge against a one-line rubric (pass/fail with a reason)
 *  4. Reports first-visible-output and total latency (p50/p95).
 *
 * Flags: --runs=N repeats each probe; --keep keeps the eval database.
 * Costs real API credits (≈3 seed turns + 6 probes per run, plus judge calls).
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { createApp } from "../src/app";
import type { AgentEvent } from "../src/agent/events";
import { ManualClock } from "../src/clock";
import { formatDayTime } from "../src/time/tz";
import { PROBES, seedQuestions, type Probe } from "./scenarios";

const runs = Number(process.argv.find((a) => a.startsWith("--runs="))?.split("=")[1] ?? 1);
const keep = process.argv.includes("--keep");
const dir = mkdtempSync(path.join(os.tmpdir(), "since-eval-"));
const clock = new ManualClock(Date.now());
const app = createApp({ clock, config: { dbPath: path.join(dir, "eval.db"), prewarm: false } });
const tz = app.config.defaultTz;

const Judge = z.object({ pass: z.boolean(), reason: z.string().describe("One sentence.") });

console.log(`Eval: ${app.config.model}, search=${app.search?.name ?? "anthropic"}, tz=${tz}, runs=${runs}\n`);
console.log("Seeding backdated history…");
for (const q of seedQuestions(Date.now(), tz)) {
  clock.set(q.at);
  await app.agent.runTurn({ message: q.question, tz, origin: "seed" }, () => {});
  console.log(`  ✓ ${q.label}: ${q.question.slice(0, 70)}`);
}
await app.queue.idle();
console.log(`  ${app.store.stats().activeClaims} claims extracted\n`);
// What the judge needs to grade recall: the seeded conversations as they happened.
const seededHistory = app.store
  .timeline()
  .filter((e) => e.origin === "seed")
  .reverse()
  .map((e) => `<earlier_conversation asked="${formatDayTime(e.asked_at, tz)}">\nQ: ${e.question}\nA: ${(e.answer ?? "").slice(0, 2500)}\n</earlier_conversation>`)
  .join("\n");

/** The numbered sources of a turn, so the judge can check [n] citations. */
function sourceList(events: AgentEvent[]): string {
  const seen = new Map<number, string>();
  for (const e of events) {
    if (e.type !== "sources") continue;
    for (const src of e.sources) seen.set(src.idx, `[${src.idx}] ${src.title} (${src.url})${src.publishedAt ? `, published ${src.publishedAt}` : ""}\n    ${src.snippet.replace(/\s+/g, " ").slice(0, 400)}`);
  }
  return [...seen.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v).join("\n") || "(none)";
}

interface Row {
  probe: string;
  run: number;
  checks: Record<string, boolean>;
  judge: { pass: boolean; reason: string };
  firstVisibleMs: number | null;
  firstTokenMs: number | null;
  totalMs: number;
  searches: number;
  answer: string;
}

function deterministic(p: Probe, events: AgentEvent[], answer: string): Record<string, boolean> {
  const c: Record<string, boolean> = {};
  const mem = events.find((e) => e.type === "memory");
  const searches = events.filter((e) => e.type === "search" && e.state === "done").length;
  if (p.expect.recallsEpisode) c.recall = !!(mem && mem.type === "memory" && (mem.episodes.length > 0 || mem.windows.some((w) => w.found > 0)));
  if (p.expect.verifies) c.verify = events.some((e) => e.type === "verify_result");
  if (p.expect.cites) c.cites = /\[\d+\]/.test(answer);
  if (p.expect.noSearch) c.noSearch = searches === 0;
  if (p.expect.noRecord) c.noRecord = !!(mem && mem.type === "memory" && mem.windows.length > 0 && mem.windows.every((w) => w.found === 0));
  for (const [i, re] of (p.expect.mentions ?? []).entries()) c[`mentions${i + 1}`] = re.test(answer);
  return c;
}

const rows: Row[] = [];
clock.set(Date.now());
for (let run = 1; run <= runs; run++) {
  let threadId: string | undefined;
  for (const p of PROBES) {
    clock.set(Date.now());
    const events: AgentEvent[] = [];
    const t0 = Date.now();
    let firstVisible: number | null = null;
    let answer = "";
    let firstToken: number | null = null;
    try {
      const r = await app.agent.runTurn({ message: p.question, tz, threadId: p.id === "smalltalk" ? threadId : undefined }, (e) => {
        events.push(e);
        if (firstVisible === null && (e.type === "delta" || e.type === "verify_plan")) firstVisible = Date.now() - t0;
      });
      answer = r.answer;
      threadId = r.threadId;
      firstToken = r.trace.timings.firstTokenMs ?? null;
    } catch (e) {
      answer = `ERROR: ${e instanceof Error ? e.message : e}`;
    }
    const totalMs = Date.now() - t0;
    const judge = await app.llm
      .structured({
        model: app.config.model,
        system:
          "You grade a chat assistant's answer against a rubric. Be strict: pass only if every part of the rubric is met. It is now " +
          formatDayTime(Date.now(), tz) +
          " (so 'last Tuesday' is the most recent Tuesday before today)" +
          ". Grade the answer's behaviour against the rubric only. Do not mark facts wrong from your own memory: your training data is older than today, and versions, prices and releases you have never heard of may be real. The assistant's cited sources are the evidence for what is true now; the record of earlier conversations is ground truth for what was asked and answered before.",
        user: `<question>${p.question}</question>\n<rubric>${p.rubric}</rubric>\n<record_of_earlier_conversations>\n${seededHistory}\n</record_of_earlier_conversations>\n<sources_the_assistant_read>\n${sourceList(events)}\n</sources_the_assistant_read>\n<answer>\n${answer}\n</answer>`,
        schema: Judge,
        effort: "low",
        maxTokens: 1000,
      })
      .catch((e) => ({ pass: false, reason: `judge failed: ${e instanceof Error ? e.message : e}` }));
    const row: Row = {
      probe: p.id,
      run,
      checks: deterministic(p, events, answer),
      judge,
      firstVisibleMs: firstVisible,
      firstTokenMs: firstToken,
      totalMs,
      searches: events.filter((e) => e.type === "search" && e.state === "done").length,
      answer,
    };
    rows.push(row);
    const ok = Object.values(row.checks).every(Boolean) && judge.pass;
    console.log(
      `${ok ? "PASS" : "FAIL"}  ${p.id.padEnd(20)} first output ${fmt(row.firstVisibleMs)}, total ${fmt(totalMs)}, ${row.searches} searches  ${Object.entries(row.checks).filter(([, v]) => !v).map(([k]) => `✗${k}`).join(" ")}\n      judge: ${judge.reason}`,
    );
  }
}

function fmt(ms: number | null): string {
  return ms == null ? "–" : `${(ms / 1000).toFixed(1)}s`;
}
function pct(xs: number[], p: number): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}

const passed = rows.filter((r) => Object.values(r.checks).every(Boolean) && r.judge.pass).length;
const fv = rows.map((r) => r.firstVisibleMs).filter((x): x is number => x != null);
const tot = rows.map((r) => r.totalMs);
console.log(`\n${passed}/${rows.length} passed`);
console.log(`first visible output p50 ${fmt(pct(fv, 50))}, p95 ${fmt(pct(fv, 95))}; total p50 ${fmt(pct(tot, 50))}, p95 ${fmt(pct(tot, 95))}`);

mkdirSync("data", { recursive: true });
const out = path.join("data", `eval-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(out, JSON.stringify({ model: app.config.model, search: app.search?.name ?? "anthropic", rows }, null, 2));
console.log(`details: ${out}`);
if (!keep) rmSync(dir, { recursive: true, force: true });
process.exit(passed === rows.length ? 0 : 1);

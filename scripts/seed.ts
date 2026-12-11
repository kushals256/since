/**
 * npm run seed — build realistic, backdated history so the typical
 * example questions ("What did I ask you on 3 November?", "Last Tuesday I
 * asked about Postgres hosting…", "On Monday we shortlisted 5 CRM tools…")
 * work on a fresh install.
 *
 * Each seed question is asked of the real agent with the clock set to the
 * past instant: real searches, real answers, real claim extraction. Only the
 * timestamps are in the past. Episodes are tagged origin='seed' and shown as
 * demo history in the UI. Uses API credits (3 agent turns + extraction).
 */
import { createApp } from "../src/app";
import { ManualClock } from "../src/clock";
import { formatDayTime } from "../src/time/tz";
import { seedQuestions } from "./scenarios";

const force = process.argv.includes("--force");
const clock = new ManualClock(Date.now());
const app = createApp({ clock });
const tz = app.config.defaultTz;

const existing = app.store.timeline(1000).filter((e) => e.origin === "seed");
if (existing.length && !force) {
  console.log(`Seed history already present (${existing.length} episodes). Run with --force to add another copy.`);
  process.exit(0);
}

const qs = seedQuestions(Date.now(), tz);
console.log(`Seeding ${qs.length} backdated conversations into ${app.config.dbPath} (time zone ${tz})\n`);

for (const q of qs) {
  clock.set(q.at);
  process.stdout.write(`  ${formatDayTime(q.at, tz)} (${q.label}): ${q.question}\n    `);
  const t0 = Date.now();
  try {
    const r = await app.agent.runTurn({ message: q.question, tz, origin: "seed" }, (e) => {
      if (e.type === "search" && e.state === "done") process.stdout.write(".");
    });
    console.log(` answered in ${((Date.now() - t0) / 1000).toFixed(1)}s, ${r.answer.length} chars`);
  } catch (e) {
    console.log(` failed: ${e instanceof Error ? e.message : e}`);
  }
}

process.stdout.write("\n  Extracting claims and entities");
const timer = setInterval(() => process.stdout.write("."), 1000);
await app.queue.idle();
clearInterval(timer);
const s = app.store.stats();
console.log(`\n\nDone: ${s.episodes} episodes, ${s.activeClaims} claims about ${s.entities} entities.`);
console.log('Now run `npm run dev` and try: "Last Tuesday I asked you about Postgres hosting. Has any pricing changed since then?"\n');
process.exit(0);

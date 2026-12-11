/**
 * npm run chat — the same agent in a terminal. Shares memory with the web UI
 * (same SQLite file). Demonstrates that the engine is headless: the web app
 * and this CLI are two transports over Agent.runTurn().
 */
import readline from "node:readline/promises";
import { createApp } from "../src/app";
import type { AgentEvent } from "../src/agent/events";
import { formatDay } from "../src/time/tz";

const app = createApp();
const tz = app.config.defaultTz;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const violet = (s: string) => `\x1b[35m${s}\x1b[0m`;
const VERDICT: Record<string, string> = { held: "\x1b[32mstill true\x1b[0m", changed: "\x1b[33mchanged\x1b[0m", corrected: "\x1b[31mI was wrong\x1b[0m", unverified: dim("couldn't verify"), checking: dim("checking") };

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
let threadId: string | undefined;
console.log(dim(`Since (${app.config.model}, ${app.search?.name ?? "anthropic server-side"} search). Ctrl+C to quit, /new for a new thread.\n`));

for (;;) {
  const q = (await rl.question("\x1b[1myou ›\x1b[0m ")).trim();
  if (!q) continue;
  if (q === "/new") {
    threadId = undefined;
    console.log(dim("new thread\n"));
    continue;
  }
  let streaming = false;
  const ctrl = new AbortController();
  const onSig = () => ctrl.abort();
  process.once("SIGINT", onSig);
  const emit = (e: AgentEvent) => {
    switch (e.type) {
      case "memory":
        for (const w of e.windows) if (!w.found) console.log(violet(`  memory: nothing on record for ${w.label}`));
        for (const ep of e.episodes.slice(0, 3)) console.log(violet(`  memory: ${formatDay(ep.askedAt, tz)} “${ep.question.slice(0, 90)}”`));
        break;
      case "search":
        if (e.state === "done") console.log(dim(`  ${e.lane === "verify" ? "re-check" : "search"}: ${e.query} (${e.results} results${e.cached ? ", cached" : ""})`));
        break;
      case "verify_result":
        console.log(violet("  then → now"));
        for (const r of e.rows) console.log(`    ${r.entity}, ${r.attribute}: ${r.then} → ${r.now ?? "?"}  ${VERDICT[r.verdict]}`);
        break;
      case "delta":
        if (!streaming) {
          process.stdout.write("\n");
          streaming = true;
        }
        process.stdout.write(e.text);
        break;
      case "error":
        console.log(`\n\x1b[31m${e.message}\x1b[0m`);
        break;
      case "done":
        threadId = e.threadId;
        console.log(dim(`\n\n  ${(e.trace.timings.totalMs / 1000).toFixed(1)}s total, first word ${((e.trace.timings.firstTokenMs ?? 0) / 1000).toFixed(1)}s\n`));
        break;
    }
  };
  try {
    await app.agent.runTurn({ message: q, threadId, tz }, emit, ctrl.signal);
  } catch {
    /* printed via the error event */
  } finally {
    process.off("SIGINT", onSig);
  }
}

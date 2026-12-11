# Since

A chat agent with web search that remembers what you asked, when, and what was true then. Ask "what did I ask you on 3 November? Is that still correct?" and it finds the conversation, re-checks each claim against today's web, and marks every one as **still true**, **changed**, **I was wrong** or **couldn't verify**.

Why it's built this way: [DESIGN.md](DESIGN.md).

## Quick start

Requires Node 22.13 or later.

```bash
npm install
cp .env.example .env      # add a model key and a search key (below)
npm run dev               # http://localhost:3000
```

You need a model key, set one of two ways:

- **Anthropic:** `ANTHROPIC_API_KEY`. Uses Claude Opus 5.5. If you have no search key, it falls back to Anthropic's server-side web search.
- **Any OpenAI-compatible API:** `LLM_API_KEY`, plus `TAVILY_API_KEY` (or `EXA_API_KEY` / `BRAVE_API_KEY`). The default endpoint is NVIDIA (free key at build.nvidia.com), using `nvidia/nemotron-3-ultra-550b-a55b` for answers and `nvidia/nemotron-3.5-super-vl-120b-a12b` for background work, with reasoning off. For OpenRouter, Groq, Together or a local Ollama, change `LLM_BASE_URL` and `MODEL`.

A search key is recommended either way: with one, the app can search ahead, cache, and pre-warm, so answers come back faster. `.env.example` lists every setting.

## Try it

A new install has no memory yet. To give it a history, you can either:

- **Talk to it for a few days.** Ask about Postgres hosting prices, or for a CRM shortlist.
- **Seed it.** `npm run seed` asks three real questions with backdated clocks:
  - last 3 November: Node LTS
  - last Tuesday: Postgres hosting
  - this Monday: a five-CRM shortlist

Then ask:

- *What did I ask you on 3 November? Is your answer still correct today?*
- *Has Postgres hosting pricing changed since last Tuesday?*
- *What's changed with the CRMs on my shortlist since Monday?*
- *What did I ask you on 14 October?* (nothing on record, so it should say so)
- *Watch Neon's pricing for me.* (the sweeper re-checks it and nudges you only on a real change)

Set `DEV_TIME_TRAVEL=true` to show a "Pretend it's" control under the composer for testing dates.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the server with reload on change |
| `npm start` | Start the server |
| `npm run chat` | Start a terminal client against the same memory (`/new` starts a new thread) |
| `npm run seed` | Seed backdated conversations (`--force` to re-seed) |
| `npm run eval` | Run the scenario eval on a temporary database: rule checks, a model judge, p50/p95 latency; writes `data/eval-*.json` (`--runs=N`) |
| `npm test` | Run 50 tests with a fake model and fake search (no keys, no network) |
| `npm run typecheck` | Type-check with `tsc --noEmit` |

## Layout

```
src/
  time/       resolve.ts: "last Tuesday" → exact windows; tz.ts: DST-safe local-time math
  memory/     SQLite schema, Store, compileMemory (recall), background claim extraction
  agent/      router (rules), prompts, streaming tool loop, orchestrator, source numbering
  llm/        Anthropic client; adapter for OpenAI-compatible APIs (same stream events)
  verify/     value comparison and quote grounding; verdicts held / changed / corrected / unverified
  search/     Tavily, Exa and Brave providers; cache, merging of identical queries, query scrubbing
  watch/      sweeper for watched topics and cache pre-warming; macOS notifications
  app.ts      composition root (all dependencies injectable)
  http.ts     Hono routes; SSE for each turn plus an ambient event channel
public/       UI (vanilla JS, no build step)
scripts/      seed, eval, terminal chat, scenarios
test/         unit and end-to-end tests with a fake model and fake search
```

## Privacy

Everything is stored in `data/since.db` on your machine. Queries are scrubbed of emails, phone numbers and card numbers before they're sent to a search provider. "Forget this" on an answer deletes it along with the claims, sources and watches that came from it. "What I remember" lists stored facts about you, and you can delete them. The server listens on `127.0.0.1` by default.

## License

MIT

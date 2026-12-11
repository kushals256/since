# Design: Since

Since is a chat agent with web search that treats every answer as a dated claim. It remembers what you asked, when you asked it, and what was true at the time. When you ask "is that still right?", it re-checks those claims against today's web and tells you which ones held, which changed, and which were wrong to begin with.

## Summary

- **Memory is compiled, not fetched.** Before the model runs, code turns phrases like "last Tuesday" or "3 November" into exact local-time windows. It pulls the matching conversations, plus anything that mentions a known entity, and hands them over in a `<memory>` block. The model's only tool is web search.
- **Answers become versioned claims.** After each answer, a background step extracts claims such as "Neon · Launch plan price = $19/mo", each with its source, quote, date and a volatility class. A new value supersedes the old one instead of overwriting it.
- **Code decides re-check verdicts.** The model proposes current values with verbatim quotes. Code checks that each quote is in the cited page, compares amounts, currency and billing period, and checks whether the original answer was supported when it was given. The verdicts are **held**, **changed** (the world moved), **corrected** (the earlier answer was wrong) and **unverified**.
- **Fast where it counts.** The router is rules, not a model call. Searches the turn will need start before the model does. On a re-check, the UI shows what was said then immediately, and fills in verdicts as evidence arrives. Background watches pre-warm the search cache.
- **Any model.** Claude Opus 5.5 through the Anthropic SDK, or any OpenAI-compatible API (NVIDIA by default) through an adapter that emits the same stream events.
- **Measured:**
  - NVIDIA Nemotron 3 Ultra with Tavily passed 9 of 12 scenario runs.
  - The first visible output arrives in 0.9 s at p50.
  - Re-checks finish in 10 to 30 s.

## How a turn works

```
question ─► save the episode (asked_at, tz)        the question survives even if the turn fails
         ─► resolve time phrases                   chrono-node + own tz math; ambiguous phrases get two windows
         ─► compile memory                         time windows ∪ known entities ∪ FTS5 BM25 ∪ recency → <memory>
         ─► route (rules, ~0 ms)                   smalltalk / recall / verify / fresh / research + effort level
         ─► search ahead (parallel, 4.5–7 s cap)   verify: "state" lane + "news" lane since the old answer's date
         ─► verify (re-checks only)                one call per company, in parallel: model proposes values + quotes,
                                                   code decides verdicts
         ─► answer                                 Opus 5.5 or any OpenAI-compatible model, streamed;
                                                   one tool, web_search (≤5 queries a call)
         ─► save answer, sources, trace
         ─► extract in the background              structured output → entities, versioned claims, collections, watches
sweeper:    re-checks watched topics every few hours, pre-warms the search cache, nudges only on a material change
```

## Architecture

```
 Browser UI (vanilla JS)          Terminal client (npm run chat)
        │  POST /api/chat → SSE per turn            ▲  GET /api/events → ambient SSE
        ▼                                           │  (nudges, memory updates)
 ┌──────────────────────────── Hono HTTP (http.ts) ─┴───────────────────────────┐
 │  threads · timeline · memory · facts · watches · nudges · episodes (forget)  │
 └───────┬──────────────────────────────────────────────────────────────────────┘
         ▼
 Agent orchestrator (agent/orchestrator.ts): one turn, start to finish
   ├─ time/resolve.ts       phrases → local-time windows          (pure, no I/O)
   ├─ memory/recall.ts      windows + entities + BM25 → <memory>  (SQL only)
   ├─ agent/router.ts       intents, effort, search-ahead plan    (rules only)
   ├─ search/service.ts     cache · merge in-flight · scrub PII ─► Tavily | Exa | Brave
   ├─ verify/engine.ts      per-company checks; compare.ts decides verdicts
   └─ agent/loop.ts         stream → parallel tool calls → repeat (≤5 rounds)
                               │
                               ▼
                         Llm interface (llm/)
                  AnthropicLlm  |  OpenAiCompatLlm (NVIDIA, OpenRouter, Ollama…)

 Store (memory/store.ts, node:sqlite) ◄── every component above reads or writes here
 JobQueue ─► extract.ts   after each answer: entities, versioned claims, collections, facts, watches
 Sweeper  ─► watches      re-check every few hours, pre-warm the search cache, nudge on material change
```

The stack is Node 22 and TypeScript, with Hono for HTTP and server-sent events. Storage is `node:sqlite` with FTS5, which needs no native build. Validation uses zod and date parsing uses chrono-node. The UI is vanilla JS, with marked and DOMPurify for rendering. There's no build step and no framework.

`createApp()` is the only composition root, and every dependency can be injected: the model, the search provider, the clock and the database path. The tests rely on this.

## Components

### Time resolver (`time/resolve.ts`, `time/tz.ts`)

Dates are where models drift, so time phrases are resolved in tested code before the model runs. The output is a list of windows: `{phrase, start, end, label, alternative?}`.

- **Relative phrases** are handled by rules: "today", "yesterday", "the day before yesterday", "this/last/past week, month or year", "N days/weeks/months ago", and weekdays with "last", "this" or no modifier. Weeks start on Monday.
- **Ambiguity is explicit.** "Last Tuesday" said on a Thursday could mean two days ago or nine. The resolver returns the primary reading and an alternative, and memory falls back to the alternative only when the primary window is empty. A bare weekday said on that same weekday gets today as its alternative.
- **Explicit dates** come from chrono-node. A date with no year that would land in the future means last year ("3 November", asked in December). If a stated weekday contradicts the date, that's flagged. The words "may" and "march" count as months only when the context supports it, so "march of progress" doesn't become a date.
- **Ranges:** "between X and Y" and "from X to Y" merge into one window, and "since X" is an open window ending now.
- **Time zones:** all window maths uses the user's IANA zone through `Intl`, with a DST correction when converting local midnight to UTC. The browser sends its zone with every message.

### Memory (`memory/`)

The **episode** is the unit of memory: one question and answer, stamped with `asked_at`, `answered_at`, the time zone and the local date. Each episode also stores its sources, searches, claims and a trace. The question is saved before any other work, so a turn that fails still appears in the timeline with its status.

**`compileMemory`** builds the `<memory>` block for a turn. It scores past episodes from four signals and sums the scores:

| Signal | Score |
| --- | --- |
| Asked inside a resolved time window | +4 if the message has a recall cue ("did I ask", "you told me", "we shortlisted"), else +1.5 |
| Mentions a known entity, matched by name or alias on word boundaries | +2 |
| FTS5 BM25 match over question, answer and summary (porter stemmer, column-weighted) | up to +2.5, normalised by rank |
| Recency tie-breaker | 0.5 · e^(−age / 30 days) |

- **What's kept:** the top 6 episodes that score at least 1.2, plus every episode inside a matched window. The current episode and the thread's visible history are excluded.
- **Skipped windows:** "today" in "is it still correct today?" names the comparison point, not something to look up, so it's skipped.
- **The rendered block** contains:
  - a coverage line: how many questions memory holds and the earliest date
  - per window, the matching episodes, or "No conversations on record" plus the nearest activity before and after
  - per episode, the question, a summary, the claims made at the time with a stale flag, and the sources read then
  - named collections (such as "the CRM shortlist") and the latest known claims for any entity mentioned
  - durable facts about the user, and any unseen alert from a watch

The system prompt forbids inventing the past and asks for both absolute and relative dates ("Tue 8 Dec, 3 days ago").

**Freshness.** Each claim has a volatility class that sets how long it stays fresh. Live claims (scores, stock prices) last 1 hour. Volatile claims (prices, plans, versions) last 7 days. Slow claims (leadership, specs) last 90 days. Stable claims (history, definitions) never expire.

### Router (`agent/router.ts`, `agent/cues.ts`)

Routing is deterministic. Regex cues pick intents: smalltalk, recall, verify, fresh and research. Research comes from comparison words or from three or more entities.

**Effort and search-ahead:**
- Verification and research run at medium effort, and everything else at low.
- With a client-side search provider, the router also plans searches to run before the model starts.
- A fresh-information question gets one search built from the question without filler words.
- A question that only asks about past conversations gets none.

**Re-checks:**
- **Choosing claims:** the router takes them from the most relevant recalled episode, preferring one matched by a time window. It takes at most 18 claims across 6 entities. Stable claims are skipped, unless the user explicitly asks "is that still correct?" and nothing else is checkable.
- **Two searches per entity:**
  - a **state** search, deep with 5 results, for example "Neon Postgres pricing December 2026"
  - a **news** search with 4 results, restricted to pages published since the original answer, for example "Neon Postgres pricing change OR new plan OR launch"
- **The category word** ("Postgres", "CRM", "LTS") comes from the original question. Acronyms and capitalised words win. Entity names are often ambiguous: "Neon" is also a Gemini model, and "Render" is a verb.
- **Time limits:** search-ahead is capped at 4.5 s, or 7 s for a re-check. A re-check accepts cached state results up to 6 hours old.

### Search (`search/`)

**Providers:**
- **Tavily:** basic or advanced depth, chunks per source, a news topic, start dates and published dates.
- **Exa:** highlights, a published-after filter and a news category.
- **Brave:** web and news endpoints with a freshness filter.

All three map to one `SearchHit` shape. With no search key and the Anthropic provider, Anthropic's server-side `web_search` is the fallback, and its citations are mapped into the same `[n]` numbering.

**`SearchService` handles:**
- **Caching:** results are keyed by a hash of the normalised request, and each caller sets the maximum age it accepts:

  | Caller | Accepts results up to |
  | --- | --- |
  | Default | 30 minutes |
  | News | 15 minutes |
  | Re-check (state lane) | 6 hours |
  | Watch | 1 hour |
  | Pre-warm | 2 hours |

- **Merging:** identical searches already in flight share one request.
- **Scrubbing:** emails, phone numbers and card numbers are removed before a query leaves the machine.
- **Deduplication:** URLs are normalised, and duplicate pages are dropped.
- **An evidence log:** every search is recorded per episode with its lane (model, prefetch, verify, watch or prewarm), latency and whether it came from the cache.
- **Failure:** a failed search becomes a note to the model ("Search failed… flag the gap"), not an error.

### Agent loop and prompt (`agent/loop.ts`, `agent/prompts.ts`, `agent/sources.ts`)

**The prompt:**
- **System prompt:** static. The date goes in the turn, so with Anthropic the cached prompt hits on every turn.
- **Turn context:**
  - `<now>`, with the weekday, the time zone and its UTC offset
  - `<memory>`, `<prefetched_search>` and `<verification>`
  - a one-line reminder to cite every fact
  - `<user_message>`
- **History:** the last 8 exchanges in the thread are replayed as plain text, with no thinking blocks.

**The loop:**
- **Streaming:** it streams the response and runs every tool call from one response in parallel. Inside a turn, messages are only ever appended.
- **One tool:** `web_search` takes up to 5 queries per call. Each query can carry `since`, `recency`, `kind` (general or news) and `depth`. Input is validated with zod, and a bare string is accepted as a query.
- **Search budget:** after 5 rounds the tool result says the budget is spent and asks for an answer from the evidence so far. The tool itself is never removed mid-turn.
- **Retries:** a dropped connection or broken tool JSON is retried at most twice, and only before the first token, so the user never sees duplicate text. A 400 caused by an optional feature turns that feature off and retries once.
- **Stop reasons:** a refusal produces a notice, and `pause_turn` from server-side search resumes the turn.

**Citations:** `SourceRegistry` numbers every page once per turn, across search-ahead, verification, the model's own searches and native search. Ranges such as `[2–4]` are parsed when deciding which sources were cited. Cited sources are saved with a flag and listed first in the UI.

### Verification (`verify/engine.ts`, `verify/compare.ts`)

1. **Plan:** the claims picked by the router become ledger rows showing what was said and when. They're sent to the UI (`verify_plan`) before any search runs.
2. **Check:** after the evidence arrives, claims are grouped by entity and each group is checked in its own parallel call. Each call sees only the evidence that mentions its entity. For each claim, the checker returns a current value, a verbatim quote, the source number, an assessment and whether the original looks wrong.
3. **Code decides:**
   - If the quote isn't found in the cited page, the verdict is **unverified**. The check normalises text and matches fragments of 8 or more characters around elisions.
   - `compareValues` extracts amounts, including currency symbols and codes, multipliers such as k, m and bn, and the billing period. A mismatch in period or currency makes the comparison "unknown", not "changed": $228 a year against $19 a month is a units question.
   - If the headline amounts match, the verdict is **held**. The model's own assessment only settles comparisons code can't make.
   - Otherwise the verdict is **corrected** in either of two cases:
     - the evidence stored with the original answer never supported the original value
     - the model says the original was wrong, and the source was published more than a day before the original answer
   - In every other case the verdict is **changed**.
4. **Render:** the rows go to the model as `<verification>` and to the UI as `verify_result`. The prompt says a verdict can't be overridden without new evidence, and that a verdict needs evidence from the current turn.

### Background extraction (`memory/extract.ts`, `jobs.ts`)

After each answer, a serial `JobQueue` runs a structured-output call that returns:
- a summary and a thread title
- entities, with kind and aliases
- claims: entity, attribute, value, volatility, source numbers, evidence quote and source date
- collections, which are named sets such as a shortlist
- durable facts the user stated about themselves
- a watch request, if the user asked to be told about changes

**How results are stored:**
- **Shared vocabulary:** the extractor is shown the existing entity names and attribute keys, so "Supabase Pro plan price" stays one key across weeks.
- **Quotes:** an evidence quote is kept only if it's found in a cited source. Otherwise the cited snippets are stored as evidence.
- **Versioning:** a new claim for the same entity and attribute supersedes the active one through `superseded_by`. History is never overwritten.
- **Reliability:** each job is deduplicated by key and retried. On startup, any episode without extraction is queued again.

### Watches, sweeper and pre-warming (`watch/`)

The sweeper first runs 20 s after startup, then every 10 minutes. A watch is due once `WATCH_INTERVAL_MINUTES` has passed since its last check (180 by default).

**Checking a watch:**
1. Search, accepting cached results up to 1 hour old. With Anthropic and no search key, the native-search loop gathers the evidence instead.
2. Ask a structured judge whether the change is material.
3. Only then create an alert. It's sent over the ambient event stream and, if enabled, as a macOS notification.

**Pre-warming** runs every 3 hours, using search credits only, with no model calls:
- **What it warms:** the 30 most recent days of conversations. For up to 8 entities with live or volatile claims, it plans exactly the state searches a re-check of that conversation would run, with the same entities and the same category word.
- **Why that matters:** the cache keys match, so a later "has anything changed?" starts warm. A test enforces this.

### Model providers (`llm/`)

The agent depends on a narrow `Llm` interface: `stream()`, which yields Anthropic-shaped stream events; `structured()`, which returns zod-validated output; and an optional `degrade()`.

**`AnthropicLlm`** wraps the Anthropic SDK:
- adaptive thinking, with summaries streamed to the UI
- an effort level for each turn
- prompt caching
- server-side refusal fallback
- optional fast mode, dropped automatically on a 429
- structured output through `messages.parse` with a zod schema

**`OpenAiCompatLlm`** works with any chat-completions endpoint:
- **Requests:** it translates Anthropic-shaped requests: system blocks, tool calls, and tool results as `tool` messages.
- **Streamed replies:** it translates these back into `content_block_*` events.
- **Reasoning:** text sent as `reasoning_content` or inside `<think>` tags becomes thinking that is never replayed. A small state machine handles tags split across chunks.
- **Tool calls:** arguments that stream in pieces are accumulated.
- **Structured output:** it doesn't rely on vendor JSON modes. The schema goes in the prompt and the reply is validated with zod. A wrapped object is unwrapped, and on failure the model gets one repair turn with its validation errors.
- **Resilience:** hosted free tiers need it. Response headers have a 45 s deadline, a stream that stops sending for 45 s is cut off, and non-streaming bodies get 120 s. 429, 5xx and dropped connections get two retries with backoff, before anything has streamed.

**NVIDIA defaults:**
- Answers use `nemotron-3-ultra-550b-a55b`, and background work uses the smaller `nemotron-3.5-super-vl-120b-a12b`.
- Reasoning is off, through `LLM_EXTRA_BODY`. With it on, the first token took over two minutes.

### UI (`public/`)

**Layout:**
- **The rail:** the conversation timeline, grouped by day, plus watch alerts and "What I remember". That panel lists stored facts, collections and watches, each of which you can delete.

**One answer, in order:**
1. A recall note showing which past conversations were used and why.
2. On a re-check, the then → now ledger: "then" values appear instantly, and each verdict is stamped in as it's decided.
3. The answer text with inline citation links.
4. A one-line search summary: "Ran 8 searches, 3 from cache".
5. Sources, cited first.
6. A collapsible "How I answered" trace with intents, timings and token use.
7. Actions: Watch for changes, and Forget this.

**Other details:**
- **Verdict wording:** the ledger says "still true", "changed", "I was wrong" and "couldn't verify".
- **Look:** system fonts only, a dark mode, and reduced motion respected.
- **Keyboard:** Cmd+K starts a new chat.
- **Dev time travel:** an optional "Pretend it's" control runs a turn at another time, for testing date questions.

## Data model

One SQLite file (`data/since.db`, WAL mode, foreign keys on) holds everything.

| Table | Holds |
| --- | --- |
| `threads` | Conversations, with a title set by extraction |
| `episodes` | One question and answer each: `asked_at`, `answered_at`, tz, local date, status, summary, trace, `extracted_at`, origin |
| `episodes_fts` | FTS5 index over questions, answers and summaries, kept in sync by triggers |
| `sources`, `searches` | Every page read and query run, per episode; a `cited` flag; lane, latency and cache hits |
| `claims` | Entity, attribute, value, volatility, `observed_at`, `source_date`, source URLs, evidence quote, status, `superseded_by` |
| `entities`, `episode_entities` | Vocabulary with kinds and aliases; which episodes mention which entities |
| `collections` | Named sets such as "the CRM shortlist", with their members |
| `facts` | Durable facts about the user, keyed and deletable |
| `watches`, `nudges` | What to monitor, when it was last checked, and the alerts produced |
| `search_cache` | Normalised request hash → results, with time fetched |

Deleting an episode cascades to its claims, sources, searches and watches, and removes the thread if it's left empty.

## Streaming protocol and HTTP API

`POST /api/chat` streams typed server-sent events for one turn:

| Event | Carries |
| --- | --- |
| `turn` | The server's `askedAt` |
| `status` | Phase labels |
| `memory` | Matched windows and episode counts |
| `route` | Intents, effort and reasons |
| `verify_plan` | The "then" column, sent before any search |
| `search` | Each query's start and finish, cache hits and errors |
| `sources` | Pages as they're numbered |
| `verify_result` | The verdicts |
| `thinking` | Summarised reasoning |
| `delta` | Answer text |
| `notice` | Warnings, such as the length limit |
| `done` | The answer and a trace with timings and usage |
| `error` | A readable message |

`GET /api/events` is a separate stream for ambient events (alerts, memory updates, watch changes), with a ping every 25 s.

Other routes:

| Area | Routes |
| --- | --- |
| Threads | list, read and delete |
| Episodes | read and delete (Forget this); create a watch from an episode |
| Memory | `GET /api/timeline`, `GET /api/memory` (facts, collections, watches), delete a fact |
| Watches | list, check now and delete |
| Nudges | list and mark seen |
| Health | `GET /api/health` (model, provider, search and time zone) |

## Failure behaviour, privacy and security

**When things fail:**
- The question is saved first, so failed and aborted turns stay visible.
- Extraction never blocks an answer and resumes after a restart.
- A failed search reaches the model as a note.
- Retries happen only before the first token.
- If the API rejects an optional feature (refusal fallback, fast mode, thinking display or an extra request field), the client turns it off.
- A missing or rejected key produces a message that says which setting to fix.

**Privacy and security:**
- **Local by default:** everything is stored locally, and the server listens on `127.0.0.1`.
- **Scrubbing:** queries are scrubbed before they reach a search provider.
- **Deletion:** "Forget this" cascades, and facts about the user can be viewed and deleted.
- **Keys:** they live only in `.env`, which git ignores.
- **Untrusted content:** model output is rendered through DOMPurify, and page content is treated as data in the prompt.

## Testing and evaluation

**Tests (`npm test`):** 51 run with a fake model, fake search and a manual clock, so "last Tuesday" means the same thing on every run.

| Tests | Count | What they cover |
| --- | --- | --- |
| Time resolution | 18 | Everyday phrasings, year inference, DST |
| Value comparison | 13 | Amounts, quote grounding, query scrubbing, citation parsing |
| Router | 6 | Intents, search-ahead, claim selection |
| End to end | 10 | Search-ahead and citations; re-check ordering, query lanes and code-decided verdicts; the empty-date answer; history replay; persistence on failure; watches and alerts; forget cascading; guards against fake verdicts; pre-warmed searches matching re-check queries |
| OpenAI-compatible adapter | 4 | Stream translation, tool messages, structured repair, a full turn through the real loop |

The fake model turns scripted replies into the real streaming event sequence, so the actual loop is exercised.

**Eval (`npm run eval`):** runs against real APIs on a temporary database.
- **Setup:** it seeds three backdated conversations:
  - 3 November: the Node.js LTS release
  - this Monday: a five-CRM shortlist
  - last Tuesday: Postgres hosting prices
- **Questions:** it asks six:
  - the 3 November recall and re-check
  - the Postgres price change
  - the CRM shortlist update
  - a date with no conversation
  - a fresh lookup
  - smalltalk
- **Scoring:** rule-based checks look at the event stream: did recall find the episode, did verification run, did it cite, did it search for "thanks". A judge model scores each answer against a one-line rubric. It's given the sources the agent read and the record of earlier conversations, and told not to grade 2026 facts from its own outdated memory.
- **Output:** pass rates, p50/p95 time to first visible output, and total time.

**Measured** on 11 Dec 2026 over 2 runs, with NVIDIA Nemotron 3 Ultra (reasoning off), Nemotron Super for background work, and Tavily:
- 9 of 12 runs passed.
- First visible output took 0.9 s at p50.
- Re-checks finished in 10 to 30 s, and smalltalk in under 1 s.

Five findings from the live runs changed the code:
- **Verdicts without evidence:** asked "is your answer still correct?" about long-lived facts (Node.js end-of-life dates), the model gave a table of "held" verdicts without running a single search. The router had skipped those claims as stable. An explicit re-check now always checks, and the prompt forbids a verdict without evidence from the current turn.
- **Reasoning:** with it on, the first token took over two minutes, so it's off by default on NVIDIA.
- **Ambiguous names:** a bare "Neon pricing" search returns pages about a Gemini model also called Neon. Verification queries now carry the category from the original question.
- **Slow checking:** checking 11 claims in one call took 41 s, so it now runs one call per company, in parallel.
- **Pre-warming:** after the category change, warmed queries no longer matched re-check queries, so the warm cache went unused. They're now planned the same way, and a test holds them together.

## Why it's built this way

- **Memory as context, not a tool:** a memory tool costs a model round trip on exactly the questions this agent exists to answer, and leaves the model to decide whether to look. Compiled memory is always there, and an empty window says so explicitly, which makes "don't invent the past" easy to follow.
- **Time in code:** windows, ambiguity and time zones are where models make quiet mistakes. In code they're exact, testable, and visible in the answer ("Tue 8 Dec, 3 days ago").
- **Claims over transcripts:** a re-check needs to know what was said, about what, from which source and when. Versioned claims answer "what did you tell me then?" and "what's true now?" separately.
- **Code holds the pen on verdicts:** models tend to agree with the question. Without the original evidence, a model also can't tell its own past mistake from a real change. Code makes "changed" and "corrected" honest.
- **Rules for routing:** they make the decision in microseconds and are covered by tests. The model still chooses its own follow-up searches.
- **Show the past first:** the "then" column needs no network, so a re-check shows something useful in under a second and fills in as evidence arrives.

## Considered and rejected

- **Memory as a tool (agentic RAG):** an extra round trip, and recall becomes optional. The tool budget is spent on the web instead.
- **A vector database and embeddings:** the hard queries are about time and entities, which SQL answers exactly, and BM25 covers differences in wording. Embeddings would add a dependency and fuzziness where precision matters.
- **A model as router or planner:** a second model call before every answer, for a decision rules make in microseconds.
- **Letting the model judge "still correct?" by itself:** see above. It also produced verdicts without evidence in a live run.
- **Agent frameworks, Managed Agents, multi-agent:** the loop is about 230 lines, covering streaming, parallel tool calls, retrying before the first token and refusal fallback. A framework would hide exactly these parts, and a search agent doesn't need a hosted sandbox.
- **Server-side web search as the default:** it needs no extra key, so it's the fallback. Client-side search lets the app cache, merge, search ahead, scrub and log evidence.
- **Vendor JSON modes for structured output on other providers:** support varies by model and host. A prompted schema with zod validation and one repair turn works everywhere.

## With another week

- **Page diffs:** snapshot and diff the pricing pages themselves, so "changed" can point at the exact line that moved.
- **Plan renames:** embeddings over claims to catch renames ("Pro" → "Launch") and merge attribute keys that mean the same thing. This would also stop comparisons between different tiers, a mistake seen in one Postgres run (Render's $7 plan against its $19 plan).
- **Conflicting sources:** two runs reported different "latest" Python versions, depending on which pages came back. A code step that votes across sources and prefers primary domains would catch this.
- **Eval:** a larger set built from real use, with latency budgets per intent enforced in CI.
- **More users and reach:** support several users, with episodes keyed by user and encrypted at rest. A menu-bar app would deliver watch alerts without the tab open.
- **Calendar-aware time:** "before my offsite" resolved against the user's calendar.

# Design: Since

Since is a chat agent with web search that treats every answer as a dated claim. It remembers what you asked, when you asked it, and what was true at the time. When you ask "is that still right?", it re-checks those claims against today's web and tells you which ones held, which changed, and which were wrong to begin with.

## How it works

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

The stack is Node 22 and TypeScript, with Hono serving SSE and `node:sqlite` (FTS5, no native build) for storage. The model is Claude Opus 5.5 through the Anthropic SDK, or any OpenAI-compatible API (NVIDIA NIM by default) through an adapter. The adapter converts that API's stream into the same events, so the loop doesn't know which provider it's talking to. It also adds what hosted free tiers need: timeouts on hung connections and stalled streams, and retries on 429, 5xx and dropped connections before anything has streamed. Search uses Tavily, Exa or Brave, falling back to Anthropic's server-side search. The UI is vanilla JS.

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

**Data model.** One SQLite file holds everything:
- **Conversations:** an *episode* is one question and answer, stamped with `asked_at`, time zone and local date. Episodes belong to *threads*, and an FTS5 index covers their questions, answers and summaries.
- **Evidence:** *sources* and *searches* record every page read and every query run, per episode, with a flag for whether the answer cited it.
- **Claims:** each claim is (entity, attribute, value), with a volatility class, `observed_at` (when we said it) and `source_date` (how old the evidence was). It also keeps its evidence quote and `superseded_by`, so history is versioned, never overwritten.
- **Entities, collections and facts:** the vocabulary, named sets such as "the CRM shortlist", and what the user has told us about themselves.
- **Watches, nudges and the search cache:** the background work.

Deleting an episode cascades to its claims, sources and watches.

**One turn, as the UI sees it.** The server streams typed events: `turn`, `memory` (which windows matched, and how many episodes), `route`, `verify_plan` (the "then" column, before any search), `search` and `sources` as they land, `verify_result`, `thinking`, `delta` (answer text) and `done`, which carries a trace with timings. Ambient events such as nudges and memory updates come on a separate channel, so a watch can alert you between turns.

**Seams.** `createApp()` is the only composition root, and every dependency can be injected: the model, the search provider, the clock and the database path. The tests run the full pipeline with a fake model, fake search and a manual clock, so "last Tuesday" means the same thing on every run.

**Failure behaviour:**
- The question is saved before anything else, so a failed turn still appears in the timeline.
- Extraction runs after the answer and never blocks it. Episodes without extracted claims are queued again on startup.
- A search failure becomes a note to the model, not an error.
- Retries happen only before the first token, so a retry can't show the user duplicate text.

## Why it's built this way

**Memory is compiled, not fetched with a tool.** The common design gives the model a `search_memory` tool. That costs a round trip on exactly the questions this agent exists to answer ("what did I ask on 3 November?"). It also leaves the model to decide whether to look, and sometimes it doesn't. Here, code turns "3 November", "last Tuesday" or "since Monday" into exact local-time windows before the model runs. It then gathers the episodes in those windows, plus anything that mentions a known entity, and hands them to the model. If a window is empty, the memory block says so and gives the nearest activity. The prompt forbids inventing the past, and this makes the rule easy to follow.

**Time is handled in code.** Dates are where models drift. "Last Tuesday" said on a Thursday could mean this week or the week before, so the resolver returns a primary window and an alternative, and the answer says which one it used. Tested code (18 cases) handles year inference, weekday/date conflicts, ranges ("between X and Y"), open ranges ("since X") and DST.

**Claims, not transcripts.** After each answer, a background extractor turns it into entities and claims such as `Neon · price.launch = $19/mo`. Each claim keeps its source, a quote, and a volatility class (live, volatile, slow or stable) that sets how long it stays fresh. Claims are versioned: a new value supersedes the old one instead of overwriting it. That lets the agent answer "what did you tell me then?" and "what's true now?" separately. The extractor is shown the existing entity and attribute names, so "Supabase Pro" stays one entity across weeks.

**Code decides the verdict.** On a re-check, the model reads fresh sources and proposes current values with verbatim quotes. Code then checks three things: that each quote appears in the cited page; whether amount, currency and billing period match; and whether the *original* evidence supported the *original* answer. There are four verdicts: **held**, **changed** (the world moved), **corrected** (I was wrong then) and **unverified** (no grounded evidence either way). An honest agent owes the user the difference between "changed" and "corrected", and a model can't blur it when code makes the call.

**Fast where it counts.** The router is rules, not a model call. Searches a turn will obviously need start before the model does, alongside memory compilation, and reach it as `<prefetched_search>`; the model searches again only for gaps. On a re-check the UI shows the "then" column straight away and fills in verdicts as evidence arrives. The system prompt never changes (the date goes in the turn), so with Anthropic, prompt caching hits on every turn. Several things mean most re-checks start warm:
- a search cache where each caller sets the maximum age it accepts
- identical in-flight queries merged into one request
- a sweeper that pre-warms the queries for watched topics

**Getting it right over cleverness.** The model has one tool. Citations are numbered once per turn across search-ahead, the model's own searches and Anthropic's native search, and the UI lists cited sources first. A quote that can't be found in its source is not stored as evidence. Emails, phone numbers and card numbers are removed from queries before they leave the machine. All data stays in local SQLite, and "Forget this" also deletes the claims, sources and watches that came from that answer.

**Measured (11 Dec 2026, NVIDIA Nemotron 3 Ultra with reasoning off, Nemotron Super for background work, Tavily, 2 runs):**
- 9 of 12 scenarios passed: rule-based checks plus a model-graded rubric.
- The first visible output arrives in 0.9 s at p50. On a re-check, that output is the "then" column of the ledger.
- Re-checks finish in 10 to 30 s, and smalltalk in under 1 s.

Four findings from the live runs changed the code:
- Asked "is your answer still correct?" about long-lived facts (Node.js end-of-life dates), the model gave a table of "held" verdicts without running a single search. The router had skipped those claims as stable. An explicit re-check now always checks, and the prompt forbids a verdict without evidence from the current turn.
- With reasoning on, the first token took over two minutes.
- A bare "Neon pricing" search returns pages about a Gemini model also called Neon, so verification queries now carry the category from the original question.
- Checking all claims in one call took 41 s, so it now runs in parallel, one call per company.

## Considered and rejected

- **Memory as a tool (agentic RAG):** an extra round trip, and recall becomes optional. The model's tool budget is spent on the web instead.
- **A vector database and embeddings:** the hard queries are about time and entities, which SQL answers exactly, and BM25 covers differences in wording. Embeddings would add a dependency and fuzziness where precision matters.
- **A model as router or planner:** a second model call before every answer, for a decision rules make in microseconds. Rules are testable, and the model still chooses its own follow-up searches.
- **Letting the model judge "still correct?" by itself:** models tend to agree with the question. Without the original evidence, a model also can't tell its own past mistake from a real change.
- **Agent frameworks, Managed Agents, multi-agent:** the loop is about 230 lines that I can reason about. It covers streaming, parallel tool calls, retrying before the first token, and refusal fallback. A framework would hide exactly the parts being judged, and a search agent doesn't need a hosted sandbox.
- **Server-side web search as the default:** it needs no extra key, so it's the fallback. Client-side search lets the app cache, merge, search ahead, scrub and log evidence.

## With another week

- **Page diffs:** snapshot and diff the pricing pages themselves, so "changed" can point at the exact line that moved.
- **Plan renames:** embeddings over claims to catch renames ("Pro" → "Launch") and merge attribute keys that mean the same thing.
- **Eval:** a larger set built from real use, with latency budgets per intent enforced in CI. `npm run eval` already reports p50/p95 time to first visible output, plus a model-graded rubric.
- **More users and reach:** support several users, with episodes keyed by user and encrypted at rest. A menu-bar app would deliver watch alerts without the tab open.
- **Conflicting sources:** two runs reported different "latest" Python versions, depending on which pages came back. A code step that votes across sources and prefers primary domains would catch this.
- **Calendar-aware time:** "before my offsite" resolved against the user's calendar.

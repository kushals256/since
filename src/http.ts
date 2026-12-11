import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { App } from "./app";
import type { AgentEvent } from "./agent/events";
import { fixedClock } from "./clock";
import type { AmbientEvent } from "./watch/sweeper";

/** HTTP surface over an App. Kept separate from startup so tests/demos can inject fakes. */
export function buildHttp(app: App): Hono {
  const { store, config, sweeper } = app;
  const http = new Hono();

  const json = <T>(v: T) => JSON.parse(JSON.stringify(v)) as T;
  const parseJson = <T>(s: string | null | undefined, fallback: T): T => {
    try {
      return s ? (JSON.parse(s) as T) : fallback;
    } catch {
      return fallback;
    }
  };

  // ------------------------------------------------------------------- chat

  http.post("/api/chat", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { message?: string; threadId?: string; tz?: string; now?: string };
    const message = (body.message ?? "").trim();
    if (!message) return c.json({ error: "message is required" }, 400);
    if (message.length > 8000) return c.json({ error: "message too long" }, 400);

    // Dev-only time travel: run this turn as if it were another instant.
    let agent = app.agent;
    if (config.devTimeTravel && body.now) {
      const t = Date.parse(body.now);
      if (!Number.isNaN(t)) agent = app.agentAt(fixedClock(t));
    }

    return streamSSE(c, async (stream) => {
      const ctrl = new AbortController();
      stream.onAbort(() => ctrl.abort());
      let chain = Promise.resolve();
      const emit = (e: AgentEvent) => {
        chain = chain.then(() => stream.writeSSE({ event: e.type, data: JSON.stringify(e) })).catch(() => {});
      };
      try {
        await agent.runTurn({ threadId: body.threadId, message, tz: body.tz }, emit, ctrl.signal);
      } catch {
        /* already emitted as an error event */
      }
      await chain;
    });
  });

  // ---------------------------------------------------------------- threads

  http.get("/api/threads", (c) => c.json(json(store.listThreads(100))));

  http.get("/api/threads/:id", (c) => {
    const thread = store.getThread(c.req.param("id"));
    if (!thread) return c.json({ error: "not found" }, 404);
    const episodes = store.threadEpisodes(thread.id, 200).map((e) => ({
      ...e,
      trace: parseJson(e.trace_json, null),
      trace_json: undefined,
      sources: store.sourcesFor(e.id),
    }));
    return c.json(json({ thread, episodes }));
  });

  http.delete("/api/threads/:id", (c) => {
    store.deleteThread(c.req.param("id"));
    return c.json({ ok: true });
  });

  // --------------------------------------------------------------- memory

  http.get("/api/timeline", (c) => {
    const rows = store.timeline(400).map((e) => ({
      id: e.id,
      threadId: e.thread_id,
      askedAt: e.asked_at,
      tz: e.tz,
      localDate: e.local_date,
      question: e.question,
      summary: e.summary,
      status: e.status,
      origin: e.origin,
    }));
    return c.json(rows);
  });

  http.get("/api/episodes/:id", (c) => {
    const ep = store.getEpisode(c.req.param("id"));
    if (!ep) return c.json({ error: "not found" }, 404);
    const claims = store.claimsForEpisode(ep.id).map((cl) => ({ ...cl, history: store.claimHistory(cl.entity, cl.attribute) }));
    return c.json(json({ episode: { ...ep, trace: parseJson(ep.trace_json, null) }, claims, sources: store.sourcesFor(ep.id), searches: store.searchesFor(ep.id) }));
  });

  /** "Forget this": the episode, its claims, sources and links. */
  http.delete("/api/episodes/:id", (c) => {
    store.deleteEpisode(c.req.param("id"));
    return c.json({ ok: true });
  });

  http.get("/api/memory", (c) =>
    c.json(json({ stats: store.stats(), facts: store.listFacts(), collections: store.recentCollections(20), coverage: store.coverage() })),
  );

  http.delete("/api/facts/:key", (c) => {
    store.deleteFact(decodeURIComponent(c.req.param("key")));
    return c.json({ ok: true });
  });

  // -------------------------------------------------------- watches, nudges

  http.get("/api/watches", (c) => c.json(json(store.listWatches())));

  http.post("/api/episodes/:id/watch", (c) => {
    const ep = store.getEpisode(c.req.param("id"));
    if (!ep) return c.json({ error: "not found" }, 404);
    const entities = ep.entities ? ep.entities.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const watch = store.createWatch({
      episodeId: ep.id,
      description: ep.summary || ep.question,
      entities,
      query: entities.length ? `${entities.slice(0, 4).join(" ")} pricing OR launch OR announcement` : ep.question,
      now: app.clock.now(),
    });
    sweeper.emit({ type: "watch", watch, state: "created" });
    return c.json(json(watch));
  });

  http.post("/api/watches/:id/check", async (c) => {
    try {
      const nudge = await sweeper.checkWatch(Number(c.req.param("id")));
      return c.json(json({ ok: true, nudge }));
    } catch (e) {
      return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 500);
    }
  });

  http.delete("/api/watches/:id", (c) => {
    store.deleteWatch(Number(c.req.param("id")));
    return c.json({ ok: true });
  });

  http.get("/api/nudges", (c) => c.json(json(store.listNudges())));

  http.post("/api/nudges/:id/seen", (c) => {
    store.markNudgeSeen(Number(c.req.param("id")), app.clock.now());
    return c.json({ ok: true });
  });

  /** Ambient channel: nudges, memory updates, watch activity. */
  http.get("/api/events", (c) =>
    streamSSE(c, async (stream) => {
      const onEvent = (e: AmbientEvent) => void stream.writeSSE({ event: e.type, data: JSON.stringify(e) }).catch(() => {});
      sweeper.bus.on("ambient", onEvent);
      const ping = setInterval(() => void stream.writeSSE({ event: "ping", data: "{}" }).catch(() => {}), 25_000);
      await new Promise<void>((resolve) => stream.onAbort(() => resolve()));
      clearInterval(ping);
      sweeper.bus.off("ambient", onEvent);
    }),
  );

  http.get("/api/health", (c) =>
    c.json({
      ok: true,
      model: config.model,
      backgroundModel: config.backgroundModel,
      search: app.search?.name ?? "anthropic (server-side)",
      fastMode: config.fastMode,
      tz: config.defaultTz,
      devTimeTravel: config.devTimeTravel,
      now: app.clock.now(),
      llmProvider: config.llmProvider,
      hasKey: config.llmProvider === "openai" || !!config.anthropicApiKey || !!process.env.ANTHROPIC_AUTH_TOKEN,
    }),
  );

  http.use("/vendor/marked.js", serveStatic({ path: "./node_modules/marked/lib/marked.esm.js" }));
  http.use("/vendor/purify.js", serveStatic({ path: "./node_modules/dompurify/dist/purify.es.mjs" }));
  http.use("/*", serveStatic({ root: "./public" }));

  return http;
}

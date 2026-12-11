import { serve } from "@hono/node-server";
import { createApp } from "./app";
import { buildHttp } from "./http";

let app: ReturnType<typeof createApp>;
try {
  app = createApp();
} catch (err) {
  console.error(`\n  Since could not start: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
const { config, store, sweeper } = app;
const http = buildHttp(app);

sweeper.start();
serve({ fetch: http.fetch, port: config.port, hostname: config.host }, (info) => {
  const hasKey = config.llmProvider === "openai" || !!config.anthropicApiKey || !!process.env.ANTHROPIC_AUTH_TOKEN;
  const keyNote = hasKey ? "" : "\n  ⚠  No model key: set ANTHROPIC_API_KEY, or LLM_API_KEY for an OpenAI-compatible provider (see .env.example).";
  console.log(
    `\n  Since is running at http://${info.address === "127.0.0.1" ? "localhost" : info.address}:${info.port}\n` +
      `  model ${config.model} (${config.llmProvider === "openai" ? config.openai.baseUrl : "anthropic"}), search ${app.search?.name ?? "anthropic (server-side)"}, time zone ${config.defaultTz}` +
      `${config.fastMode ? ", fast mode" : ""}\n  memory ${config.dbPath} (${store.stats().episodes} episodes)${keyNote}\n`,
  );
});

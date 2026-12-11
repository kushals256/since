import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isValidTimeZone, systemTimeZone } from "./time/tz";

// Load .env without a dependency (Node >= 20.12 ships process.loadEnvFile).
if (existsSync(".env")) {
  try {
    process.loadEnvFile(".env");
  } catch {
    /* malformed .env: fall through to real env */
  }
}

const bool = z
  .string()
  .optional()
  .transform((v) => v !== undefined && /^(1|true|yes|on)$/i.test(v.trim()));

const Env = z.object({
  LLM_PROVIDER: z.enum(["auto", "anthropic", "openai"]).default("auto"),
  ANTHROPIC_API_KEY: z.string().optional(),
  LLM_BASE_URL: z.string().default("https://integrate.api.nvidia.com/v1"),
  LLM_API_KEY: z.string().optional(),
  NVIDIA_API_KEY: z.string().optional(),
  LLM_MAX_TOKENS: z.coerce.number().int().positive().default(8192),
  LLM_EXTRA_BODY: z.string().optional(),
  MODEL: z.string().optional(),
  BACKGROUND_MODEL: z.string().optional(),
  FAST_MODE: bool,
  SEARCH_PROVIDER: z.enum(["auto", "tavily", "exa", "brave", "anthropic"]).default("auto"),
  TAVILY_API_KEY: z.string().optional(),
  EXA_API_KEY: z.string().optional(),
  BRAVE_API_KEY: z.string().optional(),
  PORT: z.coerce.number().int().default(3000),
  HOST: z.string().default("127.0.0.1"),
  DATA_DIR: z.string().default("./data"),
  USER_TZ: z.string().optional(),
  SINCE_NOW: z.string().optional(),
  DEV_TIME_TRAVEL: bool,
  WATCH_INTERVAL_MINUTES: z.coerce.number().default(180),
  PREWARM: z.string().optional(),
  NOTIFY_MACOS: bool,
});

export type SearchProviderName = "tavily" | "exa" | "brave" | "anthropic";

export type LlmProviderName = "anthropic" | "openai";

/** Defaults when MODEL is not set. */
export const DEFAULT_MODELS: Record<LlmProviderName, string> = {
  anthropic: "claude-opus-5-5",
  openai: "nvidia/nemotron-3-ultra-550b-a55b",
};

/**
 * Background work (claim extraction, verification, watch judgments) is JSON
 * against a schema: a smaller, faster model does it well. On NVIDIA the
 * 12B-active Nemotron Super starts in ~0.6 s versus ~1.5 s for Ultra.
 */
export const DEFAULT_BACKGROUND_MODELS: Record<LlmProviderName, string> = {
  anthropic: "claude-opus-5-5",
  openai: "nvidia/nemotron-3.5-super-vl-120b-a12b",
};

export interface Config {
  llmProvider: LlmProviderName;
  anthropicApiKey?: string;
  /** OpenAI-compatible endpoint (NVIDIA NIM by default). */
  openai: { baseUrl: string; apiKey?: string; maxTokens: number; extraBody: Record<string, unknown> };
  model: string;
  backgroundModel: string;
  fastMode: boolean;
  searchProvider: SearchProviderName;
  searchKeys: { tavily?: string; exa?: string; brave?: string };
  port: number;
  host: string;
  dbPath: string;
  defaultTz: string;
  fixedNow?: number;
  devTimeTravel: boolean;
  watchIntervalMinutes: number;
  prewarm: boolean;
  notifyMacos: boolean;
}

/**
 * Extra request fields for the OpenAI-compatible provider. On NVIDIA,
 * reasoning is off by default: with it on, Nemotron Ultra took over two
 * minutes to start answering; with it off, about 1.5 s. Set
 * LLM_EXTRA_BODY={} to turn reasoning back on.
 */
function parseExtraBody(raw: string | undefined, baseUrl: string): Record<string, unknown> {
  if (raw !== undefined && raw.trim() !== "") {
    try {
      const v = JSON.parse(raw) as unknown;
      if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      /* fall through */
    }
    throw new Error(`LLM_EXTRA_BODY must be a JSON object, got: ${raw}`);
  }
  return /nvidia\.com/.test(baseUrl) ? { chat_template_kwargs: { enable_thinking: false } } : {};
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const e = Env.parse(env);
  const anthropicApiKey = e.ANTHROPIC_API_KEY || undefined;
  const openaiKey = e.LLM_API_KEY || e.NVIDIA_API_KEY || undefined;
  const llmProvider: LlmProviderName =
    e.LLM_PROVIDER !== "auto" ? e.LLM_PROVIDER : anthropicApiKey || process.env.ANTHROPIC_AUTH_TOKEN || !openaiKey ? "anthropic" : "openai";
  if (llmProvider === "openai" && !openaiKey) throw new Error("LLM_PROVIDER=openai but neither LLM_API_KEY nor NVIDIA_API_KEY is set");
  const model = e.MODEL || DEFAULT_MODELS[llmProvider];

  const keys = { tavily: e.TAVILY_API_KEY || undefined, exa: e.EXA_API_KEY || undefined, brave: e.BRAVE_API_KEY || undefined };

  let provider: SearchProviderName;
  if (e.SEARCH_PROVIDER !== "auto") {
    provider = e.SEARCH_PROVIDER;
    if (provider !== "anthropic" && !keys[provider]) {
      throw new Error(`SEARCH_PROVIDER=${provider} but ${provider.toUpperCase()}_API_KEY is not set`);
    }
    if (provider === "anthropic" && llmProvider !== "anthropic") {
      throw new Error("SEARCH_PROVIDER=anthropic needs the Anthropic model provider; set TAVILY_API_KEY, EXA_API_KEY or BRAVE_API_KEY");
    }
  } else {
    // Prefer a client-side provider: we own caching, prefetch, evidence logging
    // and true token streaming. Fall back to Anthropic's server-side search so
    // the app works with nothing but ANTHROPIC_API_KEY.
    provider = keys.tavily ? "tavily" : keys.exa ? "exa" : keys.brave ? "brave" : "anthropic";
    if (provider === "anthropic" && llmProvider !== "anthropic") {
      throw new Error("An OpenAI-compatible model has no built-in web search: set TAVILY_API_KEY (or EXA_API_KEY / BRAVE_API_KEY) in .env");
    }
  }

  const tz = e.USER_TZ && isValidTimeZone(e.USER_TZ) ? e.USER_TZ : systemTimeZone();
  let fixedNow: number | undefined;
  if (e.SINCE_NOW) {
    const t = Date.parse(e.SINCE_NOW);
    if (Number.isNaN(t)) throw new Error(`SINCE_NOW is not a valid date: ${e.SINCE_NOW}`);
    fixedNow = t;
  }

  return {
    llmProvider,
    anthropicApiKey,
    openai: { baseUrl: e.LLM_BASE_URL, apiKey: openaiKey, maxTokens: e.LLM_MAX_TOKENS, extraBody: parseExtraBody(e.LLM_EXTRA_BODY, e.LLM_BASE_URL) },
    model,
    backgroundModel: e.BACKGROUND_MODEL || (e.MODEL ? e.MODEL : DEFAULT_BACKGROUND_MODELS[llmProvider]),
    fastMode: e.FAST_MODE,
    searchProvider: provider,
    searchKeys: keys,
    port: e.PORT,
    host: e.HOST,
    dbPath: path.resolve(e.DATA_DIR, "since.db"),
    defaultTz: tz,
    fixedNow,
    devTimeTravel: e.DEV_TIME_TRAVEL,
    watchIntervalMinutes: e.WATCH_INTERVAL_MINUTES,
    // Pre-warming spends search credits only (no LLM calls); on by default
    // when a client-side provider is configured.
    prewarm: e.PREWARM === undefined ? provider !== "anthropic" : /^(1|true|yes|on)$/i.test(e.PREWARM),
    notifyMacos: e.NOTIFY_MACOS,
  };
}

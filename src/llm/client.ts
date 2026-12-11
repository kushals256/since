import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type {
  BetaMessage,
  BetaMessageStreamParams,
  BetaRawMessageStreamEvent,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { z } from "zod";
import { LlmHttpError } from "./openai";

export type Effort = "low" | "medium" | "high";

/** The narrow surface the agent depends on: easy to fake in tests. */
export interface LlmStream extends AsyncIterable<BetaRawMessageStreamEvent> {
  finalMessage(): Promise<BetaMessage>;
}

export interface StructuredRequest<S extends z.ZodType> {
  model: string;
  system: string;
  user: string;
  schema: S;
  effort?: Effort;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface Llm {
  stream(params: BetaMessageStreamParams, signal?: AbortSignal): LlmStream;
  structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<z.infer<S>>;
  /**
   * Called when the API rejects a request (400). If the error names an
   * optional feature this client added (fallbacks, fast mode, thinking
   * display), turn it off and return true so the caller can retry once.
   */
  degrade?(err: unknown): boolean;
}

// Server-side refusal fallback: if a safety classifier declines, the API
// re-runs the request on a fallback model inside the same call.
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

export class AnthropicLlm implements Llm {
  private client: Anthropic;
  private fastModeAvailable: boolean;
  private useFallbacks = true;
  private useThinkingDisplay = true;

  constructor(opts: { apiKey?: string; fastMode?: boolean }) {
    this.client = new Anthropic(opts.apiKey ? { apiKey: opts.apiKey } : {});
    this.fastModeAvailable = !!opts.fastMode;
  }

  stream(params: BetaMessageStreamParams, signal?: AbortSignal): LlmStream {
    const body: BetaMessageStreamParams = { ...params };
    if (this.useFallbacks) {
      body.betas = Array.from(new Set([...(params.betas ?? []), FALLBACK_BETA]));
      body.fallbacks = params.fallbacks ?? "default";
    }
    if (!this.useThinkingDisplay && body.thinking?.type === "adaptive") body.thinking = { type: "adaptive" };
    if (this.fastModeAvailable) body.speed = "fast";
    const s = this.client.beta.messages.stream(body, { signal });
    // Fast mode has its own rate limit; on 429, the next request drops it.
    if (this.fastModeAvailable) {
      s.on("error", (err) => {
        if (err instanceof Anthropic.RateLimitError) this.fastModeAvailable = false;
      });
    }
    return s;
  }

  degrade(err: unknown): boolean {
    if (!(err instanceof Anthropic.BadRequestError)) return false;
    const msg = err.message.toLowerCase();
    if (this.useFallbacks && msg.includes("fallback")) return !(this.useFallbacks = false);
    if (this.fastModeAvailable && (msg.includes("speed") || msg.includes("fast"))) return !(this.fastModeAvailable = false);
    if (this.useThinkingDisplay && msg.includes("display")) return !(this.useThinkingDisplay = false);
    return false;
  }

  async structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<z.infer<S>> {
    const call = () =>
      this.client.beta.messages.parse(
        {
          model: req.model,
          max_tokens: req.maxTokens ?? 8000,
          system: req.system,
          messages: [{ role: "user", content: req.user }],
          output_config: { effort: req.effort ?? "low", format: betaZodOutputFormat(req.schema) },
          ...(this.useFallbacks ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {}),
        },
        { signal: req.signal },
      );
    let res;
    try {
      res = await call();
    } catch (e) {
      if (!this.degrade(e)) throw e;
      res = await call();
    }
    if (res.stop_reason === "refusal") throw new Error("structured call refused");
    if (res.parsed_output == null) throw new Error(`structured output did not parse (stop_reason=${res.stop_reason})`);
    return res.parsed_output as z.infer<S>;
  }
}

/** Human-readable explanation for API failures surfaced in the UI. */
export function describeLlmError(err: unknown): string {
  if (err instanceof Error && /resolve authentication method/i.test(err.message)) {
    return "No Anthropic credentials found. Copy .env.example to .env, set ANTHROPIC_API_KEY, and restart.";
  }
  if (err instanceof Anthropic.AuthenticationError) return "Anthropic rejected the API key. Set ANTHROPIC_API_KEY in .env and restart.";
  if (err instanceof Anthropic.PermissionDeniedError) return `The API key lacks access to this model or feature: ${err.message}`;
  if (err instanceof Anthropic.NotFoundError) return `Model not found: ${err.message}. Check MODEL in .env.`;
  if (err instanceof Anthropic.RateLimitError) return "Rate limited by the Anthropic API. Wait a moment and retry.";
  if (err instanceof Anthropic.BadRequestError) return `The API rejected the request: ${err.message}`;
  if (err instanceof Anthropic.APIConnectionError) return "Could not reach the Anthropic API. Check your network connection.";
  if (err instanceof Anthropic.APIError) return `Anthropic API error ${err.status ?? ""}: ${err.message}`;
  if (err instanceof LlmHttpError) {
    if (err.status === 401 || err.status === 403) return `The model provider rejected the API key (${err.message}). Check LLM_API_KEY in .env.`;
    if (err.status === 404) return `Model or endpoint not found (${err.message}). Check MODEL and LLM_BASE_URL in .env.`;
    if (err.status === 429) return "Rate limited by the model provider. Wait a moment and retry.";
    return `Model provider error: ${err.message}`;
  }
  if (err instanceof Error && err.name === "AbortError") return "Stopped.";
  return err instanceof Error ? err.message : String(err);
}

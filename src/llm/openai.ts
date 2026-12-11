/**
 * Adapter for any OpenAI-compatible chat completions API (NVIDIA NIM,
 * OpenRouter, Groq, Together, Ollama, vLLM...).
 *
 * The agent is written against Anthropic's streaming event shapes, so this
 * class translates in both directions: Anthropic-style request → chat
 * completions request, and chat completion chunks → the same
 * content_block_* events the Anthropic SDK yields. The loop, verification
 * and extraction code don't know which provider is behind them.
 *
 * Features with no equivalent (prompt caching, adaptive thinking, effort,
 * server-side tools, refusal fallback) are dropped. Reasoning text, whether
 * sent as `reasoning_content` or inline in <think> tags, is surfaced as
 * thinking and never replayed back to the model.
 */
import type {
  BetaContentBlock,
  BetaMessage,
  BetaMessageParam,
  BetaMessageStreamParams,
  BetaRawMessageStreamEvent,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { z } from "zod";
import type { Llm, LlmStream, StructuredRequest } from "./client";

export class LlmHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "LlmHttpError";
  }
}

type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ChatToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface ChatChunk {
  choices?: {
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
    };
    finish_reason?: string | null;
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
}

export interface OpenAiCompatOptions {
  baseUrl: string;
  apiKey: string;
  maxTokens?: number;
  /** Merged into every request body, e.g. {"chat_template_kwargs":{"enable_thinking":false}}. */
  extraBody?: Record<string, unknown>;
  fetch?: typeof fetch;
}

export class OpenAiCompatLlm implements Llm {
  private fetchFn: typeof fetch;
  private baseUrl: string;
  private maxTokens: number;
  private useStreamOptions = true;
  private extraBody: Record<string, unknown>;

  constructor(private opts: OpenAiCompatOptions) {
    this.fetchFn = opts.fetch ?? fetch;
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.maxTokens = opts.maxTokens ?? 8192;
    this.extraBody = { ...(opts.extraBody ?? {}) };
  }

  stream(params: BetaMessageStreamParams, signal?: AbortSignal): LlmStream {
    const body = {
      model: params.model,
      messages: toChatMessages(params),
      tools: toChatTools(params.tools),
      max_tokens: Math.min(params.max_tokens, this.maxTokens),
      temperature: 0.3,
      stream: true,
      ...(this.useStreamOptions ? { stream_options: { include_usage: true } } : {}),
    };
    if (!body.tools?.length) delete (body as { tools?: unknown }).tools;
    return new ChatStream(() => this.post(body, signal), params.model);
  }

  degrade(err: unknown): boolean {
    if (!(err instanceof LlmHttpError) || err.status !== 400) return false;
    if (this.useStreamOptions && /stream_options|include_usage/i.test(err.message)) return !(this.useStreamOptions = false);
    // An extra field the endpoint doesn't accept: drop it.
    const bad = Object.keys(this.extraBody).find((k) => err.message.includes(k));
    if (bad) return delete this.extraBody[bad];
    return false;
  }

  /**
   * Structured output without relying on provider-specific JSON modes: the
   * schema goes in the prompt, the reply is parsed and validated with zod,
   * and one repair attempt shows the model its validation errors.
   */
  async structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<z.infer<S>> {
    const schema = JSON.stringify(z.toJSONSchema(req.schema));
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: `${req.system}\n\nReply with a single JSON object that matches this JSON Schema, and nothing else (no prose, no code fences):\n${schema}`,
      },
      { role: "user", content: req.user },
    ];
    let lastError = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await this.post(
        { model: req.model, messages, max_tokens: Math.min(req.maxTokens ?? 8000, this.maxTokens), temperature: 0, stream: false },
        req.signal,
      );
      const g = res as GuardedResponse;
      let json: { choices?: { message?: { content?: string | null } }[] };
      try {
        json = (await res.json()) as typeof json;
      } catch (e) {
        throw (g.abortReason?.() as Error | undefined) ?? e;
      } finally {
        g.done?.();
      }
      const raw = json.choices?.[0]?.message?.content ?? "";
      const candidate = extractJson(raw);
      let value: unknown;
      try {
        value = JSON.parse(candidate);
      } catch {
        lastError = "the reply was not valid JSON";
      }
      if (value !== undefined) {
        let parsed = req.schema.safeParse(value);
        // Smaller models sometimes wrap the object: {"result": {...}} or {"properties": {...}}.
        const inner = value && typeof value === "object" && !Array.isArray(value) ? Object.values(value as object) : [];
        if (!parsed.success && inner.length === 1 && inner[0] && typeof inner[0] === "object") {
          const retry = req.schema.safeParse(inner[0]);
          if (retry.success) parsed = retry;
        }
        if (parsed.success) return parsed.data as z.infer<S>;
        lastError = parsed.error.issues.slice(0, 8).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
      }
      messages.push({ role: "assistant", content: raw }, { role: "user", content: `That did not validate (${lastError}). Reply again with only the corrected JSON object.` });
    }
    throw new Error(`structured output did not validate: ${lastError}`);
  }

  /**
   * POST with the guards hosted free tiers need: a deadline for the response
   * headers, retries with backoff on 429/5xx (nothing has streamed yet, so a
   * retry is invisible), and for streams a stall timer the caller resets on
   * every chunk.
   */
  private async post(body: unknown, signal?: AbortSignal): Promise<Response> {
    const stream = !!(body as { stream?: boolean }).stream;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.postOnce(body, stream, signal);
      } catch (e) {
        // HTTP 429/5xx, or a dropped connection ("fetch failed"): nothing has
        // streamed yet, so retrying is invisible to the user.
        const network = e instanceof TypeError && /fetch failed|network|socket|ECONNRESET/i.test(`${e.message} ${String((e as { cause?: unknown }).cause ?? "")}`);
        const retryable = network || (e instanceof LlmHttpError && (e.status === 429 || e.status >= 500));
        if (!retryable || attempt >= 2 || signal?.aborted) throw e;
        await sleep(1500 * 2 ** attempt, signal);
      }
    }
  }

  private async postOnce(body: unknown, stream: boolean, signal?: AbortSignal): Promise<Response> {
    const ctl = new AbortController();
    const onAbort = () => ctl.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    let timer = setTimeout(() => ctl.abort(new LlmHttpError(504, `no response from the model provider within ${HEADERS_TIMEOUT_MS / 1000}s`)), HEADERS_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.opts.apiKey}`, accept: stream ? "text/event-stream" : "application/json" },
        body: JSON.stringify({ ...this.extraBody, ...(body as object) }),
        signal: ctl.signal,
      });
    } catch (e) {
      cleanup();
      throw ctl.signal.reason instanceof LlmHttpError ? ctl.signal.reason : e;
    }
    clearTimeout(timer);
    if (res.ok) {
      const stallMs = stream ? STALL_TIMEOUT_MS : BODY_TIMEOUT_MS;
      const kick = () => {
        clearTimeout(timer);
        timer = setTimeout(() => ctl.abort(new LlmHttpError(504, `the model provider stopped sending for ${stallMs / 1000}s`)), stallMs);
      };
      kick();
      return Object.assign(res, { kick, done: cleanup, abortReason: () => ctl.signal.reason });
    }
    cleanup();
    {
      const text = await res.text().catch(() => "");
      let msg = text.slice(0, 500);
      try {
        const j = JSON.parse(text) as { error?: { message?: string } | string; detail?: string; message?: string };
        msg = (typeof j.error === "string" ? j.error : j.error?.message) ?? j.detail ?? j.message ?? msg;
      } catch {
        /* not JSON */
      }
      throw new LlmHttpError(res.status, `${res.status} ${msg || res.statusText}`);
    }
  }
}

const HEADERS_TIMEOUT_MS = 45_000;
const STALL_TIMEOUT_MS = 45_000;
const BODY_TIMEOUT_MS = 120_000;

type GuardedResponse = Response & { kick?: () => void; done?: () => void; abortReason?: () => unknown };

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });
}

// ---------------------------------------------------------------------------
// Request translation

function blockText(content: string | { type: string; text?: string }[]): string {
  if (typeof content === "string") return content;
  return content.map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("");
}

export function toChatMessages(params: BetaMessageStreamParams): ChatMessage[] {
  const out: ChatMessage[] = [];
  const system = typeof params.system === "string" ? params.system : (params.system ?? []).map((b) => b.text).join("\n\n");
  if (system) out.push({ role: "system", content: system });

  for (const m of params.messages as BetaMessageParam[]) {
    if (typeof m.content === "string") {
      out.push({ role: m.role, content: m.content } as ChatMessage);
      continue;
    }
    if (m.role === "assistant") {
      let text = "";
      const calls: ChatToolCall[] = [];
      for (const b of m.content ?? []) {
        if (b.type === "text") text += b.text;
        else if (b.type === "tool_use") calls.push({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } });
        // thinking blocks are not replayed
      }
      out.push(calls.length ? { role: "assistant", content: text || null, tool_calls: calls } : { role: "assistant", content: text });
      continue;
    }
    // User turn: tool results become `tool` messages (they must directly
    // follow the assistant's tool calls); any text goes after them.
    let text = "";
    for (const b of m.content ?? []) {
      if (b.type === "tool_result") {
        const content = b.content === undefined ? "" : blockText(b.content as string | { type: string; text?: string }[]);
        out.push({ role: "tool", tool_call_id: b.tool_use_id, content: b.is_error ? `Error: ${content}` : content });
      } else if (b.type === "text") {
        text += (text ? "\n\n" : "") + b.text;
      }
    }
    if (text) out.push({ role: "user", content: text });
  }
  return out;
}

function toChatTools(tools: BetaMessageStreamParams["tools"]) {
  return (tools ?? []).flatMap((t) => {
    const c = t as { name?: string; description?: string; input_schema?: unknown };
    if (!c.input_schema || !c.name) return []; // server tools have no equivalent
    return [{ type: "function" as const, function: { name: c.name, description: c.description ?? "", parameters: c.input_schema } }];
  });
}

/** Pull the JSON object out of a reply that may include <think> text or fences. */
export function extractJson(raw: string): string {
  let s = raw.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence?.[1]) s = fence[1].trim();
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  return start >= 0 && end > start ? s.slice(start, end + 1) : s;
}

// ---------------------------------------------------------------------------
// Response translation

/** Splits streamed text into answer text and <think>…</think> reasoning. */
class ThinkSplitter {
  private inThink = false;
  private pending = "";
  private sawText = false;

  push(chunk: string): { text: string; thinking: string } {
    let s = this.pending + chunk;
    this.pending = "";
    let text = "";
    let thinking = "";
    while (s) {
      const tag = this.inThink ? "</think>" : "<think>";
      const at = s.indexOf(tag);
      if (at >= 0) {
        // <think> only counts before any answer text.
        if (!this.inThink && (this.sawText || s.slice(0, at).trim())) {
          text += s;
          break;
        }
        if (this.inThink) thinking += s.slice(0, at);
        this.inThink = !this.inThink;
        s = s.slice(at + tag.length);
        continue;
      }
      // Hold back a possible partial tag at the end.
      let keep = 0;
      for (let k = Math.min(tag.length - 1, s.length); k > 0; k--) {
        if (tag.startsWith(s.slice(-k))) {
          keep = k;
          break;
        }
      }
      const body = s.slice(0, s.length - keep);
      this.pending = s.slice(s.length - keep);
      if (this.inThink) thinking += body;
      else text += body;
      break;
    }
    if (text.trim()) this.sawText = true;
    return { text, thinking };
  }

  flush(): { text: string; thinking: string } {
    const p = this.pending;
    this.pending = "";
    return this.inThink ? { text: "", thinking: p } : { text: p, thinking: "" };
  }
}

class ChatStream implements LlmStream {
  private final: Promise<BetaMessage>;
  private resolveFinal!: (m: BetaMessage) => void;
  private rejectFinal!: (e: unknown) => void;

  constructor(
    private open: () => Promise<Response>,
    private model: string,
  ) {
    this.final = new Promise((res, rej) => {
      this.resolveFinal = res;
      this.rejectFinal = rej;
    });
    this.final.catch(() => {}); // surfaced through iteration
  }

  finalMessage(): Promise<BetaMessage> {
    return this.final;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<BetaRawMessageStreamEvent> {
    try {
      yield* this.run();
    } catch (e) {
      this.rejectFinal(e);
      throw e;
    }
  }

  private async *run(): AsyncGenerator<BetaRawMessageStreamEvent> {
    const res = await this.open();
    const ev = (e: unknown) => e as BetaRawMessageStreamEvent;
    const content: BetaContentBlock[] = [];
    const calls = new Map<number, { id: string; name: string; args: string }>();
    const splitter = new ThinkSplitter();
    let index = -1;
    let open: "text" | "thinking" | null = null;
    let text = "";
    let finish: string | null = null;
    let usage = { input_tokens: 0, output_tokens: 0 };

    yield ev({ type: "message_start", message: { id: "chatcmpl", type: "message", role: "assistant", model: this.model, content: [], stop_reason: null, stop_sequence: null, usage } });

    const switchTo = function* (kind: "text" | "thinking") {
      if (open === kind) return;
      if (open) yield ev({ type: "content_block_stop", index });
      index++;
      open = kind;
      yield ev({ type: "content_block_start", index, content_block: kind === "text" ? { type: "text", text: "", citations: null } : { type: "thinking", thinking: "", signature: "" } });
    };
    const emitParts = function* (parts: { text: string; thinking: string }) {
      if (parts.thinking) {
        yield* switchTo("thinking");
        yield ev({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: parts.thinking } });
      }
      if (parts.text) {
        yield* switchTo("text");
        text += parts.text;
        yield ev({ type: "content_block_delta", index, delta: { type: "text_delta", text: parts.text } });
      }
    };

    const g = res as GuardedResponse;
    try {
    for await (const chunk of sseChunks(res, g.kick)) {
      if (chunk.usage) usage = { input_tokens: chunk.usage.prompt_tokens ?? 0, output_tokens: chunk.usage.completion_tokens ?? 0 };
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const d = choice.delta ?? {};
      const reasoning = d.reasoning_content ?? d.reasoning;
      if (reasoning) yield* emitParts({ text: "", thinking: reasoning });
      if (d.content) yield* emitParts(splitter.push(d.content));
      for (const tc of d.tool_calls ?? []) {
        const i = tc.index ?? 0;
        const cur = calls.get(i) ?? { id: "", name: "", args: "" };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.args += tc.function.arguments;
        calls.set(i, cur);
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
    } catch (e) {
      throw (g.abortReason?.() as Error | undefined) ?? e;
    } finally {
      g.done?.();
    }
    yield* emitParts(splitter.flush());
    if (open) yield ev({ type: "content_block_stop", index });

    if (text.trim()) content.push({ type: "text", text, citations: null } as BetaContentBlock);
    let n = 0;
    for (const [, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      let input: unknown = {};
      try {
        input = c.args.trim() ? JSON.parse(c.args) : {};
      } catch {
        input = { _unparseable: c.args.slice(0, 200) };
      }
      const block = { type: "tool_use", id: c.id || `call_${n}`, name: c.name, input, caller: { type: "direct" } } as unknown as BetaContentBlock;
      n++;
      index++;
      yield ev({ type: "content_block_start", index, content_block: { ...block, input: {} } });
      yield ev({ type: "content_block_stop", index });
      content.push(block);
    }

    const stop_reason = calls.size ? "tool_use" : finish === "length" ? "max_tokens" : finish === "content_filter" ? "refusal" : "end_turn";
    yield ev({ type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage });
    yield ev({ type: "message_stop" });
    this.resolveFinal({
      id: "chatcmpl",
      type: "message",
      role: "assistant",
      model: this.model,
      content,
      stop_reason,
      stop_sequence: null,
      usage: { ...usage, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    } as unknown as BetaMessage);
  }
}

async function* sseChunks(res: Response, kick?: () => void): AsyncGenerator<ChatChunk> {
  if (!res.body) return;
  const decoder = new TextDecoder();
  let buf = "";
  for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
    kick?.();
    buf += decoder.decode(bytes, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      try {
        yield JSON.parse(data) as ChatChunk;
      } catch {
        /* keep-alive or partial noise */
      }
    }
  }
}

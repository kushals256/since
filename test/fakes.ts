import type {
  BetaContentBlock,
  BetaMessage,
  BetaMessageStreamParams,
  BetaRawMessageStreamEvent,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { z } from "zod";
import type { Llm, LlmStream, StructuredRequest } from "../src/llm/client";
import type { SearchHit, SearchProvider, SearchRequest } from "../src/search/types";

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };

export interface ScriptedTurn {
  blocks: Block[];
  stop_reason?: BetaMessage["stop_reason"];
}

function message(turn: ScriptedTurn, n: number): BetaMessage {
  const hasTool = turn.blocks.some((b) => b.type === "tool_use");
  return {
    id: `msg_${n}`,
    type: "message",
    role: "assistant",
    model: "fake",
    content: turn.blocks.map((b) => (b.type === "text" ? { type: "text", text: b.text, citations: null } : { ...b, caller: { type: "direct" } })) as unknown as BetaContentBlock[],
    stop_reason: turn.stop_reason ?? (hasTool ? "tool_use" : "end_turn"),
    stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 80, cache_creation_input_tokens: 0 },
  } as unknown as BetaMessage;
}

/** Converts a scripted message into the same event sequence the API streams. */
function events(msg: BetaMessage): BetaRawMessageStreamEvent[] {
  const out: unknown[] = [{ type: "message_start", message: { ...msg, content: [], stop_reason: null } }];
  msg.content.forEach((b, index) => {
    if (b.type === "text") {
      out.push({ type: "content_block_start", index, content_block: { type: "text", text: "", citations: null } });
      for (const chunk of b.text.match(/.{1,12}/gs) ?? []) out.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: chunk } });
    } else if (b.type === "tool_use") {
      out.push({ type: "content_block_start", index, content_block: { ...b, input: {} } });
      out.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
    }
    out.push({ type: "content_block_stop", index });
  });
  out.push({ type: "message_delta", delta: { stop_reason: msg.stop_reason, stop_sequence: null }, usage: msg.usage });
  out.push({ type: "message_stop" });
  return out as BetaRawMessageStreamEvent[];
}

export class FakeLlm implements Llm {
  calls: BetaMessageStreamParams[] = [];
  structuredCalls: StructuredRequest<z.ZodType>[] = [];

  constructor(
    private script: (params: BetaMessageStreamParams, callIndex: number) => ScriptedTurn,
    private structuredScript: (req: StructuredRequest<z.ZodType>) => unknown = () => {
      throw new Error("no structured script");
    },
  ) {}

  stream(params: BetaMessageStreamParams): LlmStream {
    const n = this.calls.length;
    this.calls.push(structuredClone(params));
    const msg = message(this.script(params, n), n);
    const evs = events(msg);
    return {
      async *[Symbol.asyncIterator]() {
        for (const e of evs) yield e;
      },
      finalMessage: async () => msg,
    };
  }

  async structured<S extends z.ZodType>(req: StructuredRequest<S>): Promise<z.infer<S>> {
    this.structuredCalls.push(req as unknown as StructuredRequest<z.ZodType>);
    return req.schema.parse(this.structuredScript(req as unknown as StructuredRequest<z.ZodType>)) as z.infer<S>;
  }
}

export class FakeSearch implements SearchProvider {
  readonly name = "fake";
  requests: SearchRequest[] = [];
  constructor(private respond: (req: SearchRequest) => SearchHit[]) {}
  async search(req: SearchRequest): Promise<SearchHit[]> {
    this.requests.push(req);
    return this.respond(req);
  }
}

/** The text of the last user message the model received (the turn context). */
export function lastUserText(params: BetaMessageStreamParams): string {
  const last = [...params.messages].reverse().find((m) => m.role === "user" && typeof m.content === "string");
  return typeof last?.content === "string" ? last.content : "";
}

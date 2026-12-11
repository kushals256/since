import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { AgentEvent } from "../src/agent/events";
import { createApp } from "../src/app";
import { ManualClock } from "../src/clock";
import { extractJson, OpenAiCompatLlm, toChatMessages } from "../src/llm/openai";
import { FakeSearch } from "./fakes";

type Body = { messages: { role: string; content?: string | null; tool_calls?: unknown[]; tool_call_id?: string }[]; tools?: unknown[]; stream: boolean };

/** A fetch that answers each call from a script: SSE chunks when streaming, a JSON body otherwise. */
function fakeFetch(script: (body: Body, n: number) => unknown[] | string) {
  const bodies: Body[] = [];
  const fn = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body;
    const out = script(body, bodies.length);
    bodies.push(body);
    if (typeof out === "string") {
      return new Response(JSON.stringify({ choices: [{ message: { content: out } }] }), { status: 200 });
    }
    const sse = out.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
    // Split mid-line to exercise the buffering.
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      start(ctl) {
        for (let i = 0; i < sse.length; i += 37) ctl.enqueue(enc.encode(sse.slice(i, i + 37)));
        ctl.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  return { fn, bodies };
}

const text = (s: string) => ({ choices: [{ delta: { content: s } }] });
const done = (reason: string) => ({ choices: [{ delta: {}, finish_reason: reason }], usage: { prompt_tokens: 120, completion_tokens: 30 } });

describe("OpenAI-compatible adapter", () => {
  it("translates tool calls, think tags and reasoning into Anthropic-style events", async () => {
    const { fn } = fakeFetch(() => [
      { choices: [{ delta: { reasoning_content: "plan: " } }] },
      text("<thi"),
      text("nk>look it up</think>Checking"),
      text(" now."),
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_a", function: { name: "web_search", arguments: '{"queries":[{"qu' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ery":"neon pricing"}]}' } }] } }] },
      done("tool_calls"),
    ]);
    const llm = new OpenAiCompatLlm({ baseUrl: "https://x/v1", apiKey: "k", fetch: fn });
    const stream = llm.stream({ model: "m", max_tokens: 100, messages: [{ role: "user", content: "hi" }] });
    let thinking = "";
    let answer = "";
    for await (const ev of stream) {
      if (ev.type === "content_block_delta" && ev.delta.type === "thinking_delta") thinking += ev.delta.thinking;
      if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") answer += ev.delta.text;
    }
    const msg = await stream.finalMessage();
    expect(thinking).toBe("plan: look it up");
    expect(answer).toBe("Checking now.");
    expect(msg.stop_reason).toBe("tool_use");
    expect(msg.content).toMatchObject([
      { type: "text", text: "Checking now." },
      { type: "tool_use", id: "call_a", name: "web_search", input: { queries: [{ query: "neon pricing" }] } },
    ]);
    expect(msg.usage.input_tokens).toBe(120);
  });

  it("maps tool results to tool messages that follow the assistant's tool calls", () => {
    const msgs = toChatMessages({
      model: "m",
      max_tokens: 10,
      system: [{ type: "text", text: "sys" }],
      messages: [
        { role: "user", content: "q" },
        { role: "assistant", content: [{ type: "thinking", thinking: "x", signature: "" }, { type: "tool_use", id: "t1", name: "web_search", input: { queries: [] } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "results" }, { type: "text", text: "budget used" }] },
      ],
    });
    expect(msgs).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "q" },
      { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "web_search", arguments: '{"queries":[]}' } }] },
      { role: "tool", tool_call_id: "t1", content: "results" },
      { role: "user", content: "budget used" },
    ]);
  });

  it("gets structured output by prompting, validating, and repairing once", async () => {
    const { fn, bodies } = fakeFetch((_b, n) => (n === 0 ? '{"name": 5}' : '<think>fix it</think>```json\n{"name":"Neon","price":19}\n```'));
    const llm = new OpenAiCompatLlm({ baseUrl: "https://x/v1", apiKey: "k", fetch: fn });
    const out = await llm.structured({ model: "m", system: "s", user: "u", schema: z.object({ name: z.string(), price: z.number() }) });
    expect(out).toEqual({ name: "Neon", price: 19 });
    expect(bodies[0]!.messages[0]!.content).toContain('"price"'); // schema is in the prompt
    expect(bodies[1]!.messages.at(-1)!.content).toContain("name");
    expect(extractJson('noise {"a":{"b":1}} trailing')).toBe('{"a":{"b":1}}');
  });

  it("runs a full turn with a search round trip through the real agent loop", async () => {
    const { fn, bodies } = fakeFetch((_b, n) =>
      n === 0
        ? [{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "web_search", arguments: '{"queries":[{"query":"Neon Launch plan price"}]}' } }] } }] }, done("tool_calls")]
        : [text("Neon Launch is $19/month [1]."), done("stop")],
    );
    const llm = new OpenAiCompatLlm({ baseUrl: "https://x/v1", apiKey: "k", fetch: fn });
    const search = new FakeSearch(() => [{ url: "https://neon.com/pricing", title: "Neon pricing", snippet: "Launch — $19/month", publishedAt: null }]);
    const app = createApp({ config: { dbPath: ":memory:", defaultTz: "UTC", prewarm: false }, clock: new ManualClock(Date.UTC(2026, 11, 8, 14)), llm, provider: search });
    app.queue.push = (() => {}) as never; // skip background extraction here

    const events: AgentEvent[] = [];
    const r = await app.agent.runTurn({ message: "Hi, what does Neon's Launch plan cost these days?", tz: "UTC" }, (e) => events.push(e));

    expect(r.answer).toContain("$19/month [1]");
    expect(bodies[0]!.tools).toHaveLength(1); // only the client-side web_search tool
    const toolMsg = bodies[1]!.messages.find((m) => m.role === "tool");
    expect(toolMsg?.tool_call_id).toBe("c1");
    expect(toolMsg?.content).toContain("neon.com");
    expect(events.some((e) => e.type === "search" && e.lane === "model" && e.state === "done")).toBe(true);
  });
});

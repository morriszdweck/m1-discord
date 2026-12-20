import { describe, expect, test } from "bun:test";
import { GoClient, MockLlm } from "../src/agent/llm.js";
import { LlmError } from "../src/agent/types.js";
import { createLogger } from "../src/logger.js";

const quiet = createLogger("error");
const BASE = "https://llm.test/v1";

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

const MODELS = { data: [{ id: "deepseek-v4.1-flash" }] };
const OK_CHAT = {
  model: "deepseek-v4.1-flash",
  choices: [
    {
      finish_reason: "tool_calls",
      message: {
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "list_channels", arguments: "{}" } }],
      },
    },
  ],
  usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
};

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

function makeClient(handler: (req: Captured, index: number) => Response) {
  const calls: Captured[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req: Captured = {
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
    };
    calls.push(req);
    if (req.url.endsWith("/models")) return json(MODELS);
    return handler(req, calls.filter((c) => c.url.endsWith("/chat/completions")).length);
  }) as typeof fetch;

  const client = new GoClient({
    apiKey: "test-key",
    baseUrl: BASE,
    model: "deepseek-v4.1-flash",
    reasoningEffort: "high",
    logger: quiet,
    fetchImpl,
    maxAttempts: 3,
  });
  return { client, calls, chatCalls: () => calls.filter((c) => c.url.endsWith("/chat/completions")) };
}

describe("GoClient", () => {
  test("sends model, reasoning effort, session header and parses tool calls", async () => {
    const { client, chatCalls } = makeClient(() => json(OK_CHAT));
    const res = await client.chat({
      messages: [{ role: "user", content: "list channels" }],
      tools: [{ type: "function", function: { name: "list_channels", description: "d", parameters: { type: "object", properties: {} } } }],
      sessionId: "session-abc",
    });

    expect(res.content).toBe("");
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]?.function.name).toBe("list_channels");
    expect(res.usage).toEqual({ promptTokens: 12, completionTokens: 7, totalTokens: 19 });

    const call = chatCalls()[0]!;
    expect(call.url).toBe(`${BASE}/chat/completions`);
    expect(call.headers.authorization).toBe("Bearer test-key");
    expect(call.headers["x-opencode-session"]).toBe("session-abc");
    expect(call.body?.model).toBe("deepseek-v4.1-flash");
    expect(call.body?.reasoning_effort).toBe("high");
    expect(call.body?.tool_choice).toBe("auto");
  });

  test("retries 429 responses and then succeeds", async () => {
    const { client, chatCalls } = makeClient((_req, index) => {
      if (index === 1) return json({ error: { message: "slow down" } }, 429, { "retry-after": "0" });
      return json({ model: "deepseek-v4.1-flash", choices: [{ finish_reason: "stop", message: { content: "pong" } }] });
    });
    const res = await client.chat({ messages: [{ role: "user", content: "ping" }] });
    expect(res.content).toBe("pong");
    expect(chatCalls()).toHaveLength(2);
  });

  test("does not retry 401/403 and surfaces the provider message", async () => {
    const { client, chatCalls } = makeClient(() => json({ error: { message: "bad key" } }, 401));
    let caught: unknown;
    try {
      await client.chat({ messages: [{ role: "user", content: "ping" }] });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LlmError);
    expect((caught as LlmError).status).toBe(401);
    expect((caught as LlmError).message).toMatch(/bad key/);
    expect(chatCalls()).toHaveLength(1);
  });

  test("drops reasoning_effort when the endpoint rejects it", async () => {
    const { client, chatCalls } = makeClient((_req, index) => {
      if (index === 1) {
        return json({ error: { message: "reasoning_effort is not supported for this model" } }, 400);
      }
      return json({ model: "deepseek-v4.1-flash", choices: [{ finish_reason: "stop", message: { content: "ok" } }] });
    });
    const res = await client.chat({ messages: [{ role: "user", content: "ping" }] });
    expect(res.content).toBe("ok");
    const calls = chatCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0]?.body?.reasoning_effort).toBe("high");
    expect(calls[1]?.body?.reasoning_effort).toBeUndefined();
  });

  test("normalizes lone surrogates before JSON encoding so strict upstream parsers accept the body", async () => {
    let raw = "";
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/models")) return json({ data: [{ id: "muse-ember-1.1" }] });
      raw = String(init?.body ?? "");
      return json({ model: "muse-ember-1.1", choices: [{ finish_reason: "stop", message: { content: "ok" } }] });
    }) as typeof fetch;
    const client = new GoClient({
      apiKey: "k",
      baseUrl: BASE,
      model: "muse-ember-1.1",
      reasoningEffort: "xhigh",
      logger: quiet,
      fetchImpl,
    });
    const res = await client.chat({ messages: [{ role: "user", content: "cut emoji \ud83c and full 😀" }] });
    expect(res.content).toBe("ok");
    // A lone high surrogate used to be emitted as an escaped \ud83c, which strict parsers reject.
    expect(raw).not.toContain("\\ud83c");
    expect(raw).toContain("\ufffd");
    expect(raw).toContain("😀");
    const sent = JSON.parse(raw);
    expect(sent.messages[0].content).toBe("cut emoji \ufffd and full 😀");
    expect(sent.model).toBe("muse-ember-1.1");
    expect(sent.reasoning_effort).toBe("xhigh");
  });

  test("errors on malformed responses instead of throwing a type error", async () => {
    const { client } = makeClient(() => json({ nope: true }));
    await expect(client.chat({ messages: [{ role: "user", content: "hi" }] })).rejects.toThrow(/no choices/);
  });

  test("usage URL targets OpenCode Go for opencode.ai and falls back to baseUrl otherwise", () => {
    const a = new GoClient({ apiKey: "k", baseUrl: "https://opencode.ai/inference/go/openai/v1", model: "m", logger: quiet, fetchImpl: (async () => json(MODELS)) as unknown as typeof fetch });
    expect(a.usageUrl()).toBe("https://opencode.ai/inference/go/v1/usage");
    const b = new GoClient({ apiKey: "k", baseUrl: "https://example.test/v1", model: "m", logger: quiet, fetchImpl: (async () => json(MODELS)) as unknown as typeof fetch });
    expect(b.usageUrl()).toBe("https://example.test/v1/usage");
  });
});

describe("MockLlm", () => {
  test("exercises a read-only tool call and then replies", async () => {
    const mock = new MockLlm();
    const tools = [{ type: "function" as const, function: { name: "list_channels", description: "d", parameters: { type: "object" as const, properties: {} } } }];
    const first = await mock.chat({ messages: [{ role: "user", content: "hello" }], tools });
    expect(first.toolCalls[0]?.function.name).toBe("list_channels");
    const second = await mock.chat({ messages: [{ role: "user", content: "hello" }], tools });
    expect(second.content).toContain("[mock]");
  });
});

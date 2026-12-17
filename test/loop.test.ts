import { describe, expect, test } from "bun:test";
import { compactOldToolResults, runTurn, type TurnProgressEvent } from "../src/agent/loop.js";
import type { Llm, LlmRequest, LlmResponse } from "../src/agent/types.js";
import { createLogger } from "../src/logger.js";
import type { ToolContext } from "../src/discord/tools/types.js";

const quiet = createLogger("error");
const ctx = { channelId: "c1", guildId: "g1" } as unknown as ToolContext;

function reply(partial: Partial<LlmResponse>): LlmResponse {
  return { content: "", toolCalls: [], model: "fake", finishReason: "stop", ...partial };
}

function toolCallReply(name = "does_not_exist", args = "{}"): LlmResponse {
  return reply({
    toolCalls: [{ id: "call-1", type: "function", function: { name, arguments: args } }],
    finishReason: "tool_calls",
  });
}

function scriptedLlm(responses: LlmResponse[]): { llm: Llm; requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  const llm: Llm = {
    model: "fake",
    async chat(request) {
      requests.push({ ...request, messages: [...request.messages] });
      const next = responses[Math.min(requests.length - 1, responses.length - 1)];
      return next ?? reply({ content: "fallback" });
    },
  };
  return { llm, requests };
}

describe("runTurn", () => {
  test("uses a generous output budget so high-effort thinking does not starve tool calls", async () => {
    const { llm, requests } = scriptedLlm([reply({ content: "Hi." })]);
    await runTurn({ llm, ctx, system: "s", user: "u", logger: quiet });
    expect(requests[0]?.maxTokens).toBeGreaterThanOrEqual(6_000);
  });

  test("when the model is cut off by the length limit it continues instead of ending the turn", async () => {
    const { llm, requests } = scriptedLlm([
      reply({ content: "I'll pull the current layout first", finishReason: "length" }),
      reply({ content: "Done: server reorganised into 3 groups.", finishReason: "stop" }),
    ]);
    const result = await runTurn({ llm, ctx, system: "s", user: "u", logger: quiet });
    expect(result.text).toBe("Done: server reorganised into 3 groups.");
    expect(result.truncated).toBe(true);
    expect(result.steps).toBe(2);
    // The continuation nudge is appended as a user message.
    const second = requests[1]?.messages ?? [];
    expect(second[second.length - 1]?.role).toBe("user");
    expect(String(second[second.length - 1]?.content)).toMatch(/cut off by the length limit/i);
  });

  test("an empty stop reply is nudged once instead of showing a generic line", async () => {
    const { llm, requests } = scriptedLlm([
      reply({ content: "   ", finishReason: "stop" }),
      reply({ content: "Here is the real answer.", finishReason: "stop" }),
    ]);
    const result = await runTurn({ llm, ctx, system: "s", user: "u", logger: quiet });
    expect(result.text).toBe("Here is the real answer.");
    expect(result.steps).toBe(2);
    expect(requests).toHaveLength(2);
  });

  test("normal replies finish in one step and are not flagged as truncated", async () => {
    const { llm } = scriptedLlm([reply({ content: "All set." })]);
    const result = await runTurn({ llm, ctx, system: "s", user: "u", logger: quiet });
    expect(result.text).toBe("All set.");
    expect(result.truncated).toBe(false);
    expect(result.steps).toBe(1);
  });

  test("there is no per-turn action/step cap — tool calls keep going until the model finishes", async () => {
    const responses: LlmResponse[] = [];
    for (let i = 0; i < 25; i++) responses.push(toolCallReply());
    responses.push(reply({ content: "Finished after 25 tool steps." }));
    const { llm, requests } = scriptedLlm(responses);
    const result = await runTurn({ llm, ctx, system: "s", user: "u", logger: quiet });
    expect(result.text).toBe("Finished after 25 tool steps.");
    expect(result.steps).toBe(26);
    expect(result.toolCalls).toBe(25);
    expect(requests).toHaveLength(26);
    expect(result.text).not.toMatch(/action limit/i);
  });

  test("repeated length-capped replies end gracefully after a few continuation nudges", async () => {
    const { llm, requests } = scriptedLlm([reply({ content: "Thinking...", finishReason: "length" })]);
    const result = await runTurn({ llm, ctx, system: "s", user: "u", logger: quiet });
    expect(result.steps).toBe(4);
    expect(result.truncated).toBe(true);
    expect(result.text).toMatch(/kept getting cut off by the output length limit/i);
    expect(requests).toHaveLength(4);
  });

  test("reports thinking + tool progress events for the live status message", async () => {
    const events: TurnProgressEvent[] = [];
    const { llm } = scriptedLlm([
      toolCallReply("does_not_exist", JSON.stringify({ channel: "#general" })),
      reply({ content: "Done." }),
    ]);
    const result = await runTurn({ llm, ctx, system: "s", user: "u", logger: quiet, onProgress: (e) => events.push(e) });
    expect(result.text).toBe("Done.");
    expect(events).toEqual([
      { kind: "thinking", step: 1 },
      { kind: "tool", step: 1, tool: "does_not_exist", args: { channel: "#general" } },
      { kind: "thinking", step: 2 },
    ]);
  });

  test("a crashing progress callback never breaks the turn", async () => {
    const { llm } = scriptedLlm([reply({ content: "All good." })]);
    const result = await runTurn({
      llm,
      ctx,
      system: "s",
      user: "u",
      logger: quiet,
      onProgress: () => {
        throw new Error("ui boom");
      },
    });
    expect(result.text).toBe("All good.");
  });

  test("malformed tool arguments are reported as an empty args object", async () => {
    const events: TurnProgressEvent[] = [];
    const { llm } = scriptedLlm([toolCallReply("does_not_exist", "{not json"), reply({ content: "ok" })]);
    await runTurn({ llm, ctx, system: "s", user: "u", logger: quiet, onProgress: (e) => events.push(e) });
    expect(events[1]).toEqual({ kind: "tool", step: 1, tool: "does_not_exist", args: {} });
  });
});

describe("tool-result compaction (token efficiency)", () => {
  test("keeps the 5 most recent tool results intact and trims older ones to a short stub", () => {
    const messages: Array<{ role: string; content: unknown; tool_call_id?: string }> = [
      { role: "system", content: "s" },
      { role: "user", content: "u" },
    ];
    for (let i = 0; i < 10; i++) {
      messages.push({ role: "assistant", content: null });
      messages.push({ role: "tool", tool_call_id: `c${i}`, content: `${i}`.repeat(2000) });
    }
    compactOldToolResults(messages as never);
    const toolMsgs = messages.filter((m) => m.role === "tool");
    expect(toolMsgs).toHaveLength(10);
    for (let i = 0; i < 5; i++) {
      expect(String(toolMsgs[i]!.content)).toContain("[trimmed to save tokens");
      expect(String(toolMsgs[i]!.content).length).toBeLessThan(520);
    }
    for (let i = 5; i < 10; i++) expect(String(toolMsgs[i]!.content)).not.toContain("[trimmed");
    expect(messages[0]!.content).toBe("s");
    expect(messages[1]!.content).toBe("u");
  });

  test("short old tool results are left untouched", () => {
    const messages = Array.from({ length: 8 }, (_, i) => ({ role: "tool", tool_call_id: `c${i}`, content: "ok" }));
    compactOldToolResults(messages as never);
    for (const m of messages) expect(m.content).toBe("ok");
  });
});

import { describe, expect, test } from "bun:test";
import { runTool, runTurn } from "../src/agent/loop.js";
import type { Llm, LlmRequest, LlmResponse } from "../src/agent/types.js";
import { runAgentTurn } from "../src/discord/router.js";
import { toolSpecs } from "../src/discord/tools/index.js";
import type { ToolContext } from "../src/discord/tools/types.js";
import { createLogger } from "../src/logger.js";
import type { MoodState } from "../src/mood.js";
import { defaultGuildConfig, type GuildConfig } from "../src/store.js";

const quiet = createLogger("error");

function reply(partial: Partial<LlmResponse>): LlmResponse {
  return { content: "", toolCalls: [], model: "fake", finishReason: "stop", ...partial };
}

function ignoreCall(id = "call-ignore", reason = "keeps pestering me"): LlmResponse {
  return reply({
    content: "I am not replying to this.",
    toolCalls: [
      {
        id,
        type: "function",
        function: { name: "ignore_message", arguments: JSON.stringify({ reason }) },
      },
    ],
    finishReason: "tool_calls",
  });
}

function scriptedLlm(responses: LlmResponse[]): { llm: Llm; requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  const llm: Llm = {
    model: "fake",
    async chat(request) {
      requests.push({ ...request, messages: [...request.messages] });
      return responses[Math.min(requests.length - 1, responses.length - 1)] ?? reply({ content: "fallback" });
    },
  };
  return { llm, requests };
}

const toolCtx = {
  channelId: "c1",
  guildId: "g1",
  userName: "alice",
  userId: "u-a",
  logger: quiet,
  config: defaultGuildConfig("g1"),
  requestId: "r-test",
  addPending: async () => {
    throw new Error("not expected");
  },
} as unknown as ToolContext;

describe("ignore_message tool", () => {
  test("is registered among the 54 tools and is hidden from read-only runs", () => {
    const names = toolSpecs(false).map((t) => t.function.name);
    expect(names).toContain("ignore_message");
    expect(names).toHaveLength(54);
    expect(toolSpecs(true).map((t) => t.function.name)).not.toContain("ignore_message");
  });

  test("returns a silent marker with the ignored speaker and optional private reason", async () => {
    const withReason = await runTool(toolCtx, "ignore_message", { reason: "  spamming me  " });
    expect(withReason.result).toEqual({
      ok: true,
      data: {
        ignored: true,
        silent: true,
        user: "alice",
        user_id: "u-a",
        reason: "spamming me",
        note: "No reply will be posted. End the turn here.",
      },
    });

    const bare = await runTool(toolCtx, "ignore_message", {});
    expect(bare.result).toEqual({
      ok: true,
      data: {
        ignored: true,
        silent: true,
        user: "alice",
        user_id: "u-a",
        note: "No reply will be posted. End the turn here.",
      },
    });

    const tooLong = await runTool(toolCtx, "ignore_message", { reason: "x".repeat(121) });
    expect(tooLong.result.ok).toBe(false);
    if (!tooLong.result.ok && "error" in tooLong.result) expect(tooLong.result.error).toMatch(/Invalid arguments/);
  });

  test("is refused in read-only check-up runs", async () => {
    const res = await runTool(toolCtx, "ignore_message", {}, { readOnly: true });
    expect(res.result.ok).toBe(false);
    if (!res.result.ok && "error" in res.result) expect(res.result.error).toMatch(/read-only check-up run/);
  });
});

describe("silent turns", () => {
  test("calling ignore_message ends the turn with no text and no second model call", async () => {
    const { llm, requests } = scriptedLlm([
      ignoreCall(),
      reply({ content: "THIS MUST NEVER BE SENT" }),
    ]);
    const result = await runTurn({ llm, ctx: toolCtx, system: "s", user: "u", logger: quiet });
    expect(result.silent).toBe(true);
    expect(result.text).toBe("");
    expect(result.steps).toBe(1);
    expect(result.toolCalls).toBe(1);
    expect(result.pending).toEqual([]);
    expect(result.stopped).toBeUndefined();
    // The model does not get a chance to write a final reply after the silent tool.
    expect(requests).toHaveLength(1);
    expect((requests[0]?.tools ?? []).map((t) => t.function.name)).toContain("ignore_message");
  });

  test("normal replies are not marked silent", async () => {
    const { llm, requests } = scriptedLlm([reply({ content: "Fine, I'll answer." })]);
    const result = await runTurn({ llm, ctx: toolCtx, system: "s", user: "u", logger: quiet });
    expect(result.silent).toBeUndefined();
    expect(result.text).toBe("Fine, I'll answer.");
    expect(requests).toHaveLength(1);
  });

  test("runAgentTurn returns a silent result with empty text and does not ask for another reply", async () => {
    let calls = 0;
    let system = "";
    const fedUp: MoodState = {
      ...defaultGuildConfig("g1").mood,
      kind: "mad",
      intensity: 0.65,
      reason: "they kept messing with you after you pushed back",
      grievance: 2,
      provokedBy: "u-a",
      provokedByName: "alice",
      lastProvokedAt: new Date().toISOString(),
      nickname: null,
    };
    let config: GuildConfig = { ...defaultGuildConfig("g1"), mood: fedUp };
    const store = {
      async listNotes() {
        return [];
      },
      async recentMessages() {
        return [];
      },
      async patchConfig(_guildId: string, patch: Partial<GuildConfig>) {
        config = { ...config, ...patch, updatedAt: new Date().toISOString() };
        return config;
      },
    };
    const llm: Llm = {
      model: "fake",
      async chat(req) {
        calls += 1;
        system = String(req.messages[0]?.content ?? "");
        return calls === 1 ? ignoreCall("call-ignore", "third strike") : reply({ content: "THIS MUST NEVER BE SENT" });
      },
    };
    const runtime = {
      client: { user: { id: "bot-1", username: "M1" } },
      llm,
      store,
      logger: quiet,
      ownerIds: new Set<string>(),
      config: { confirmTtlSeconds: 900 },
    };
    const inv = {
      guild: { name: "Test Server", members: { me: { permissions: { toArray: () => [] }, nickname: null } } },
      guildId: "g1",
      channel: { name: "general" },
      channelId: "c1",
      member: null,
      authorId: "u-a",
      authorName: "alice",
      config,
    };

    const result = await runAgentTurn(runtime as never, inv as never, "you're so dumb");
    expect(result.silent).toBe(true);
    expect(result.text).toBe("");
    expect(calls).toBe(1);
    expect(config.mood.kind).toBe("mad");
    expect(config.mood.grievance).toBe(3);
    expect(system).toContain('tell them to "fuck off"');
    expect(system).toContain("call ignore_message and post nothing");
  });
});

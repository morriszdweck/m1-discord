import { afterEach, describe, expect, test } from "bun:test";
import { runTurn } from "../src/agent/loop.js";
import type { Llm } from "../src/agent/types.js";
import { activeRuns, beginRun, clearAllRuns, endRun, stopGuild } from "../src/control.js";
import type { ToolContext } from "../src/discord/tools/types.js";
import { createLogger } from "../src/logger.js";

const quiet = createLogger("error");
const ctx = { channelId: "c1", guildId: "g1" } as unknown as ToolContext;

const ok = (content: string) => ({ content, toolCalls: [], model: "fake", finishReason: "stop" as const });

afterEach(() => clearAllRuns());

describe("control registry", () => {
  test("beginRun registers, stopGuild aborts only that guild and counts", () => {
    const a = beginRun("g1", "chat");
    const b = beginRun("g1", "task");
    const other = beginRun("g2", "chat");
    expect(activeRuns("g1").length).toBe(2);
    expect(stopGuild("g1")).toBe(2);
    expect(a.controller.signal.aborted).toBe(true);
    expect(b.controller.signal.aborted).toBe(true);
    expect(other.controller.signal.aborted).toBe(false);
    expect(stopGuild("g1")).toBe(0);
    endRun(a);
    endRun(b);
    endRun(other);
    expect(activeRuns("g1").length).toBe(0);
  });
});

describe("runTurn stop", () => {
  test("a pre-aborted signal returns a stopped result without calling the model", async () => {
    let calls = 0;
    const llm: Llm = {
      model: "fake",
      async chat() {
        calls += 1;
        return ok("hi");
      },
    };
    const controller = new AbortController();
    controller.abort();
    const res = await runTurn({ llm, ctx, system: "s", user: "u", maxSteps: 5, logger: quiet, signal: controller.signal });
    expect(res.stopped).toBe(true);
    expect(res.text).toMatch(/Stopped/);
    expect(calls).toBe(0);
  });

  test("aborting during a model call stops the turn and does not retry", async () => {
    const controller = new AbortController();
    let calls = 0;
    const llm: Llm = {
      model: "fake",
      async chat() {
        calls += 1;
        controller.abort();
        throw new Error("aborted");
      },
    };
    const res = await runTurn({ llm, ctx, system: "s", user: "u", maxSteps: 5, logger: quiet, signal: controller.signal });
    expect(res.stopped).toBe(true);
    expect(calls).toBe(1);
  });

  test("the signal is forwarded to the model client and a normal reply is not flagged stopped", async () => {
    let seen: AbortSignal | undefined;
    const controller = new AbortController();
    const llm: Llm = {
      model: "fake",
      async chat(req) {
        seen = req.signal;
        return ok("done");
      },
    };
    const res = await runTurn({ llm, ctx, system: "s", user: "u", maxSteps: 5, logger: quiet, signal: controller.signal });
    expect(res.stopped).toBeUndefined();
    expect(res.text).toBe("done");
    expect(seen).toBe(controller.signal);
  });

  test("stopGuild aborts the same signal the turn is using", async () => {
    const run = beginRun("g1", "task");
    const llm: Llm = {
      model: "fake",
      async chat() {
        stopGuild("g1");
        return ok("partial");
      },
    };
    const res = await runTurn({ llm, ctx, system: "s", user: "u", maxSteps: 5, logger: quiet, signal: run.controller.signal });
    expect(res.stopped).toBe(true);
    endRun(run);
  });

  test("other guilds are unaffected by a stop in this guild", async () => {
    const run = beginRun("g1", "chat");
    const other = beginRun("g2", "chat");
    stopGuild("g1");
    const llm: Llm = { model: "fake", async chat() { return ok("still working"); } };
    const res = await runTurn({ llm, ctx, system: "s", user: "u", maxSteps: 5, logger: quiet, signal: other.controller.signal });
    expect(res.stopped).toBeUndefined();
    expect(res.text).toBe("still working");
    expect(run.controller.signal.aborted).toBe(true);
    endRun(run);
    endRun(other);
  });
});

describe("slash commands include stop", () => {
  test("the agent command has a stop subcommand", async () => {
    const { commandBodies } = await import("../src/discord/commands.js");
    const agent = commandBodies.find((c) => c.name === "agent") as { options?: Array<{ name: string; description: string }> };
    const stop = (agent.options ?? []).find((o) => o.name === "stop");
    expect(stop).toBeDefined();
    expect((stop?.description ?? "").length).toBeLessThanOrEqual(100);
  });
});

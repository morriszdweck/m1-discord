import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTurn } from "../src/agent/loop.js";
import type { Llm } from "../src/agent/types.js";
import type { ToolContext } from "../src/discord/tools/types.js";
import { defaultGuildConfig, type ScheduledTask, type Watcher } from "../src/store.js";
import { runScheduledTask } from "../src/tasks.js";
import {
  formatReset,
  formatTokens,
  limitNotice,
  UsageMeter,
  usageFooter,
  usageStatus,
  windowLabel,
  windowPhrase,
} from "../src/usage.js";
import { triggerWatcher } from "../src/watchers.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const dirs: string[] = [];

function tmpFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "m1-usage-"));
  dirs.push(dir);
  return join(dir, "usage.json");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const WINDOW = HOUR; // default rolling window: 1 hour
const LIMIT_8M = 8_000_000; // default per-person allowance: 8M tokens per rolling hour

function makeMeter(over: { limit?: number; windowMs?: number; file?: string } = {}) {
  const file = over.file ?? tmpFile();
  const meter = new UsageMeter(
    file,
    { limit: over.limit ?? LIMIT_8M, windowMs: over.windowMs ?? WINDOW },
    quiet as never,
  );
  meter.init();
  return { meter, file };
}

describe("usage formatting helpers", () => {
  test("formatTokens abbreviates thousands / millions / billions", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(1_000)).toBe("1K");
    expect(formatTokens(1_250)).toBe("1.3K");
    expect(formatTokens(500_000)).toBe("500K");
    expect(formatTokens(2_000_000)).toBe("2M");
    expect(formatTokens(18_400_000)).toBe("18.4M");
    expect(formatTokens(20_000_000)).toBe("20M");
    expect(formatTokens(2_500_000_000)).toBe("2.5B");
  });

  test("formatReset and windowLabel read naturally", () => {
    expect(formatReset(0)).toBe("<1m");
    expect(formatReset(10_000)).toBe("1m");
    expect(formatReset(5 * MIN)).toBe("5m");
    expect(formatReset(60 * MIN)).toBe("1h");
    expect(formatReset(80 * MIN)).toBe("1h 20m");
    expect(windowLabel(HOUR)).toBe("1h");
    expect(windowLabel(5 * HOUR)).toBe("5h");
    expect(windowLabel(24 * HOUR)).toBe("24h");
    expect(windowLabel(90 * MIN)).toBe("1h 30m");
    expect(windowLabel(30 * MIN)).toBe("30m");
  });

  test("windowPhrase says 'this hour' for a 1h window, 'today' for 24h", () => {
    expect(windowPhrase(HOUR)).toBe("this hour");
    expect(windowPhrase(24 * HOUR)).toBe("today");
    expect(windowPhrase(5 * HOUR)).toBe("this 5h window");
    expect(windowPhrase(90 * MIN)).toBe("this 1h 30m window");
  });
});

describe("UsageMeter (8M tokens per rolling 1-hour window)", () => {
  test("tracks usage per person and blocks at 8M with the right reset time", () => {
    const { meter } = makeMeter();
    expect(meter.enabled).toBe(true);
    expect(meter.windowText).toBe("1h");
    expect(meter.used("u1", T0)).toBe(0);
    expect(meter.remainingPercent("u1", T0)).toBe(100);
    expect(meter.blockReason("u1", T0)).toBeNull();

    meter.add("u1", 4_800_000, T0);
    expect(meter.used("u1", T0 + 10 * MIN)).toBe(4_800_000);
    expect(meter.remaining("u1", T0 + 10 * MIN)).toBe(3_200_000);
    expect(meter.remainingPercent("u1", T0 + 10 * MIN)).toBe(40);
    expect(meter.blockReason("u1", T0 + 10 * MIN)).toBeNull();

    meter.add("u1", 1_200_000, T0 + 10 * MIN);
    expect(meter.remainingPercent("u1", T0 + 10 * MIN)).toBe(25);

    // Third batch pushes usage to exactly 8M: blocked.
    meter.add("u1", 2_000_000, T0 + 20 * MIN);
    expect(meter.used("u1", T0 + 20 * MIN)).toBe(8_000_000);
    expect(meter.remaining("u1", T0 + 20 * MIN)).toBe(0);
    expect(meter.remainingPercent("u1", T0 + 20 * MIN)).toBe(0);
    const block = meter.blockReason("u1", T0 + 20 * MIN);
    expect(block).toEqual({
      kind: "user",
      used: 8_000_000,
      limit: 8_000_000,
      windowMs: WINDOW,
      resetInMs: 40 * MIN, // the 4.8M batch from T0 rolls off at T0 + 1h
    });

    // Someone else is unaffected.
    expect(meter.used("u2", T0 + 20 * MIN)).toBe(0);
    expect(meter.blockReason("u2", T0 + 20 * MIN)).toBeNull();

    // One millisecond before the oldest batch expires, still blocked …
    expect(meter.blockReason("u1", T0 + HOUR - 1)?.resetInMs).toBe(1);
    // … and once it ages out, usage drops to 3.2M and the person can go again.
    expect(meter.used("u1", T0 + HOUR)).toBe(3_200_000);
    expect(meter.blockReason("u1", T0 + HOUR)).toBeNull();
    expect(meter.remainingPercent("u1", T0 + HOUR)).toBe(60);
  });

  test("reset waits until enough of the oldest usage has rolled off to get back under the limit", () => {
    const { meter } = makeMeter({ limit: 100 });
    meter.add("u1", 60, T0);
    meter.add("u1", 60, T0 + 20 * MIN);
    // 120 used. The oldest 60 expires at T0+1h, leaving 60 < 100.
    expect(meter.blockReason("u1", T0 + 20 * MIN)?.resetInMs).toBe(40 * MIN);
    expect(meter.blockReason("u1", T0 + HOUR)).toBeNull();

    // 60 (from T0+20m) + 100 (at T0+1h) = 160. Expiring the 60 leaves exactly 100, which is
    // still at the limit, so the person must wait for the 100 to expire at T0+2h.
    meter.add("u1", 100, T0 + HOUR);
    expect(meter.blockReason("u1", T0 + HOUR)?.resetInMs).toBe(HOUR);
    expect(meter.blockReason("u1", T0 + HOUR + 20 * MIN)?.resetInMs).toBe(40 * MIN);
    expect(meter.blockReason("u1", T0 + 2 * HOUR)).toBeNull();
    expect(meter.used("u1", T0 + 2 * HOUR)).toBe(0);
  });

  test("a single call bigger than the limit blocks until it rolls off", () => {
    const { meter } = makeMeter({ limit: 100 });
    meter.add("u1", 150, T0);
    const block = meter.blockReason("u1", T0 + 59 * MIN);
    expect(block?.resetInMs).toBe(MIN);
    expect(meter.blockReason("u1", T0 + HOUR)).toBeNull();
  });

  test("limit 0 disables the budget entirely", () => {
    const { meter } = makeMeter({ limit: 0 });
    expect(meter.enabled).toBe(false);
    meter.add("u1", 50_000_000, T0);
    expect(meter.used("u1", T0)).toBe(0);
    expect(meter.blockReason("u1", T0)).toBeNull();
    expect(meter.remainingPercent("u1", T0)).toBe(100);
    expect(meter.remaining("u1", T0)).toBe(Number.POSITIVE_INFINITY);
    expect(usageFooter(meter, "u1", T0)).toBe("");
    expect(usageStatus(meter, "u1", T0)).toContain("unlimited");
  });

  test("topUsers ranks usage inside the current window only", () => {
    const { meter } = makeMeter({ limit: 16_000_000 });
    meter.add("u1", 1_000_000, T0);
    meter.add("u2", 3_000_000, T0);
    meter.add("u3", 2_000_000, T0);
    expect(meter.topUsers(T0)).toEqual([
      { userId: "u2", tokens: 3_000_000 },
      { userId: "u3", tokens: 2_000_000 },
      { userId: "u1", tokens: 1_000_000 },
    ]);
    expect(meter.topUsers(T0, 2)).toHaveLength(2);

    meter.add("u2", 500_000, T0 + 30 * MIN);
    expect(meter.topUsers(T0 + 30 * MIN)[0]).toEqual({ userId: "u2", tokens: 3_500_000 });

    // Eighty minutes after the first batch, only the T0+30m event is still inside the 1h window.
    expect(meter.topUsers(T0 + 80 * MIN)).toEqual([{ userId: "u2", tokens: 500_000 }]);
  });

  test("persists to disk on flush and enforces the budget after a restart", () => {
    const file = tmpFile();
    const now = Date.now();
    const first = new UsageMeter(file, { limit: LIMIT_8M, windowMs: WINDOW }, quiet as never);
    first.init();
    first.add("u1", 6_000_000, now - 1_000);
    first.flush(now);
    const saved = JSON.parse(readFileSync(file, "utf8")) as { events: Array<{ at: number; userId: string; tokens: number }> };
    expect(saved.events).toHaveLength(1);
    expect(saved.events[0]?.userId).toBe("u1");
    expect(saved.events[0]?.tokens).toBe(6_000_000);

    const restarted = new UsageMeter(file, { limit: LIMIT_8M, windowMs: WINDOW }, quiet as never);
    restarted.init();
    expect(restarted.used("u1")).toBe(6_000_000);
    restarted.add("u1", 2_000_000);
    expect(restarted.blockReason("u1")?.used).toBe(8_000_000);
  });

  test("drops stale entries on init and survives a corrupt file", () => {
    const file = tmpFile();
    const now = Date.now();
    writeFileSync(
      file,
      JSON.stringify({
        events: [
          { at: now - 2 * HOUR, userId: "u1", tokens: 99_000_000 }, // older than the 1h window
          { at: now - HOUR, userId: "u1", tokens: 50_000_000 }, // exactly at the boundary: expired
          { at: now - 10 * MIN, userId: "u1", tokens: 3_000_000 },
          { at: "garbage", userId: "u1", tokens: 1 },
          { at: now - 5 * MIN, userId: "u2", tokens: -5 },
          { at: now - 5 * MIN, userId: 42, tokens: 100 },
        ],
      }),
    );
    const { meter } = makeMeter({ file });
    expect(meter.used("u1")).toBe(3_000_000);
    expect(meter.used("u2")).toBe(0);

    const corrupt = tmpFile();
    writeFileSync(corrupt, "{ not json");
    const { meter: m2 } = makeMeter({ file: corrupt });
    expect(m2.used("u1")).toBe(0);
    expect(m2.blockReason("u1")).toBeNull();
  });
});

describe("usage notices (percentage only — no token counts, no cap number)", () => {
  test("limitNotice reports 0% left this hour and when usage frees up", () => {
    const notice = limitNotice({
      kind: "user",
      used: 8_000_000,
      limit: 8_000_000,
      windowMs: WINDOW,
      resetInMs: 80 * MIN,
    });
    expect(notice).toContain("Usage limit reached");
    expect(notice).toContain("0% usage left this hour");
    expect(notice).toContain("1h 20m");
    expect(notice.toLowerCase()).not.toContain("token");
    expect(notice.toLowerCase()).not.toContain("budget");
    expect(notice).not.toContain("8M");
  });

  test("usageFooter and usageStatus say '98% usage left this hour' with no token talk", () => {
    const { meter } = makeMeter();
    meter.add("u1", 160_000, T0);
    const footer = usageFooter(meter, "u1", T0);
    expect(footer).toBe("\n-# 98% usage left this hour");
    expect(footer.toLowerCase()).not.toContain("token");
    expect(footer).not.toContain("8M");
    const status = usageStatus(meter, "u1", T0);
    expect(status).toBe("98% usage left this hour");
    expect(status.toLowerCase()).not.toContain("token");

    // A different configured cap doesn't leak into Discord-facing text.
    const { meter: generous } = makeMeter({ limit: 80_000_000 });
    generous.add("u1", 160_000, T0);
    expect(usageFooter(generous, "u1", T0)).toMatch(/^\n-# \d+% usage left this hour$/);
    expect(usageFooter(generous, "u1", T0)).not.toContain("80M");
    expect(usageStatus(generous, "u1", T0)).not.toContain("token");

    // Hitting the limit shows 0% left and when it frees up.
    meter.add("u1", 7_840_000, T0 + 10 * MIN);
    expect(usageStatus(meter, "u1", T0 + 10 * MIN)).toBe("0% usage left this hour — frees up in ~50m");
  });
});

describe("runTurn token budget hooks", () => {
  const ctx = { channelId: "c1", guildId: "g1" } as unknown as ToolContext;
  const toolCallReply = {
    content: "",
    toolCalls: [{ id: "call-1", type: "function" as const, function: { name: "does_not_exist", arguments: "{}" } }],
    usage: { promptTokens: 2_000_000, completionTokens: 1_000_000 },
    model: "fake",
    finishReason: "tool_calls",
  };

  test("onUsage reports each model call and limitReason stops the turn as limited", async () => {
    let calls = 0;
    const metered: Array<{ prompt: number; completion: number }> = [];
    const llm: Llm = {
      model: "fake",
      async chat() {
        calls += 1;
        return toolCallReply;
      },
    };
    const res = await runTurn({
      llm,
      ctx,
      system: "s",
      user: "u",
      maxSteps: 5,
      logger: quiet as never,
      onUsage: (u) => metered.push(u),
      limitReason: () => (calls >= 1 ? "⚠️ Usage limit reached — test" : null),
    });
    expect(calls).toBe(1);
    expect(res.limited).toBe(true);
    expect(res.stopped).toBe(true);
    expect(res.text).toBe("⚠️ Usage limit reached — test");
    expect(res.pending).toEqual([]);
    expect(metered).toEqual([{ prompt: 2_000_000, completion: 1_000_000 }]);
    expect(res.usage).toEqual({ prompt: 2_000_000, completion: 1_000_000 });
  });

  test("a normal turn reports usage through onUsage and is not flagged limited", async () => {
    const metered: Array<{ prompt: number; completion: number }> = [];
    const llm: Llm = {
      model: "fake",
      async chat() {
        return {
          content: "all done",
          toolCalls: [],
          usage: { promptTokens: 1_200, completionTokens: 300 },
          model: "fake",
          finishReason: "stop",
        };
      },
    };
    const res = await runTurn({
      llm,
      ctx,
      system: "s",
      user: "u",
      maxSteps: 5,
      logger: quiet as never,
      onUsage: (u) => metered.push(u),
      limitReason: () => null,
    });
    expect(res.limited).toBeUndefined();
    expect(res.stopped).toBeUndefined();
    expect(res.text).toBe("all done");
    expect(metered).toEqual([{ prompt: 1_200, completion: 300 }]);
  });
});

describe("automatic runs respect the creator's budget", () => {
  const channel = { id: "c1", name: "general", isTextBased: () => true, isThread: () => false };
  const guild = { id: "g1", channels: { cache: new Map([["c1", channel]]) } };

  test("a scheduled task is skipped without spending when its creator is over budget", async () => {
    const { meter } = makeMeter();
    meter.add("owner-1", 8_000_000, Date.now());
    const logs: string[] = [];
    const logger = { ...quiet, info(msg: string) { logs.push(msg); } };
    const runtime = {
      config: { allowedGuildIds: [] },
      store: { getConfig: async () => defaultGuildConfig("g1") },
      usage: meter,
      logger,
    } as never;
    const task: ScheduledTask = {
      id: "t_test0001",
      name: "morning",
      prompt: "Say good morning",
      schedule: { kind: "daily", hour: 9, minute: 0 },
      scheduleText: "daily 09:00",
      channelId: "c1",
      createdBy: "owner-1",
      createdByName: "owner",
      createdAt: new Date().toISOString(),
      nextRunAt: new Date().toISOString(),
      enabled: true,
    };
    const res = await runScheduledTask(runtime, guild as never, task);
    expect(res).toEqual({ ran: false, status: "skipped — creator's usage limit reached" });
    expect(logs).toContain("scheduled task skipped: token budget reached");
  });

  test("a watcher run is skipped quietly when its creator is over budget", async () => {
    const { meter } = makeMeter();
    meter.add("owner-1", 8_000_000, Date.now());
    const logs: string[] = [];
    const logger = { ...quiet, info(msg: string) { logs.push(msg); } };
    const runtime = { usage: meter, logger } as never;
    const watcher: Watcher = {
      id: "w_test0001",
      name: "refunds",
      type: "keyword",
      prompt: "Alert staff",
      channelId: "c1",
      keywords: ["refund"],
      cooldownMinutes: 10,
      createdBy: "owner-1",
      createdAt: new Date().toISOString(),
      enabled: true,
    };
    const fired = await triggerWatcher(runtime, guild as never, watcher, "I want a refund", { manual: true });
    expect(fired).toBe(false);
    expect(logs).toContain("watcher skipped: token budget reached");
  });
});

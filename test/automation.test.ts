import { describe, expect, test } from "bun:test";
import { PermissionFlagsBits } from "discord.js";
import { runTool } from "../src/agent/loop.js";
import { buildSystemPrompt } from "../src/agent/prompt.js";
import type { ToolContext } from "../src/discord/tools/types.js";
import { toolSpecs } from "../src/discord/tools/index.js";
import { heartbeatUserPrompt, tickHeartbeat } from "../src/heartbeat.js";
import { localDateKey, nextRunAfter, parseSchedule } from "../src/schedule.js";
import { defaultGuildConfig, type GuildConfig, type ScheduledTask } from "../src/store.js";
import { tickTasks } from "../src/tasks.js";
import { keywordMatches, looksLikeQuestion } from "../src/watchers.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

function makeCtx(over: { isOwner?: boolean; isTrusted?: boolean } = {}): ToolContext {
  const member = { id: "member-1", permissions: { has: () => false } };
  return {
    client: { user: { id: "bot-1" } },
    guild: { ownerId: "guild-owner-1" },
    guildId: "g1",
    channel: {},
    channelId: "c1",
    member,
    userId: "member-1",
    userName: "tester",
    isOwner: over.isOwner ?? false,
    isTrusted: over.isTrusted ?? false,
    config: defaultGuildConfig("g1"),
    store: {} as never,
    logger: quiet as never,
    requestId: "r-test",
    addPending: async (tool, args, summary) => ({
      id: "p_test",
      guildId: "g1",
      channelId: "c1",
      tool,
      args,
      summary,
      requestedBy: "member-1",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  } as unknown as ToolContext;
}

// 2026-12-15 is a Tuesday.
const TUE_1030 = new Date(2026, 11, 15, 10, 30, 0);

describe("parseSchedule", () => {
  test("daily HH:MM", () => {
    const p = parseSchedule("daily 09:00", TUE_1030);
    expect(p.schedule).toEqual({ kind: "daily", hour: 9, minute: 0 });
    expect(p.scheduleText).toBe("daily 09:00");
    const next = new Date(p.nextRunAt);
    expect([next.getDate(), next.getHours(), next.getMinutes()]).toEqual([16, 9, 0]);
  });

  test("every day at 9am / 9:30 pm", () => {
    expect(parseSchedule("every day at 9am", TUE_1030).schedule).toEqual({ kind: "daily", hour: 9, minute: 0 });
    expect(parseSchedule("every day at 9:30 pm", TUE_1030).schedule).toEqual({ kind: "daily", hour: 21, minute: 30 });
  });

  test("bare time becomes daily", () => {
    expect(parseSchedule("09:15", TUE_1030).schedule).toEqual({ kind: "daily", hour: 9, minute: 15 });
  });

  test("weekdays: same weekday after the time → tomorrow; Friday → Monday", () => {
    const tue = parseSchedule("weekdays 08:30", TUE_1030);
    expect(tue.schedule).toEqual({ kind: "weekdays", hour: 8, minute: 30 });
    expect(new Date(tue.nextRunAt).getDate()).toBe(16);

    const fri = parseSchedule("weekdays 08:30", new Date(2026, 11, 18, 10, 0, 0));
    const next = new Date(fri.nextRunAt);
    expect([next.getDay(), next.getDate()]).toEqual([1, 21]);
  });

  test("weekdays before the time stays today", () => {
    const p = parseSchedule("weekdays 18:00", TUE_1030);
    expect(new Date(p.nextRunAt).getDate()).toBe(15);
  });

  test("weekly mon 10:00 from Tuesday → next Monday", () => {
    const p = parseSchedule("weekly mon 10:00", TUE_1030);
    expect(p.schedule).toEqual({ kind: "weekly", weekday: 1, hour: 10, minute: 0 });
    expect(p.scheduleText).toBe("weekly Mon 10:00");
    expect(new Date(p.nextRunAt).getDate()).toBe(21);
  });

  test("every monday at 10:00 / friday 17:00", () => {
    expect(parseSchedule("every monday at 10:00", TUE_1030).schedule.weekday).toBe(1);
    expect(parseSchedule("friday 17:00", TUE_1030).schedule).toEqual({ kind: "weekly", weekday: 5, hour: 17, minute: 0 });
  });

  test("intervals: every 30m, every 6h, every 90 minutes", () => {
    const a = parseSchedule("every 30m", TUE_1030);
    expect(a.schedule).toEqual({ kind: "interval", intervalMinutes: 30 });
    expect(a.scheduleText).toBe("every 30m");
    expect(new Date(a.nextRunAt).getTime() - TUE_1030.getTime()).toBe(30 * 60_000);
    expect(parseSchedule("every 6h", TUE_1030).schedule.intervalMinutes).toBe(360);
    expect(parseSchedule("every 90 minutes", TUE_1030).schedule.intervalMinutes).toBe(90);
  });

  test("relative one-offs: in 2h, in 45m, in 1h 30m", () => {
    const a = parseSchedule("in 2h", TUE_1030);
    expect(a.schedule.kind).toBe("once");
    expect(new Date(a.nextRunAt).getHours()).toBe(12);
    expect(new Date(a.nextRunAt).getMinutes()).toBe(30);
    expect(new Date(parseSchedule("in 45m", TUE_1030).nextRunAt).getMinutes()).toBe(15);
    expect(new Date(parseSchedule("in 1h 30m", TUE_1030).nextRunAt).getTime() - TUE_1030.getTime()).toBe(90 * 60_000);
  });

  test("once with absolute date/time, and bare HH:MM", () => {
    const p = parseSchedule("once 2026-12-16 18:00", TUE_1030);
    const d = new Date(p.nextRunAt);
    expect([d.getDate(), d.getHours(), d.getMinutes()]).toEqual([16, 18, 0]);

    const later = new Date(2026, 11, 15, 19, 0, 0);
    const evening = parseSchedule("once 18:00", later);
    expect(new Date(evening.nextRunAt).getDate()).toBe(16);
    const thisEvening = parseSchedule("once 18:00", TUE_1030);
    expect(new Date(thisEvening.nextRunAt).getDate()).toBe(15);
  });

  test("rejects nonsense and past one-off times", () => {
    expect(() => parseSchedule("whenever you feel like it", TUE_1030)).toThrow(/Could not read/);
    expect(() => parseSchedule("once 2020-01-01 10:00", TUE_1030)).toThrow(/past/);
    expect(() => parseSchedule("", TUE_1030)).toThrow(/empty/);
  });
});

describe("nextRunAfter", () => {
  test("daily: later today when the time has not passed, otherwise tomorrow", () => {
    expect(nextRunAfter({ kind: "daily", hour: 18, minute: 0 }, TUE_1030).getDate()).toBe(15);
    expect(nextRunAfter({ kind: "daily", hour: 9, minute: 0 }, TUE_1030).getDate()).toBe(16);
  });

  test("weekly: same weekday later today, otherwise a week later", () => {
    expect(nextRunAfter({ kind: "weekly", weekday: 2, hour: 18, minute: 0 }, TUE_1030).getDate()).toBe(15);
    expect(nextRunAfter({ kind: "weekly", weekday: 2, hour: 9, minute: 0 }, TUE_1030).getDate()).toBe(22);
  });

  test("interval adds the interval to the reference time", () => {
    expect(nextRunAfter({ kind: "interval", intervalMinutes: 15 }, TUE_1030).getTime() - TUE_1030.getTime()).toBe(15 * 60_000);
  });
});

function fakeHeartbeatRuntime(over: Partial<GuildConfig> = {}) {
  let cfg: GuildConfig = { ...defaultGuildConfig("g1"), ...over };
  const patches: Array<Partial<GuildConfig>> = [];
  const store = {
    getConfig: async () => cfg,
    patchConfig: async (_g: string, p: Partial<GuildConfig>) => {
      patches.push(p);
      cfg = { ...cfg, ...p };
      return cfg;
    },
  };
  const guild = { id: "g1" };
  const runtime = {
    config: { allowedGuildIds: [] },
    store,
    client: { guilds: { cache: new Map([["g1", guild]]) } },
    logger: quiet,
  } as never;
  return { runtime, patches, guild, getCfg: () => cfg };
}

describe("tickHeartbeat", () => {
  const runner = async () => ({ ran: true, guildId: "g1" });

  test("does nothing before the configured hour", async () => {
    const { runtime } = fakeHeartbeatRuntime({ heartbeatHour: 9 });
    const calls: string[] = [];
    const ran = await tickHeartbeat(runtime, new Date(2026, 11, 15, 8, 59), async (_r, g) => {
      calls.push(g.id);
      return { ran: true, guildId: g.id };
    });
    expect(ran).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("runs once at/after the hour, marks the day, and does not run again the same day", async () => {
    const { runtime, getCfg } = fakeHeartbeatRuntime({ heartbeatHour: 9 });
    const calls: string[] = [];
    const counting = async (_r: never, g: { id: string }) => {
      calls.push(g.id);
      return { ran: true, guildId: g.id };
    };
    const first = await tickHeartbeat(runtime, new Date(2026, 11, 15, 9, 0), counting as never);
    expect(first).toEqual(["g1"]);
    expect(getCfg().lastHeartbeatDate).toBe(localDateKey(new Date(2026, 11, 15)));
    expect(calls).toHaveLength(1);

    const second = await tickHeartbeat(runtime, new Date(2026, 11, 15, 15, 0), counting as never);
    expect(second).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  test("catches up later in the day when the bot was offline at the scheduled hour", async () => {
    const { runtime } = fakeHeartbeatRuntime({ heartbeatHour: 9 });
    const ran = await tickHeartbeat(runtime, new Date(2026, 11, 15, 22, 10), runner);
    expect(ran).toEqual(["g1"]);
  });

  test("runs again the next day", async () => {
    const { runtime } = fakeHeartbeatRuntime({ heartbeatHour: 9, lastHeartbeatDate: localDateKey(new Date(2026, 11, 15)) });
    const none = await tickHeartbeat(runtime, new Date(2026, 11, 15, 23, 0), runner);
    expect(none).toEqual([]);
    const nextDay = await tickHeartbeat(runtime, new Date(2026, 11, 16, 9, 1), runner);
    expect(nextDay).toEqual(["g1"]);
  });

  test("respects heartbeatEnabled: false", async () => {
    const { runtime } = fakeHeartbeatRuntime({ heartbeatEnabled: false });
    const ran = await tickHeartbeat(runtime, new Date(2026, 11, 15, 12, 0), runner);
    expect(ran).toEqual([]);
  });
});

function makeTask(over: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "t_test0001",
    name: "morning",
    prompt: "Say good morning",
    schedule: { kind: "daily", hour: 9, minute: 0 },
    scheduleText: "daily 09:00",
    channelId: "c1",
    createdBy: "owner-1",
    createdByName: "owner",
    createdAt: new Date(2026, 11, 14, 12, 0).toISOString(),
    nextRunAt: new Date(2026, 11, 15, 9, 0).toISOString(),
    enabled: true,
    ...over,
  };
}

function fakeTaskRuntime(tasks: ScheduledTask[]) {
  const list = tasks.map((t) => ({ ...t }));
  const store = {
    listTasks: async () => list,
    updateTask: async (_g: string, id: string, patch: Partial<ScheduledTask>) => {
      const t = list.find((x) => x.id === id);
      if (!t) return null;
      Object.assign(t, patch);
      return t;
    },
  };
  const guild = { id: "g1" };
  const runtime = {
    config: { allowedGuildIds: [] },
    store,
    client: { guilds: { cache: new Map([["g1", guild]]) } },
    logger: quiet,
  } as never;
  return { runtime, list, guild };
}

describe("tickTasks", () => {
  const now = new Date(2026, 11, 15, 9, 5);

  test("runs a due task once, advances nextRunAt, and records the status", async () => {
    const { runtime, list, guild } = fakeTaskRuntime([makeTask()]);
    const calls: string[] = [];
    const runner = (async (_r: never, _g: never, task: ScheduledTask) => {
      calls.push(task.id);
      return { ran: true, status: "ok — posted in #general" };
    }) as never;

    const ran = await tickTasks(runtime, now, runner);
    expect(ran).toEqual(["t_test0001"]);
    expect(calls).toHaveLength(1);
    const t = list[0]!;
    expect(t.enabled).toBe(true);
    const next = new Date(t.nextRunAt);
    expect([next.getDate(), next.getHours()]).toEqual([16, 9]);
    expect(t.lastStatus).toContain("posted");
  });

  test("does not run the same slot twice", async () => {
    const { runtime } = fakeTaskRuntime([makeTask()]);
    const calls: string[] = [];
    const runner = (async (_r: never, _g: never, task: ScheduledTask) => {
      calls.push(task.id);
      return { ran: true, status: "ok" };
    }) as never;
    await tickTasks(runtime, now, runner);
    await tickTasks(runtime, new Date(2026, 11, 15, 9, 6), runner);
    expect(calls).toHaveLength(1);
  });

  test("skips tasks that are not due, disabled, or one-off tasks already fired", async () => {
    const future = new Date(2026, 11, 15, 18, 0).toISOString();
    const { runtime, list } = fakeTaskRuntime([
      makeTask({ id: "t_future01", nextRunAt: future }),
      makeTask({ id: "t_off00001", enabled: false }),
    ]);
    const calls: string[] = [];
    const runner = (async (_r: never, _g: never, task: ScheduledTask) => {
      calls.push(task.id);
      return { ran: true, status: "ok" };
    }) as never;
    const ran = await tickTasks(runtime, now, runner);
    expect(ran).toEqual([]);
    expect(calls).toEqual([]);
    expect(list.every((t) => t.lastStatus === undefined)).toBe(true);
  });

  test("one-off tasks disable themselves after firing", async () => {
    const { runtime, list } = fakeTaskRuntime([
      makeTask({ id: "t_once0001", schedule: { kind: "once", at: new Date(2026, 11, 15, 9, 0).toISOString() }, scheduleText: "once …", nextRunAt: new Date(2026, 11, 15, 9, 0).toISOString() }),
    ]);
    const runner = (async () => ({ ran: true, status: "ok (nothing worth posting)" })) as never;
    const ran = await tickTasks(runtime, now, runner);
    expect(ran).toEqual(["t_once0001"]);
    expect(list[0]?.enabled).toBe(false);
  });

  test("a failing runner is recorded as an error and does not throw", async () => {
    const { runtime, list } = fakeTaskRuntime([makeTask()]);
    const runner = (async () => {
      throw new Error("boom");
    }) as never;
    const ran = await tickTasks(runtime, now, runner);
    expect(ran).toEqual([]);
    expect(list[0]?.lastStatus).toMatch(/error: boom/);
  });
});

describe("watcher helpers", () => {
  test("keywordMatches is case-insensitive substring matching", () => {
    expect(keywordMatches({ keywords: ["Refund", "chargeback"] }, "c1", "I want a REFUND now")).toBe(true);
    expect(keywordMatches({ keywords: ["refund"] }, "c1", "hello world")).toBe(false);
  });

  test("keywordMatches honours the monitor channel restriction", () => {
    expect(keywordMatches({ keywords: ["refund"], monitorChannelId: "c-support" }, "c-support", "refund please")).toBe(true);
    expect(keywordMatches({ keywords: ["refund"], monitorChannelId: "c-support" }, "c-general", "refund please")).toBe(false);
  });

  test("looksLikeQuestion detects questions and ignores chatter", () => {
    expect(looksLikeQuestion("How do I install eaon?")).toBe(true);
    expect(looksLikeQuestion("anyone got the worker link")).toBe(true);
    expect(looksLikeQuestion("gm everyone")).toBe(false);
    expect(looksLikeQuestion("ok")).toBe(false);
  });
});

describe("read-only heartbeat", () => {
  test("only non-mutating tools are offered to the model in read-only runs", () => {
    const readOnly = toolSpecs(true).map((t) => t.function.name);
    expect(readOnly).toContain("list_channels");
    expect(readOnly).toContain("read_messages");
    expect(readOnly).toContain("get_guild_info");
    expect(readOnly).toContain("list_invites");
    for (const blocked of ["send_message", "edit_channel", "delete_channel", "create_role", "remember", "recall", "kick_member", "purge_messages"]) {
      expect(readOnly).not.toContain(blocked);
    }
    expect(toolSpecs(false).map((t) => t.function.name)).toContain("edit_channel");
  });

  test("mutating calls are refused even if the model tries them in a read-only run", async () => {
    for (const [name, args] of [
      ["send_message", { content: "hi" }],
      ["delete_channel", { channel: "c2" }],
      ["recall", {}],
    ] as const) {
      const outcome = await runTool(makeCtx({ isOwner: true }), name, args, { readOnly: true });
      expect(outcome.result.ok).toBe(false);
      expect(String(outcome.result.error)).toMatch(/read-only check-up/);
      expect(outcome.pending).toBeUndefined();
    }
  });

  test("heartbeat system prompt says automatic + read-only, and the user prompt asks for a short report", () => {
    const prompt = buildSystemPrompt({
      botName: "M1",
      botId: "bot-1",
      guildName: "Eaon",
      channelName: "general",
      actorName: "heartbeat",
      actorId: "bot-1",
      isOwner: false,
      isTrusted: false,
      persona: "Run the server.",
      notes: [],
      transcript: [],
      botPermissions: ["Administrator"],
      mode: "heartbeat",
    });
    expect(prompt).toMatch(/automatic daily heartbeat/);
    expect(prompt).toMatch(/READ-ONLY heartbeat mode/);
    expect(prompt).not.toMatch(/Speaking with:/);
    const user = heartbeatUserPrompt("Eaon", "2026-12-15");
    expect(user).toMatch(/DAILY HEARTBEAT — 2026-12-15/);
    expect(user).toMatch(/READ-ONLY/);
    expect(user).toMatch(/Daily check/);
  });
});

describe("slash command registration payload", () => {
  test("agent + ask commands build and include the new automation subcommands", async () => {
    const { commandBodies } = await import("../src/discord/commands.js");
    expect(commandBodies.map((c) => c.name)).toEqual(["agent", "ask"]);
    const agent = commandBodies.find((c) => c.name === "agent") as { options?: Array<{ name: string; options?: Array<{ name: string; description: string }> }> };
    const subs = (agent.options ?? []).map((o) => o.name);
    for (const expected of ["status", "help", "persona", "attitude", "autonomy", "access", "heartbeat", "task", "watch", "stop", "trust", "pause", "resume", "reset", "usage", "claim", "channel", "autoapprove", "memberadmin"]) {
      expect(subs).toContain(expected);
    }
    // Discord hard limits: subcommand names <= 32 chars, descriptions <= 100 chars.
    for (const sub of agent.options ?? []) {
      expect(sub.name.length).toBeLessThanOrEqual(32);
      for (const opt of sub.options ?? []) {
        expect(opt.name.length).toBeLessThanOrEqual(32);
        expect(opt.description.length).toBeLessThanOrEqual(100);
      }
    }
  });
});

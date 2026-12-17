import { describe, expect, test } from "bun:test";
import { runTool } from "../src/agent/loop.js";
import { buildSystemPrompt } from "../src/agent/prompt.js";
import type { ToolContext } from "../src/discord/tools/types.js";
import { toolSpecs } from "../src/discord/tools/index.js";
import { parseSchedule } from "../src/schedule.js";
import { defaultGuildConfig } from "../src/store.js";
import { sanitizeOutgoing } from "../src/text.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

function fakeStore(tasks: any[] = [], watchers: any[] = []) {
  return {
    tasks,
    watchers,
    async addTask(_g: string, input: any) {
      const t = { ...input, id: "t_new000001", createdAt: new Date().toISOString() };
      tasks.push(t);
      return t;
    },
    async listTasks() {
      return tasks;
    },
    async findTask(_g: string, ref: string) {
      return tasks.find((t) => t.id === ref || String(t.name).toLowerCase() === ref.toLowerCase()) ?? null;
    },
    async removeTask(_g: string, id: string) {
      const i = tasks.findIndex((t) => t.id === id);
      if (i < 0) return false;
      tasks.splice(i, 1);
      return true;
    },
    async addWatcher(_g: string, input: any) {
      const w = { ...input, id: "w_new000001", createdAt: new Date().toISOString() };
      watchers.push(w);
      return w;
    },
    async listWatchers() {
      return watchers;
    },
    async findWatcher(_g: string, ref: string) {
      return watchers.find((w) => w.id === ref || String(w.name).toLowerCase() === ref.toLowerCase()) ?? null;
    },
    async removeWatcher(_g: string, id: string) {
      const i = watchers.findIndex((w) => w.id === id);
      if (i < 0) return false;
      watchers.splice(i, 1);
      return true;
    },
  };
}

function makeCtx(over: { isOwner?: boolean; isTrusted?: boolean; userId?: string; store?: any } = {}): ToolContext {
  return {
    client: { user: { id: "bot-1" } },
    guild: { ownerId: "guild-owner-1", channels: { cache: new Map<string, any>([["c1", { name: "general" }], ["222222222222222222", { id: "222222222222222222", name: "staff", isTextBased: () => true }]]) } },
    guildId: "g1",
    channel: { id: "c1" },
    channelId: "c1",
    member: { id: over.userId ?? "member-1", permissions: { has: () => false } },
    userId: over.userId ?? "member-1",
    userName: "alice",
    isOwner: over.isOwner ?? false,
    isTrusted: over.isTrusted ?? false,
    config: defaultGuildConfig("g1"),
    store: over.store ?? fakeStore(),
    logger: quiet as never,
    requestId: "r-test",
    addPending: async () => {
      throw new Error("not expected");
    },
  } as unknown as ToolContext;
}

describe("chat scheduling tools", () => {
  test("the tool list exposes scheduling + watcher tools (and read-only runs never see them)", () => {
    const names = toolSpecs(false).map((t) => t.function.name);
    for (const tool of ["schedule_task", "list_scheduled_tasks", "cancel_scheduled_task", "add_watcher", "list_watchers", "remove_watcher"]) {
      expect(names).toContain(tool);
    }
    const readOnly = toolSpecs(true).map((t) => t.function.name);
    for (const tool of ["schedule_task", "list_scheduled_tasks", "cancel_scheduled_task", "add_watcher", "list_watchers", "remove_watcher"]) {
      expect(readOnly).not.toContain(tool);
    }
  });

  test("regular members cannot schedule tasks or watchers", async () => {
    const outcome = await runTool(makeCtx(), "schedule_task", { when: "every hour", prompt: "do stuff" });
    expect(outcome.result.ok).toBe(false);
    expect(String(outcome.result.error)).toMatch(/Only the owner, trusted users, or server admins/);

    const watch = await runTool(makeCtx(), "add_watcher", { type: "keyword", match: "refund", prompt: "alert" });
    expect(watch.result.ok).toBe(false);
    expect(String(watch.result.error)).toMatch(/Only the owner, trusted users, or server admins/);
  });

  test("staff can schedule a task from chat ('every hour' → hourly interval, next run in 60 min)", async () => {
    const store = fakeStore();
    const before = Date.now();
    const outcome = await runTool(makeCtx({ isTrusted: true, store }), "schedule_task", {
      when: "every hour",
      prompt: "Continue the archive batch in #bidrag and post the next 5-year batch",
      name: "bidrag-batch",
    });
    expect(outcome.result.ok).toBe(true);
    const data = outcome.result.data as any;
    expect(data.task_id).toBe("t_new000001");
    expect(data.when).toBe("every 1h");
    expect(data.name).toBe("bidrag-batch");
    expect(store.tasks).toHaveLength(1);
    const task = store.tasks[0];
    expect(task.schedule).toEqual({ kind: "interval", intervalMinutes: 60 });
    expect(task.createdBy).toBe("member-1");
    expect(task.channelId).toBe("c1");
    expect(Date.parse(task.nextRunAt) - before).toBeGreaterThan(59 * 60_000);
    expect(Date.parse(task.nextRunAt) - before).toBeLessThan(61 * 60_000);
  });

  test("schedule_task rejects schedules it cannot read", async () => {
    const outcome = await runTool(makeCtx({ isTrusted: true }), "schedule_task", { when: "whenever you feel like it", prompt: "x" });
    expect(outcome.result.ok).toBe(false);
    expect(String(outcome.result.error)).toMatch(/Could not read the schedule/);
  });

  test("staff can add keyword / unanswered / join watchers from chat", async () => {
    const store = fakeStore();
    const keyword = await runTool(makeCtx({ isTrusted: true, store }), "add_watcher", {
      type: "keyword",
      match: "refund, chargeback",
      prompt: "Alert the staff channel about this message",
      name: "refunds",
    });
    expect(keyword.result.ok).toBe(true);
    expect((keyword.result.data as any).keywords).toEqual(["refund", "chargeback"]);
    expect(store.watchers[0].cooldownMinutes).toBe(10);

    const missing = await runTool(makeCtx({ isTrusted: true, store }), "add_watcher", { type: "keyword", prompt: "x" });
    expect(missing.result.ok).toBe(false);
    expect(String(missing.result.error)).toMatch(/need `match`/);

    const unanswered = await runTool(makeCtx({ isTrusted: true, store }), "add_watcher", {
      type: "unanswered",
      prompt: "Nudge staff about the unanswered question",
      minutes: 45,
    });
    expect(unanswered.result.ok).toBe(true);
    expect(store.watchers[1]).toMatchObject({ type: "unanswered", minutes: 45, cooldownMinutes: 60, monitorChannelId: "c1" });

    const join = await runTool(makeCtx({ isTrusted: true, store }), "add_watcher", { type: "join", prompt: "Welcome the new member" });
    expect(join.result.ok).toBe(true);
    expect(store.watchers[2]).toMatchObject({ type: "join", cooldownMinutes: 0 });
  });

  test("staff can add channel-change and periodic check watchers from chat", async () => {
    const store = fakeStore();
    const channel = await runTool(makeCtx({ isTrusted: true, store }), "add_watcher", {
      type: "channel",
      prompt: "Alert #staff when a channel is renamed or its topic changes",
      name: "channel-names",
      changes: "renamed, status",
      monitor: "222222222222222222",
    });
    expect(channel.result.ok).toBe(true);
    expect(store.watchers[0]).toMatchObject({
      type: "channel",
      monitorChannelId: "222222222222222222",
      cooldownMinutes: 5,
      channelId: "c1",
    });
    expect([...store.watchers[0].changes].sort()).toEqual(["locked", "nsfw", "renamed", "slowmode", "topic"]);
    expect((channel.result.data as any).changes).toBe("renamed, topic, slowmode, nsfw, locked");

    const general = await runTool(makeCtx({ isTrusted: true, store }), "add_watcher", {
      type: "channel",
      prompt: "Watch channel changes",
      name: "any-channel",
    });
    expect(general.result.ok).toBe(true);
    expect(store.watchers[1]).toMatchObject({ type: "channel", monitorChannelId: null, cooldownMinutes: 5, changes: ["all"] });

    const bad = await runTool(makeCtx({ isTrusted: true, store }), "add_watcher", {
      type: "channel",
      prompt: "x",
      changes: "explode",
    });
    expect(bad.result.ok).toBe(false);
    expect(String(bad.result.error)).toMatch(/Unknown change kind "explode"/);

    const check = await runTool(makeCtx({ isTrusted: true, store }), "add_watcher", {
      type: "check",
      prompt: "Check channel names and channel statuses; alert #staff about anything odd",
      every_minutes: 20,
      changes: "name, roles",
    });
    expect(check.result.ok).toBe(true);
    expect(store.watchers[2]).toMatchObject({
      type: "check",
      everyMinutes: 20,
      cooldownMinutes: 0,
      monitorChannelId: null,
      changes: ["renamed", "role"],
      channelId: "c1",
    });
    expect((check.result.data as any).every_minutes).toBe(20);
    expect((check.result.data as any).scope).toBe("the whole server");

    // Listing includes the new fields.
    const list = await runTool(makeCtx({ isTrusted: true, store }), "list_watchers", {});
    expect(list.result.ok).toBe(true);
    const listed = (list.result.data as any).watchers;
    expect(listed[2]).toMatchObject({ type: "check", changes: "renamed, role", every_minutes: 20 });
    expect(listed[0]).toMatchObject({ type: "channel", changes: "renamed, topic, slowmode, nsfw, locked" });
  });

  test("tasks can be listed, and cancelled by their creator or the owner — not by other staff", async () => {
    const store = fakeStore([
      {
        id: "t_other001",
        name: "other-task",
        prompt: "x",
        schedule: { kind: "interval", intervalMinutes: 60 },
        scheduleText: "every 1h",
        channelId: "c1",
        createdBy: "member-2",
        createdByName: "bob",
        createdAt: new Date().toISOString(),
        nextRunAt: new Date().toISOString(),
        enabled: true,
      },
    ]);
    const list = await runTool(makeCtx({ isTrusted: true, store }), "list_scheduled_tasks", {});
    expect(list.result.ok).toBe(true);
    expect((list.result.data as any).tasks[0].name).toBe("other-task");

    // Another staff member cannot cancel it…
    const denied = await runTool(makeCtx({ isTrusted: true, store, userId: "member-1" }), "cancel_scheduled_task", { task: "other-task" });
    expect(denied.result.ok).toBe(false);
    expect(String(denied.result.error)).toMatch(/only cancel tasks you created yourself/);

    // …but the owner can.
    const ok = await runTool(makeCtx({ isOwner: true, store, userId: "owner-1" }), "cancel_scheduled_task", { task: "other-task" });
    expect(ok.result.ok).toBe(true);
    expect(store.tasks).toHaveLength(0);
  });

  test("prompt tells the model it has a scheduler and must not claim otherwise", () => {
    const prompt = buildSystemPrompt({
      botName: "M1",
      botId: "bot-1",
      guildName: "Test",
      channelName: "general",
      actorName: "alice",
      actorId: "u1",
      isOwner: false,
      isTrusted: true,
      persona: "Run the server.",
      notes: [],
      transcript: [],
      botPermissions: ["ManageChannels"],
    });
    expect(prompt).toMatch(/built-in scheduler/);
    expect(prompt).toMatch(/never claim you have no timer/);
    expect(prompt).toMatch(/schedule_task/);
  });
});

describe("schedule parser word units", () => {
  const now = new Date(2026, 11, 15, 10, 30, 0);

  test("hourly / every hour → 60 minute interval", () => {
    for (const s of ["hourly", "every hour"]) {
      const p = parseSchedule(s, now);
      expect(p.schedule).toEqual({ kind: "interval", intervalMinutes: 60 });
      expect(p.nextRunAt).toBe(new Date(now.getTime() + 60 * 60_000).toISOString());
    }
  });

  test("bare daily / weekly / weekdays default to 09:00", () => {
    expect(parseSchedule("daily", now).schedule).toEqual({ kind: "daily", hour: 9, minute: 0 });
    expect(parseSchedule("weekly", now).schedule).toEqual({ kind: "weekly", weekday: 1, hour: 9, minute: 0 });
    expect(parseSchedule("weekdays", now).schedule).toEqual({ kind: "weekdays", hour: 9, minute: 0 });
  });
});

describe("outgoing text with leaked tool-call markup", () => {
  test("strips DeepSeek DSML markup instead of posting it", () => {
    const leaked = '<｜DSML｜ calls> <｜DSML｜ invoke name="list_roles"> </｜DSML｜ invoke> <｜DSML｜ invoke name="delete_channel"> <｜DSML｜ parameter name="channel" string="true">123</｜DSML｜ parameter> </｜DSML｜ invoke> </｜DSML｜ calls>';
    const out = sanitizeOutgoing(leaked);
    expect(out).not.toContain("DSML");
    expect(out).not.toContain("invoke");
    expect(out).toMatch(/garbled/);
  });

  test("keeps the text before leaked markup and leaves normal text alone", () => {
    expect(sanitizeOutgoing('Here you go: <｜DSML｜ invoke name="x">')).toBe("Here you go:");
    expect(sanitizeOutgoing("Normal reply with **markdown**.")).toBe("Normal reply with **markdown**.");
  });
});

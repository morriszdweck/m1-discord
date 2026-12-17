import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChannelType, Events, PermissionFlagsBits } from "discord.js";
import type { Llm, LlmRequest } from "../src/agent/types.js";
import { clearAllRuns } from "../src/control.js";
import type { Runtime } from "../src/runtime.js";
import { defaultGuildConfig, type ChannelState, type GuildSnapshot, type Watcher } from "../src/store.js";
import { UsageMeter } from "../src/usage.js";
import { describeChanges, filterChanges, parseChangeKinds } from "../src/watcher-rules.js";
import {
  attachWatcherEvents,
  buildChannelTrigger,
  buildCheckUserMessage,
  checkDue,
  checkIntervalMs,
  describeChannel,
  diffChannelStates,
  diffRoleStates,
  diffSnapshots,
  formatGuildDigest,
  snapshotGuild,
  tickWatchers,
} from "../src/watchers.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const dirs: string[] = [];
afterEach(() => {
  clearAllRuns();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

function makeChannel(over: {
  guild: any;
  id?: string;
  name?: string;
  type?: number;
  parent?: string | null;
  topic?: string | null;
  slowmode?: number;
  nsfw?: boolean;
  locked?: boolean;
  thread?: boolean;
}): any {
  const guild = over.guild;
  const id = over.id ?? "c-general";
  const overwrites = new Map<string, { deny: { has(bit: bigint): boolean } }>();
  if (over.locked) overwrites.set(guild.id, { deny: { has: (bit: bigint) => bit === PermissionFlagsBits.SendMessages } });
  return {
    id,
    name: over.name ?? "general",
    type: over.type ?? ChannelType.GuildText,
    guild,
    parent: over.parent ? { name: over.parent } : null,
    parentId: over.parent ? "cat-1" : null,
    topic: over.topic ?? null,
    rateLimitPerUser: over.slowmode ?? 0,
    nsfw: over.nsfw ?? false,
    permissionOverwrites: { cache: overwrites },
    isThread: () => Boolean(over.thread),
    isTextBased: () => true,
    isDMBased: () => false,
  };
}

function makeWorld() {
  const guild: any = {
    id: "g1",
    name: "Test Server",
    memberCount: 42,
    channels: { cache: new Map<string, any>() },
    roles: { cache: new Map<string, any>() },
    members: {
      me: null,
      cache: new Map(),
      fetch: async () => {
        throw new Error("no member");
      },
    },
  };
  const addChannel = (over: Partial<Parameters<typeof makeChannel>[0]> = {}) => {
    const ch = makeChannel({ ...over, guild });
    guild.channels.cache.set(ch.id, ch);
    return ch;
  };
  const addRole = (id: string, name: string, permissions: string[] = []) => {
    guild.roles.cache.set(id, { id, name, permissions: { toArray: () => permissions } });
  };
  return { guild, addChannel, addRole };
}

function makeLlm(reply = "SKIP") {
  const requests: LlmRequest[] = [];
  const llm: Llm = {
    model: "fake",
    async chat(req) {
      requests.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
      return {
        content: reply,
        toolCalls: [],
        usage: { promptTokens: 120, completionTokens: 12 },
        model: "fake",
        finishReason: "stop",
      };
    },
  };
  return { llm, requests };
}

function makeRuntime(opts: { guild: any; store: any; llm: Llm; handlers?: Map<string, Function> }): Runtime {
  const dir = mkdtempSync(join(tmpdir(), "m1-watch-"));
  dirs.push(dir);
  const usage = new UsageMeter(join(dir, "usage.json"), { limit: 0, windowMs: 3_600_000 }, quiet as never);
  const client: any = {
    user: { id: "bot-1", username: "M1" },
    guilds: { cache: new Map([[opts.guild.id, opts.guild]]) },
    ws: { ping: 1 },
  };
  if (opts.handlers) client.on = (event: string, fn: Function) => void opts.handlers!.set(event, fn);
  return {
    client,
    config: { allowedGuildIds: [], maxSteps: 5, confirmTtlSeconds: 900 },
    store: opts.store,
    llm: opts.llm,
    logger: quiet,
    dmThrottle: {},
    usage,
    stats: { turns: 0, toolCalls: 0, errors: 0, promptTokens: 0, completionTokens: 0 },
    ownerIds: new Set(["u1"]),
    startedAt: Date.now(),
  } as unknown as Runtime;
}

function makeStore(watchers: Watcher[]) {
  const patches: Array<{ id: string; patch: Partial<Watcher> }> = [];
  return {
    watchers,
    patches,
    async listWatchers() {
      return watchers;
    },
    async updateWatcher(_guildId: string, id: string, patch: Partial<Watcher>) {
      const w = watchers.find((x) => x.id === id);
      if (w) Object.assign(w, patch);
      patches.push({ id, patch });
      return w ?? null;
    },
    async getConfig() {
      return defaultGuildConfig("g1");
    },
    async listNotes() {
      return [];
    },
    async recentMessages() {
      return [];
    },
    async appendMessage() {},
    async removePending() {},
    async addPending() {
      throw new Error("not expected");
    },
  };
}

async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const start = Date.now();
  while (!check() && Date.now() - start < timeoutMs) await new Promise((r) => setTimeout(r, 10));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Change-kind filters
// ---------------------------------------------------------------------------

describe("change-kind filters", () => {
  test("parseChangeKinds defaults to all, normalizes names and expands aliases", () => {
    expect(parseChangeKinds(undefined)).toEqual(["all"]);
    expect(parseChangeKinds("")).toEqual(["all"]);
    expect(parseChangeKinds("renamed, topic")).toEqual(["renamed", "topic"]);
    expect(parseChangeKinds("name, statuses")).toEqual(["renamed", "topic", "slowmode", "nsfw", "locked"]);
    expect(parseChangeKinds("roles")).toEqual(["role"]);
    expect(parseChangeKinds("created, renamed, all")).toEqual(["all"]);
  });

  test("parseChangeKinds rejects unknown kinds with a helpful message", () => {
    expect(() => parseChangeKinds("explode")).toThrow(/Unknown change kind "explode"/);
    expect(() => parseChangeKinds("explode")).toThrow(/Valid kinds: created, deleted, renamed/);
  });

  test("filterChanges and describeChanges match the configured kinds", () => {
    const changes = [
      { kind: "renamed" as const, text: "a" },
      { kind: "topic" as const, text: "b" },
      { kind: "role" as const, text: "c" },
    ];
    expect(filterChanges(["renamed", "role"], changes).map((c) => c.text)).toEqual(["a", "c"]);
    expect(filterChanges(["all"], changes)).toHaveLength(3);
    expect(filterChanges(undefined, changes)).toHaveLength(3);
    expect(filterChanges(["nsfw"], changes)).toEqual([]);
    expect(describeChanges(["all"])).toBe("any change");
    expect(describeChanges(undefined)).toBe("any change");
    expect(describeChanges(["renamed", "topic"])).toBe("renamed, topic");
  });
});

// ---------------------------------------------------------------------------
// Channel / role descriptions and diffs
// ---------------------------------------------------------------------------

describe("channel + role state diffing", () => {
  test("describeChannel captures name, type, category and status fields", () => {
    const world = makeWorld();
    const text = world.addChannel({
      id: "c-general",
      name: "general",
      parent: "Staff",
      topic: "  Hello   world  ",
      slowmode: 30,
      nsfw: true,
      locked: true,
    });
    expect(describeChannel(text)).toEqual({
      name: "general",
      type: "text",
      parent: "Staff",
      topic: "Hello world",
      slowmode: 30,
      nsfw: true,
      locked: true,
    });

    const open = world.addChannel({ id: "c-open", name: "open" });
    expect(describeChannel(open)).toMatchObject({ parent: null, topic: null, slowmode: 0, nsfw: false, locked: false });

    const category = world.addChannel({ id: "cat-1", name: "Staff", type: ChannelType.GuildCategory });
    expect(describeChannel(category)).toEqual({
      name: "Staff",
      type: "category",
      parent: null,
      topic: null,
      slowmode: null,
      nsfw: null,
      locked: null,
    });

    // Threads, DMs and unknown types are ignored.
    expect(describeChannel(world.addChannel({ id: "t-1", name: "thread", thread: true }))).toBeNull();
    expect(describeChannel({ name: "dm", type: ChannelType.DM, isTextBased: () => true, isDMBased: () => true })).toBeNull();
    expect(describeChannel({ name: "x", type: ChannelType.GuildText, isTextBased: () => true, isDMBased: () => false })).toBeNull();
  });

  test("diffChannelStates describes renames, category moves and every status change", () => {
    const world = makeWorld();
    const prev = describeChannel(
      world.addChannel({ id: "c-general", name: "general", parent: "Staff", topic: "old topic", slowmode: 0 }),
    ) as ChannelState;
    const next = describeChannel(
      makeChannel({
        guild: world.guild,
        id: "c-general",
        name: "general-chat",
        parent: "Public",
        topic: "new topic",
        slowmode: 30,
        nsfw: true,
        locked: true,
      }),
    ) as ChannelState;

    const changes = diffChannelStates(prev, next);
    expect(changes.map((c) => c.kind)).toEqual(["renamed", "category", "topic", "slowmode", "nsfw", "locked"]);
    expect(changes[0]?.text).toBe('#general-chat: renamed "general" → "general-chat"');
    expect(changes.find((c) => c.kind === "category")?.text).toBe('#general-chat: moved from category "Staff" to category "Public"');
    expect(changes.find((c) => c.kind === "topic")?.text).toBe('#general-chat: topic changed "old topic" → "new topic"');
    expect(changes.find((c) => c.kind === "slowmode")?.text).toBe("#general-chat: slowmode changed 0s → 30s");
    expect(changes.find((c) => c.kind === "nsfw")?.text).toBe("#general-chat: marked NSFW");
    expect(changes.find((c) => c.kind === "locked")?.text).toContain("locked (@everyone can no longer send messages)");

    // Clearing a topic / moving to no category is described too.
    const cleared = diffChannelStates(next, { ...next, parent: null, topic: null, nsfw: false, locked: false });
    expect(cleared.find((c) => c.kind === "category")?.text).toContain('to no category');
    expect(cleared.find((c) => c.kind === "topic")?.text).toBe('#general-chat: topic changed "new topic" → (none)');
    expect(cleared.find((c) => c.kind === "nsfw")?.text).toBe("#general-chat: NSFW removed");
    expect(cleared.find((c) => c.kind === "locked")?.text).toContain("unlocked");

    expect(diffChannelStates(prev, prev)).toEqual([]);
  });

  test("diffRoleStates reports new, deleted, renamed roles and permission changes", () => {
    const prev = {
      g1: { name: "@everyone", permissions: ["Send Messages"] },
      "r-mod": { name: "Mods", permissions: ["Kick Members", "Manage Messages"] },
      "r-old": { name: "Old", permissions: [] },
    };
    const next = {
      g1: { name: "@everyone", permissions: ["Manage Channels", "Send Messages"] },
      "r-mod": { name: "Moderators", permissions: ["Kick Members", "Administrator"] },
      "r-new": { name: "Helpers", permissions: ["View Channels"] },
    };
    const changes = diffRoleStates(prev, next, "g1");
    const texts = changes.map((c) => c.text);
    expect(changes.every((c) => c.kind === "role")).toBe(true);
    expect(texts).toContain("@everyone: permissions gained Manage Channels");
    expect(texts).toContain('@Moderators: renamed "Mods" → "Moderators"');
    expect(texts).toContain("@Moderators: permissions gained Administrator; lost Manage Messages");
    expect(texts).toContain("new role @Helpers — permissions: View Channels");
    expect(texts).toContain("role deleted: @Old");
  });

  test("diffSnapshots combines channel created/deleted/changed and role changes", () => {
    const world = makeWorld();
    world.addRole("g1", "@everyone");
    world.addRole("r-mod", "Mods", ["Kick Members"]);
    world.addChannel({ id: "c-general", name: "general", parent: "Staff", topic: "hi", slowmode: 0 });
    world.addChannel({ id: "c-old", name: "old" });
    const prev = snapshotGuild(world.guild);

    world.guild.channels.cache.delete("c-old");
    world.guild.channels.cache.set(
      "c-general",
      makeChannel({ guild: world.guild, id: "c-general", name: "general-chat", parent: "Staff", topic: "new", slowmode: 10 }),
    );
    world.addChannel({ id: "c-events", name: "events", parent: "Staff" });
    world.guild.roles.cache.set("r-mod", { id: "r-mod", name: "Mods", permissions: { toArray: () => ["Kick Members", "Administrator"] } });
    const next = snapshotGuild(world.guild);

    const changes = diffSnapshots(prev, next, "g1");
    const kinds = changes.map((c) => c.kind);
    expect(kinds).toContain("created");
    expect(kinds).toContain("deleted");
    expect(kinds).toContain("renamed");
    expect(kinds).toContain("topic");
    expect(kinds).toContain("slowmode");
    expect(kinds).toContain("role");
    const texts = changes.map((c) => c.text);
    expect(texts).toContain("new channel #events (text · category Staff)");
    expect(texts).toContain("channel deleted: #old (text)");
    expect(texts).toContain('#general-chat: renamed "general" → "general-chat"');
    expect(texts).toContain("@Mods: permissions gained Administrator");
  });
});

// ---------------------------------------------------------------------------
// Snapshot + digest + check messages
// ---------------------------------------------------------------------------

describe("guild snapshots and check messages", () => {
  test("snapshotGuild scopes to one channel (and drops roles) when asked", () => {
    const world = makeWorld();
    world.addRole("g1", "@everyone");
    world.addRole("r-mod", "Mods", ["Kick Members"]);
    world.addChannel({ id: "c-one", name: "one" });
    world.addChannel({ id: "c-two", name: "two" });
    const all = snapshotGuild(world.guild);
    expect(Object.keys(all.channels).sort()).toEqual(["c-one", "c-two"]);
    expect(Object.keys(all.roles).sort()).toEqual(["g1", "r-mod"]);
    const one = snapshotGuild(world.guild, "c-one");
    expect(Object.keys(one.channels)).toEqual(["c-one"]);
    expect(one.roles).toEqual({});
  });

  test("formatGuildDigest lists channels with their status, roles and member count", () => {
    const world = makeWorld();
    world.addRole("g1", "@everyone");
    world.addRole("r-mod", "Mods", ["Kick Members"]);
    world.addChannel({ id: "cat-1", name: "Staff", type: ChannelType.GuildCategory });
    world.addChannel({ id: "c-general", name: "general", parent: "Staff", topic: "Chat here", slowmode: 10 });
    world.addChannel({ id: "c-rules", name: "rules", parent: "Staff", type: ChannelType.GuildAnnouncement, locked: true, nsfw: true });
    const digest = formatGuildDigest(world.guild, snapshotGuild(world.guild));
    expect(digest).toContain("Server state — Test Server (channels: 3, roles: 2, members: 42)");
    expect(digest).toContain("• Staff — category");
    expect(digest).toContain('• #general — text · category Staff · slowmode 10s · topic: "Chat here"');
    expect(digest).toContain("• #rules — announcement · category Staff · locked · NSFW");
    expect(digest).toContain("Roles (2): @everyone, @Mods");
    // Categories sort before other channels.
    expect(digest.indexOf("• Staff — category")).toBeLessThan(digest.indexOf("• #general"));
  });

  test("formatGuildDigest caps very long channel lists", () => {
    const world = makeWorld();
    for (let i = 0; i < 65; i++) world.addChannel({ id: `c-${i}`, name: `channel-${String(i).padStart(2, "0")}` });
    const digest = formatGuildDigest(world.guild, snapshotGuild(world.guild));
    expect(digest).toContain("channels: 65");
    expect(digest).toContain("… and 5 more channels");
  });

  test("checkIntervalMs / checkDue use everyMinutes (default 15, clamped)", () => {
    const now = new Date("2026-12-17T12:00:00Z");
    expect(checkIntervalMs({})).toBe(15 * 60_000);
    expect(checkIntervalMs({ everyMinutes: 5 })).toBe(5 * 60_000);
    expect(checkIntervalMs({ everyMinutes: 99999 })).toBe(1440 * 60_000);
    expect(checkIntervalMs({ everyMinutes: 0 })).toBe(60_000);

    expect(checkDue({ everyMinutes: 15 }, now)).toBe(true);
    const recent = new Date(now.getTime() - 14 * 60_000).toISOString();
    const due = new Date(now.getTime() - 15 * 60_000).toISOString();
    expect(checkDue({ everyMinutes: 15, lastCheckAt: recent }, now)).toBe(false);
    expect(checkDue({ everyMinutes: 15, lastCheckAt: due }, now)).toBe(true);
    expect(checkDue({ everyMinutes: 5, lastCheckAt: due }, now)).toBe(true);
    expect(checkDue({ lastCheckAt: "not a date" }, now)).toBe(true);
  });

  test("buildCheckUserMessage includes first-check context, the digest and the instruction", () => {
    const world = makeWorld();
    world.addRole("g1", "@everyone");
    world.addRole("r-mod", "Mods", ["Kick Members"]);
    world.addChannel({ id: "c-staff", name: "staff" });
    world.addChannel({ id: "c-general", name: "general", parent: "Staff", topic: "hi" });
    const current = snapshotGuild(world.guild);
    const watcher: Watcher = {
      id: "w_check",
      name: "channel-check",
      type: "check",
      prompt: "Check channel names and channel statuses; alert #staff about anything odd.",
      channelId: "c-staff",
      everyMinutes: 20,
      changes: ["all"],
      cooldownMinutes: 0,
      createdBy: "u1",
      createdAt: new Date("2026-12-17T11:00:00Z").toISOString(),
      enabled: true,
    };
    const now = new Date("2026-12-17T12:00:00Z");
    const first = buildCheckUserMessage(world.guild, watcher, undefined, current, [], now);
    expect(first).toContain('[WATCHER TRIGGERED — "channel-check" (periodic check, every 20m)]');
    expect(first).toContain("automatic periodic check-up");
    expect(first).toContain("First check-up");
    expect(first).toContain("Server state — Test Server (channels: 2, roles: 2, members: 42)");
    expect(first).toContain("• #general — text · category Staff · topic: \"hi\"");
    expect(first).toContain("Standing instruction for this watcher:");
    expect(first).toContain("Check channel names and channel statuses; alert #staff about anything odd.");
    expect(first).toContain("Reply with the message to post in <#c-staff>, or reply with exactly SKIP");

    // Second run: diffs since the last check are listed.
    const checkedAt = new Date("2026-12-17T11:45:00Z").toISOString();
    const prev: GuildSnapshot = current;
    const next: GuildSnapshot = {
      ...current,
      channels: { ...current.channels, "c-general": { ...current.channels["c-general"]!, name: "general-chat" } },
    };
    const changes = filterChanges(watcher.changes, diffSnapshots(prev, next, "g1"));
    const second = buildCheckUserMessage(world.guild, { ...watcher, lastCheckAt: checkedAt }, prev, next, changes, now);
    expect(second).toContain("Changes since the last check (2026-12-17 11:45 UTC):");
    expect(second).toContain('• #general-chat: renamed "general" → "general-chat"');
    expect(second).toContain("• #general-chat — text · category Staff · topic: \"hi\"");

    const quietRun = buildCheckUserMessage(world.guild, { ...watcher, lastCheckAt: checkedAt }, prev, prev, [], now);
    expect(quietRun).toContain("No tracked changes since the last check (2026-12-17 11:45 UTC).");

    const manual = buildCheckUserMessage(world.guild, watcher, prev, next, changes, now, { manual: true });
    expect(manual).toContain("[WATCHER TEST RUN");
    expect(manual).toContain("manual test run");
  });

  test("buildChannelTrigger renders the change list and channel link", () => {
    const world = makeWorld();
    const state = describeChannel(world.addChannel({ id: "c-general", name: "general", parent: "Staff" }))!;
    const live = buildChannelTrigger(world.guild, "c-general", [{ kind: "renamed", text: '#general: renamed "g" → "general"' }], state);
    expect(live).toContain("Channel change detected in Test Server:");
    expect(live).toContain('• #general: renamed "g" → "general"');
    expect(live).toContain("Channel: #general (text · category Staff) — <#c-general>");
    expect(live).toContain("Link: https://discord.com/channels/g1/c-general");
    const gone = buildChannelTrigger(world.guild, "c-general", [{ kind: "deleted", text: "channel deleted: #general (text · category Staff)" }], state, true);
    expect(gone).not.toContain("Link:");
  });
});

// ---------------------------------------------------------------------------
// End-to-end watcher runs (fake Discord)
// ---------------------------------------------------------------------------

describe("check watcher tick", () => {
  test("runs when due, sends snapshot + diff, saves snapshot/lastCheckAt, then waits for the interval", async () => {
    const world = makeWorld();
    world.addRole("g1", "@everyone");
    world.addChannel({ id: "c-staff", name: "staff" });
    world.addChannel({ id: "c-general", name: "general", parent: "Staff", topic: "hi" });
    const watcher: Watcher = {
      id: "w_check_tick",
      name: "channel-check",
      type: "check",
      prompt: "Check channel names and channel statuses; alert #staff about anything odd.",
      channelId: "c-staff",
      monitorChannelId: null,
      changes: ["all"],
      everyMinutes: 15,
      cooldownMinutes: 0,
      createdBy: "u1",
      createdAt: new Date("2026-12-17T11:00:00Z").toISOString(),
      enabled: true,
    };
    const store = makeStore([watcher]);
    const { llm, requests } = makeLlm("SKIP");
    const runtime = makeRuntime({ guild: world.guild, store, llm });
    const t0 = new Date("2026-12-17T12:00:00Z");

    const firedFirst = await tickWatchers(runtime, t0);
    expect(firedFirst).toEqual(["w_check_tick"]);
    expect(requests).toHaveLength(1);
    const firstPrompt = requests[0]!.messages.find((m) => m.role === "user")?.content ?? "";
    expect(firstPrompt).toContain("First check-up");
    expect(firstPrompt).toContain("• #general — text · category Staff · topic: \"hi\"");
    expect(watcher.lastCheckAt).toBe(t0.toISOString());
    expect(watcher.snapshot?.channels["c-general"]).toMatchObject({ name: "general", topic: "hi" });
    expect(watcher.snapshot?.roles["g1"]).toMatchObject({ name: "@everyone" });

    // Not due again until 15 minutes have passed.
    const firedEarly = await tickWatchers(runtime, new Date(t0.getTime() + 5 * 60_000));
    expect(firedEarly).toEqual([]);
    expect(requests).toHaveLength(1);

    // Rename + retopic #general; the next due tick reports the diff and refreshes the snapshot.
    world.guild.channels.cache.set(
      "c-general",
      makeChannel({ guild: world.guild, id: "c-general", name: "general-chat", parent: "Staff", topic: "new topic" }),
    );
    const t1 = new Date(t0.getTime() + 16 * 60_000);
    const firedSecond = await tickWatchers(runtime, t1);
    expect(firedSecond).toEqual(["w_check_tick"]);
    expect(requests).toHaveLength(2);
    const secondPrompt = requests[1]!.messages.find((m) => m.role === "user")?.content ?? "";
    expect(secondPrompt).toContain("Changes since the last check (2026-12-17 12:00 UTC):");
    expect(secondPrompt).toContain('• #general-chat: renamed "general" → "general-chat"');
    expect(secondPrompt).toContain('• #general-chat: topic changed "hi" → "new topic"');
    expect(watcher.lastCheckAt).toBe(t1.toISOString());
    expect(watcher.snapshot?.channels["c-general"]).toMatchObject({ name: "general-chat", topic: "new topic" });
  });

  test("a disabled check watcher never runs", async () => {
    const world = makeWorld();
    world.addChannel({ id: "c-staff", name: "staff" });
    const watcher: Watcher = {
      id: "w_check_off",
      name: "off",
      type: "check",
      prompt: "Check things",
      channelId: "c-staff",
      everyMinutes: 15,
      cooldownMinutes: 0,
      createdBy: "u1",
      createdAt: new Date().toISOString(),
      enabled: false,
    };
    const store = makeStore([watcher]);
    const { llm, requests } = makeLlm("SKIP");
    const runtime = makeRuntime({ guild: world.guild, store, llm });
    expect(await tickWatchers(runtime, new Date())).toEqual([]);
    expect(requests).toHaveLength(0);
  });
});

describe("channel watcher events", () => {
  test("fires on matching channel updates and ignores filtered-out changes", async () => {
    const world = makeWorld();
    world.addChannel({ id: "c-staff", name: "staff" });
    const watcher: Watcher = {
      id: "w_channel_events",
      name: "name-watch",
      type: "channel",
      prompt: "Tell #staff about channel renames.",
      channelId: "c-staff",
      monitorChannelId: null,
      changes: ["renamed"],
      cooldownMinutes: 0,
      createdBy: "u1",
      createdAt: new Date().toISOString(),
      enabled: true,
    };
    const store = makeStore([watcher]);
    const handlers = new Map<string, Function>();
    const { llm, requests } = makeLlm("SKIP");
    const runtime = makeRuntime({ guild: world.guild, store, llm, handlers });
    attachWatcherEvents(runtime);
    expect([...handlers.keys()].sort()).toEqual(
      [Events.GuildMemberAdd, Events.ChannelCreate, Events.ChannelUpdate, Events.ChannelDelete].sort(),
    );

    // A rename + topic change: only the rename is in the watcher's filter.
    const oldCh = makeChannel({ guild: world.guild, id: "c-general", name: "general", topic: "old" });
    const newCh = makeChannel({ guild: world.guild, id: "c-general", name: "general-chat", topic: "new" });
    handlers.get(Events.ChannelUpdate)!(oldCh, newCh);
    await waitFor(() => requests.length === 1);
    expect(requests).toHaveLength(1);
    const prompt = requests[0]!.messages.find((m) => m.role === "user")?.content ?? "";
    expect(prompt).toContain('[WATCHER TRIGGERED — "name-watch" (channel)]');
    expect(prompt).toContain('• #general-chat: renamed "general" → "general-chat"');
    expect(prompt).not.toContain("topic changed");
    expect(prompt).toContain("Tell #staff about channel renames.");

    // A topic-only change is filtered out: no new run.
    const oldCh2 = makeChannel({ guild: world.guild, id: "c-general", name: "general-chat", topic: "new" });
    const newCh2 = makeChannel({ guild: world.guild, id: "c-general", name: "general-chat", topic: "newer" });
    await sleep(30);
    handlers.get(Events.ChannelUpdate)!(oldCh2, newCh2);
    await sleep(60);
    expect(requests).toHaveLength(1);

    // Channel creation with the filter switched to "all".
    watcher.changes = ["all"];
    handlers.get(Events.ChannelCreate)!(makeChannel({ guild: world.guild, id: "c-events", name: "events", parent: "Staff" }));
    await waitFor(() => requests.length === 2);
    const createPrompt = requests[1]?.messages.find((m) => m.role === "user")?.content ?? "";
    expect(createPrompt).toContain("• new channel #events (text · category Staff)");
    expect(createPrompt).toContain("<#c-events>");
  });
});

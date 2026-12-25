import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { Events } from "discord.js";
import { attachCommands, registerCommands } from "../src/discord/commands.js";
import { attachRouter } from "../src/discord/router.js";
import {
  activeGuildCount,
  isExcludedGuild,
  isExcludedGuildName,
  leaveExcludedGuild,
  leaveExcludedGuilds,
  markExcludedGuild,
  normalizeGuildName,
  watchExcludedGuilds,
  type ExcludedGuildPolicy,
} from "../src/guild-filter.js";
import { runHeartbeat, tickHeartbeat } from "../src/heartbeat.js";
import { presenceName } from "../src/presence.js";
import { defaultGuildConfig } from "../src/store.js";
import { runScheduledTask, tickTasks } from "../src/tasks.js";
import {
  evaluateMessageWatchers,
  handleMemberJoin,
  runWatcherManually,
  tickWatchers,
  triggerWatcher,
} from "../src/watchers.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const EXCLUDED = "Excluded Server";
const NAMES = [EXCLUDED];
const PERSISTED_ID = "123456789012345678";

function makeGuild(id: string, name: string, extra: Record<string, unknown> = {}) {
  return { id, name, ...extra };
}

function makePolicy(over: { names?: string[]; ids?: string[]; persistId?: (id: string) => Promise<unknown> } = {}): ExcludedGuildPolicy & {
  ids: Set<string>;
  persisted: string[];
} {
  const persisted: string[] = [];
  return {
    names: over.names ?? NAMES,
    ids: new Set(over.ids ?? []),
    persisted,
    persistId: async (id: string) => {
      persisted.push(id);
      if (over.persistId) await over.persistId(id);
    },
    logger: quiet as never,
  };
}

function makeRuntime(
  guilds: Array<{ id: string; name: string }>,
  excluded: string[] = NAMES,
  excludedIds: string[] = [],
) {
  const calls: string[] = [];
  const store = {
    calls,
    async getConfig(guildId: string) {
      calls.push(`getConfig:${guildId}`);
      return defaultGuildConfig(guildId);
    },
    async listTasks(guildId: string) {
      calls.push(`listTasks:${guildId}`);
      return [];
    },
    async listWatchers(guildId: string) {
      calls.push(`listWatchers:${guildId}`);
      return [];
    },
    async updateTask() {
      throw new Error("updateTask should not be called");
    },
    async updateWatcher() {
      throw new Error("updateWatcher should not be called");
    },
    async patchConfig() {
      throw new Error("patchConfig should not be called");
    },
  };
  const runtime = {
    client: {
      guilds: { cache: new Map(guilds.map((g) => [g.id, g])) },
      user: { id: "bot-1", username: "M1" },
    },
    config: { excludedGuildNames: excluded, allowedGuildIds: [], confirmTtlSeconds: 900, autoCompactTokens: 0 },
    excludedGuildIds: new Set(excludedIds),
    store,
    logger: quiet,
    ownerIds: new Set<string>(),
    stats: { turns: 0, toolCalls: 0, errors: 0, promptTokens: 0, completionTokens: 0 },
  };
  return { runtime, calls };
}

describe("excluded guild matching", () => {
  test("matches case, spacing, punctuation, zero-width characters and compatibility forms", () => {
    for (const name of [
      EXCLUDED,
      EXCLUDED.toLowerCase(),
      `  ${EXCLUDED.toUpperCase()}  `,
      `${EXCLUDED}!`,
      "Excluded\u200b\u200d Server",
      "Ｅｘｃｌｕｄｅｄ Ｓｅｒｖｅｒ",
      "Excluded---Server",
    ]) {
      expect(isExcludedGuildName(name, NAMES)).toBe(true);
      expect(isExcludedGuild({ name }, NAMES)).toBe(true);
    }
    for (const name of [`${EXCLUDED} 2`, `Not ${EXCLUDED}`, "Other Server", "", null, undefined]) {
      expect(isExcludedGuildName(name, NAMES)).toBe(false);
    }
    expect(isExcludedGuildName(EXCLUDED, [])).toBe(false);
    expect(isExcludedGuildName(EXCLUDED, undefined)).toBe(false);
    expect(isExcludedGuild(null, NAMES)).toBe(false);
    expect(normalizeGuildName("  Excluded--Server! ")).toBe("excludedserver");
  });

  test("recorded IDs exclude a guild no matter what it is renamed to, even with no configured names", () => {
    const ids = new Set([PERSISTED_ID]);
    expect(isExcludedGuild({ id: PERSISTED_ID, name: EXCLUDED }, [], ids)).toBe(true);
    expect(isExcludedGuild({ id: PERSISTED_ID, name: "Totally New Name" }, [], ids)).toBe(true);
    expect(isExcludedGuild({ id: PERSISTED_ID, name: "Totally New Name" }, NAMES)).toBe(false); // without IDs it is just a normal name
    expect(isExcludedGuild({ id: "999999999999999999", name: "Totally New Name" }, [], ids)).toBe(false);
    expect(isExcludedGuild({ id: PERSISTED_ID, name: "Totally New Name" }, [], undefined)).toBe(false);
  });

  test("activeGuildCount ignores guilds excluded by name or recorded ID", () => {
    const guilds = [
      { id: "1", name: "Alpha" },
      { id: "2", name: EXCLUDED },
      { id: "3", name: "Beta" },
      { id: "4", name: `${EXCLUDED}!` },
      { id: PERSISTED_ID, name: "Renamed Friendly Server" },
    ];
    expect(activeGuildCount(guilds, NAMES)).toBe(3);
    expect(activeGuildCount(guilds, NAMES, new Set([PERSISTED_ID]))).toBe(2);
    expect(activeGuildCount(guilds, [], new Set([PERSISTED_ID]))).toBe(4);
    expect(activeGuildCount(guilds, [])).toBe(5);
  });
});

describe("auto-leave and permanent guild IDs", () => {
  test("markExcludedGuild records a name match once; the ID then stays excluded after a rename", async () => {
    const policy = makePolicy();
    expect(await markExcludedGuild({ id: PERSISTED_ID, name: "Normal Server" }, policy)).toBe(false);
    expect(policy.persisted).toEqual([]);

    expect(await markExcludedGuild({ id: PERSISTED_ID, name: `${EXCLUDED}!` }, policy)).toBe(true);
    expect(policy.ids.has(PERSISTED_ID)).toBe(true);
    expect(policy.persisted).toEqual([PERSISTED_ID]);

    // Same guild under a completely different name: still excluded, no duplicate persistence.
    expect(await markExcludedGuild({ id: PERSISTED_ID, name: "Totally Different" }, policy)).toBe(true);
    expect(policy.persisted).toEqual([PERSISTED_ID]);
    expect(isExcludedGuild({ id: PERSISTED_ID, name: "Totally Different" }, policy.names, policy.ids)).toBe(true);
  });

  test("persistence failure still blocks in memory and logs only the guild id", async () => {
    const warnings: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
    const policy: ExcludedGuildPolicy = {
      names: NAMES,
      ids: new Set(),
      persistId: async () => {
        throw new Error("disk full");
      },
      logger: {
        ...quiet,
        warn(msg: string, meta?: Record<string, unknown>) {
          warnings.push({ msg, meta });
        },
      } as never,
    };
    expect(await markExcludedGuild({ id: PERSISTED_ID, name: EXCLUDED }, policy)).toBe(true);
    expect(policy.ids.has(PERSISTED_ID)).toBe(true);
    expect(warnings.map((w) => w.msg)).toEqual(["could not record excluded server"]);
    expect(warnings[0]?.meta).toEqual({ guildId: PERSISTED_ID, err: "disk full" });
    expect(JSON.stringify(warnings)).not.toContain(EXCLUDED);
  });

  test("leaveExcludedGuilds leaves name matches and renamed persisted-ID matches, recording new IDs", async () => {
    const left: string[] = [];
    const logs: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
    const policy = makePolicy({ ids: [PERSISTED_ID] });
    policy.logger = {
      ...quiet,
      info(msg: string, meta?: Record<string, unknown>) {
        logs.push({ msg, meta });
      },
    } as never;
    const guilds = [
      makeGuild("111111111111111111", EXCLUDED, { leave: async () => left.push("111111111111111111") }),
      makeGuild("222222222222222222", "Normal Server", { leave: async () => left.push("222222222222222222") }),
      makeGuild("333333333333333333", `${EXCLUDED}!`, { leave: async () => left.push("333333333333333333") }),
      makeGuild(PERSISTED_ID, "Renamed Long Ago", { leave: async () => left.push(PERSISTED_ID) }),
    ];
    const client = { guilds: { cache: new Map(guilds.map((g) => [g.id, g])) } };
    const result = await leaveExcludedGuilds(client as never, policy);
    expect(result).toEqual(["111111111111111111", "333333333333333333", PERSISTED_ID]);
    expect(left).toEqual(["111111111111111111", "333333333333333333", PERSISTED_ID]);
    expect(policy.persisted).toEqual(["111111111111111111", "333333333333333333"]);
    expect(logs.map((l) => l.msg)).toEqual(["left excluded server", "left excluded server", "left excluded server"]);
    expect(logs.map((l) => l.meta?.guildId)).toEqual(["111111111111111111", "333333333333333333", PERSISTED_ID]);
    expect(JSON.stringify(logs)).not.toContain(EXCLUDED);
  });

  test("leave failure is swallowed and only the guild id is logged", async () => {
    const logs: string[] = [];
    const logger = {
      ...quiet,
      warn(msg: string) {
        logs.push(msg);
      },
    };
    const guild = makeGuild(PERSISTED_ID, EXCLUDED, {
      leave: async () => {
        throw new Error("Missing Access");
      },
    });
    expect(await leaveExcludedGuild(guild as never, logger as never)).toBe(false);
    expect(logs).toEqual(["could not leave excluded server"]);
  });

  test("watchExcludedGuilds leaves on join/rename by name, and on re-join/rename of a persisted ID", async () => {
    const emitter = new EventEmitter();
    const left: string[] = [];
    const policy = makePolicy({ ids: [PERSISTED_ID] });
    watchExcludedGuilds(emitter as never, policy);

    // Joined under an excluded name -> ID recorded, then left.
    const joinedId = "444444444444444444";
    emitter.emit(Events.GuildCreate, makeGuild(joinedId, "Excluded Server", { leave: async () => left.push(joinedId) }));
    // Joined under a normal name -> untouched.
    const normalId = "555555555555555555";
    emitter.emit(Events.GuildCreate, makeGuild(normalId, "Nice Server", { leave: async () => left.push(normalId) }));
    // Renamed into an excluded name -> ID recorded, then left.
    const renamedId = "666666666666666666";
    emitter.emit(
      Events.GuildUpdate,
      makeGuild(renamedId, "Old Name"),
      makeGuild(renamedId, "Excluded--Server", { leave: async () => left.push(renamedId) }),
    );
    // Previously recorded ID, independently renamed, re-joins under a normal name -> still left.
    emitter.emit(Events.GuildCreate, makeGuild(PERSISTED_ID, "Innocent New Name", { leave: async () => left.push(PERSISTED_ID) }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Previously recorded ID updates under a normal name while M1 is somehow still there -> still left.
    emitter.emit(
      Events.GuildUpdate,
      makeGuild(PERSISTED_ID, "Older Name"),
      makeGuild(PERSISTED_ID, "Innocent New Name", { leave: async () => left.push(PERSISTED_ID) }),
    );

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([...left].sort()).toEqual([joinedId, renamedId, PERSISTED_ID, PERSISTED_ID].sort());
    expect(left.filter((id) => id === PERSISTED_ID)).toHaveLength(2);
    expect(policy.ids.has(joinedId)).toBe(true);
    expect(policy.ids.has(renamedId)).toBe(true);
    expect(policy.ids.has(normalId)).toBe(false);
    expect(policy.persisted).toEqual([joinedId, renamedId]);

    // No names and no IDs: no listeners are attached at all.
    const untouched = new EventEmitter();
    const before = untouched.listenerCount(Events.GuildCreate) + untouched.listenerCount(Events.GuildUpdate);
    watchExcludedGuilds(untouched as never, makePolicy({ names: [], ids: [] }));
    expect(untouched.listenerCount(Events.GuildCreate) + untouched.listenerCount(Events.GuildUpdate)).toBe(before);

    // Persisted IDs alone still attach listeners (handle join/rename after names are cleared).
    const idsOnly = new EventEmitter();
    watchExcludedGuilds(idsOnly as never, makePolicy({ names: [], ids: [PERSISTED_ID] }));
    expect(idsOnly.listenerCount(Events.GuildCreate)).toBe(1);
    expect(idsOnly.listenerCount(Events.GuildUpdate)).toBe(1);
  });
});

describe("excluded servers never reply or run work", () => {
  test("messages are ignored by name and by renamed permanent ID before storage, watchers, or any reply", async () => {
    const handlers: Array<(message: unknown) => void> = [];
    let storeTouched = 0;
    const runtime = {
      client: {
        user: { id: "bot-1", username: "M1" },
        on(event: string, fn: (message: unknown) => void) {
          if (event === Events.MessageCreate) handlers.push(fn);
        },
      },
      config: { excludedGuildNames: NAMES },
      excludedGuildIds: new Set([PERSISTED_ID]),
      logger: quiet,
      store: {
        async appendMessage() {
          storeTouched += 1;
        },
        async getConfig() {
          storeTouched += 1;
          throw new Error("should not be reached");
        },
      },
    };
    attachRouter(runtime as never);
    expect(handlers).toHaveLength(1);
    const base = { id: "m1", author: { bot: false }, system: false, attachments: new Map() };
    await handlers[0]!({ ...base, id: "m1", guild: { id: "111111111111111111", name: EXCLUDED } });
    await handlers[0]!({ ...base, id: "m2", guild: { id: PERSISTED_ID, name: "Completely Renamed Server" } });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(storeTouched).toBe(0);
  });

  test("slash commands are ignored by name and by renamed permanent ID, and not registered in either", async () => {
    const listeners = new Map<string, (interaction: unknown) => void>();
    const setCalls = { excluded: 0, renamed: 0, normal: 0 };
    const runtime = {
      client: {
        on(event: string, fn: (interaction: unknown) => void) {
          listeners.set(event, fn);
        },
        application: { commands: { set: async () => undefined } },
        guilds: {
          cache: new Map([
            [
              "111111111111111111",
              {
                id: "111111111111111111",
                name: EXCLUDED,
                commands: {
                  set: async () => {
                    setCalls.excluded += 1;
                  },
                },
              },
            ],
            [
              PERSISTED_ID,
              {
                id: PERSISTED_ID,
                name: "Renamed Long Ago",
                commands: {
                  set: async () => {
                    setCalls.renamed += 1;
                  },
                },
              },
            ],
            [
              "222222222222222222",
              {
                id: "222222222222222222",
                name: "Normal Server",
                commands: {
                  set: async () => {
                    setCalls.normal += 1;
                  },
                },
              },
            ],
          ]),
        },
      },
      config: { excludedGuildNames: NAMES },
      excludedGuildIds: new Set([PERSISTED_ID]),
      logger: quiet,
    };

    attachCommands(runtime as never);
    const handler = listeners.get(Events.InteractionCreate);
    expect(handler).toBeFunction();

    const makeInteraction = (guild: { id: string; name: string }) => {
      let touched = 0;
      const interaction = {
        guild,
        get isChatInputCommand() {
          touched += 1;
          return true;
        },
        get options() {
          touched += 1;
          return { getSubcommand: () => "status", getString: () => "hi" };
        },
        reply: async () => {
          touched += 1;
        },
        deferReply: async () => {
          touched += 1;
        },
      };
      return { interaction, touched: () => touched };
    };

    const byName = makeInteraction({ id: "111111111111111111", name: EXCLUDED });
    handler!(byName.interaction);
    const byId = makeInteraction({ id: PERSISTED_ID, name: "Renamed Long Ago" });
    handler!(byId.interaction);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(byName.touched()).toBe(0);
    expect(byId.touched()).toBe(0);

    await registerCommands(runtime as never);
    expect(setCalls).toEqual({ excluded: 0, renamed: 0, normal: 1 });
  });

  test("scheduler ticks skip excluded guilds by name and by renamed permanent ID, and still process normal guilds", async () => {
    const byName = makeGuild("111111111111111111", EXCLUDED);
    const renamedPersisted = makeGuild(PERSISTED_ID, "Completely Renamed Server");
    const normalGuild = makeGuild("222222222222222222", "Normal Server");
    const { runtime, calls } = makeRuntime(
      [byName as never, renamedPersisted as never, normalGuild as never],
      NAMES,
      [PERSISTED_ID],
    );

    expect(await tickHeartbeat(runtime as never, new Date())).toEqual([]);
    expect(await tickTasks(runtime as never, new Date())).toEqual([]);
    expect(await tickWatchers(runtime as never, new Date())).toEqual([]);

    expect(calls.some((c) => c.includes("111111111111111111"))).toBe(false);
    expect(calls.some((c) => c.includes(PERSISTED_ID))).toBe(false);
    expect(calls).toContain("getConfig:222222222222222222");
    expect(calls).toContain("listTasks:222222222222222222");
    expect(calls).toContain("listWatchers:222222222222222222");
  });

  test("direct heartbeat, task, and watcher entry points refuse a renamed ID-excluded guild without touching storage", async () => {
    const renamedGuild = makeGuild(PERSISTED_ID, "Completely Renamed Server") as never;
    const { runtime, calls } = makeRuntime([renamedGuild as never], [], [PERSISTED_ID]);

    expect(await runHeartbeat(runtime as never, renamedGuild)).toEqual({
      ran: false,
      guildId: PERSISTED_ID,
      reason: "skipped",
    });

    const fakeTask = {
      id: "t1",
      guildId: PERSISTED_ID,
      name: "Test task",
      prompt: "do something",
      schedule: { kind: "interval", intervalMinutes: 60 },
      scheduleText: "every 1h",
      channelId: "c1",
      createdBy: "u1",
      createdAt: new Date().toISOString(),
      nextRunAt: new Date().toISOString(),
      enabled: true,
      oneOff: false,
    } as never;
    expect(await runScheduledTask(runtime as never, renamedGuild, fakeTask)).toEqual({
      ran: false,
      status: "skipped",
    });

    const fakeWatcher = {
      id: "w1",
      guildId: PERSISTED_ID,
      name: "Test watcher",
      type: "keyword",
      enabled: true,
      prompt: "say hi",
      createdAt: new Date().toISOString(),
      keywords: ["hi"],
    } as never;
    expect(await triggerWatcher(runtime as never, renamedGuild, fakeWatcher, "hello")).toBe(false);
    expect(await runWatcherManually(runtime as never, renamedGuild, fakeWatcher, "owner")).toBe(false);
    await evaluateMessageWatchers(runtime as never, renamedGuild, { content: "hi" } as never);
    await handleMemberJoin(runtime as never, {
      guild: renamedGuild,
      user: { bot: false, username: "newbie", id: "u2", createdAt: new Date().toISOString() },
    } as never);

    expect(calls).toEqual([]);
  });

  test("idle presence counts only guilds that are not excluded by name or recorded ID", () => {
    const runtime = {
      client: {
        guilds: {
          cache: new Map([
            ["1", { id: "1", name: "Alpha" }],
            ["2", { id: "2", name: EXCLUDED }],
            ["3", { id: "3", name: "Beta" }],
            [PERSISTED_ID, { id: PERSISTED_ID, name: "Renamed Friendly" }],
          ]),
        },
      },
      config: { excludedGuildNames: NAMES },
      excludedGuildIds: new Set([PERSISTED_ID]),
    };
    expect(presenceName(runtime as never)).toBe("over 2 servers");
  });
});

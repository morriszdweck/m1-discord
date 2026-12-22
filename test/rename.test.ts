import { describe, expect, test } from "bun:test";
import { PermissionFlagsBits } from "discord.js";
import { runTool } from "../src/agent/loop.js";
import type { ToolContext } from "../src/discord/tools/types.js";
import { defaultGuildConfig } from "../src/store.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

function makeCtx(
  opts: {
    isOwner?: boolean;
    isTrusted?: boolean;
    canRename?: boolean;
    noMe?: boolean;
    setNicknameError?: unknown;
    setUsernameError?: unknown;
  } = {},
) {
  const nickCalls: Array<{ nick: string | null; reason?: string }> = [];
  const usernameCalls: string[] = [];
  const me = opts.noMe
    ? null
    : {
        id: "bot-1",
        setNickname: async (nick: string | null, reason?: string) => {
          nickCalls.push({ nick, reason });
          if (opts.setNicknameError) throw opts.setNicknameError;
          return me;
        },
      };
  const permissions = new Set<bigint>();
  if (opts.canRename ?? true) permissions.add(PermissionFlagsBits.ManageNicknames);
  const ctx = {
    client: {
      user: {
        id: "bot-1",
        username: "M1",
        setUsername: async (name: string) => {
          usernameCalls.push(name);
          if (opts.setUsernameError) throw opts.setUsernameError;
          return null;
        },
      },
    },
    guild: {
      id: "g1",
      name: "Test Server",
      ownerId: "guild-owner-1",
      members: {
        me,
        fetch: async () => {
          if (opts.noMe) throw new Error("unknown member");
          return me;
        },
      },
      channels: { cache: new Map() },
      roles: { cache: new Map() },
    },
    guildId: "g1",
    channel: { id: "c1" },
    channelId: "c1",
    member: { id: "staff-1", permissions: { has: (bit: bigint) => permissions.has(bit) } },
    userId: "staff-1",
    userName: "alice",
    isOwner: opts.isOwner ?? false,
    isTrusted: opts.isTrusted ?? true,
    config: defaultGuildConfig("g1"),
    store: {} as never,
    dmThrottle: {} as never,
    logger: quiet as never,
    requestId: "r-test",
    addPending: async () => {
      throw new Error("not expected");
    },
  } as unknown as ToolContext;
  return { ctx, nickCalls, usernameCalls };
}

describe("rename_self tool", () => {
  test("is exposed to staff runs and hidden from read-only runs", async () => {
    const { toolSpecs } = await import("../src/discord/tools/index.js");
    expect(toolSpecs(false).map((t) => t.function.name)).toContain("rename_self");
    expect(toolSpecs(true).map((t) => t.function.name)).not.toContain("rename_self");
  });

  test("staff with Manage Nicknames can rename M1 in this server (default scope)", async () => {
    const { ctx, nickCalls, usernameCalls } = makeCtx();
    const res = (await runTool(ctx, "rename_self", { name: "  M1 Helper  " })).result;
    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({ renamed: true, scope: "server", nickname: "M1 Helper", server: "Test Server" });
    expect(nickCalls).toEqual([{ nick: "M1 Helper", reason: "Renamed by alice via M1" }]);
    expect(usernameCalls).toEqual([]);
  });

  test("explicit scope=server works the same and leaves the global username alone", async () => {
    const { ctx, nickCalls, usernameCalls } = makeCtx();
    const res = (await runTool(ctx, "rename_self", { name: "Desk Bot", scope: "server" })).result;
    expect(res.ok).toBe(true);
    expect(nickCalls.map((c) => c.nick)).toEqual(["Desk Bot"]);
    expect(usernameCalls).toEqual([]);
  });

  test("server rename needs Manage Nicknames from the speaker, and staff status", async () => {
    const noPerm = makeCtx({ canRename: false });
    const denied = (await runTool(noPerm.ctx, "rename_self", { name: "M2" })).result;
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error).toBe("You need the ManageNicknames permission to rename me in this server.");
    expect(noPerm.nickCalls).toHaveLength(0);

    const regular = makeCtx({ isTrusted: false, isOwner: false });
    const blocked = (await runTool(regular.ctx, "rename_self", { name: "M2" })).result;
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toMatch(/Only the owner, trusted users, or server admins/);
    expect(regular.nickCalls).toHaveLength(0);
  });

  test("validates the new server nickname", async () => {
    const { ctx, nickCalls } = makeCtx();
    const empty = (await runTool(ctx, "rename_self", { name: "   " })).result;
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error).toContain("cannot be empty");

    const tooLong = (await runTool(ctx, "rename_self", { name: "x".repeat(33) })).result;
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.error).toMatch(/Invalid arguments/);

    const everyone = (await runTool(ctx, "rename_self", { name: "M1 @everyone" })).result;
    expect(everyone.ok).toBe(false);
    if (!everyone.ok) expect(everyone.error).toContain("@everyone");

    const here = (await runTool(ctx, "rename_self", { name: "hey @here" })).result;
    expect(here.ok).toBe(false);
    expect(nickCalls).toHaveLength(0);
  });

  test("read-only runs cannot rename M1", async () => {
    const { ctx, nickCalls } = makeCtx({ isOwner: true });
    const res = (await runTool(ctx, "rename_self", { name: "M2" }, { readOnly: true })).result;
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/read-only check-up/);
    expect(nickCalls).toHaveLength(0);
  });

  test("global username rename is owner-only", async () => {
    const { ctx, usernameCalls } = makeCtx({ isTrusted: true, isOwner: false });
    const res = (await runTool(ctx, "rename_self", { name: "m1bot", scope: "global" })).result;
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("Only the owner can change my global username");
    expect(usernameCalls).toEqual([]);
  });

  test("owner can change the global username; it is lowercased and validated", async () => {
    const { ctx, usernameCalls, nickCalls } = makeCtx({ isOwner: true });
    const ok = (await runTool(ctx, "rename_self", { name: "  M1_Bot  ", scope: "global" })).result;
    expect(ok.ok).toBe(true);
    expect(ok.data).toMatchObject({ renamed: true, scope: "global", username: "m1_bot" });
    expect(usernameCalls).toEqual(["m1_bot"]);
    expect(nickCalls).toEqual([]);

    for (const bad of ["M1 Bot", "a", "bad!name", "has..dots"]) {
      const res = (await runTool(ctx, "rename_self", { name: bad, scope: "global" })).result;
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(/Global usernames must be/);
    }
    const tooLong = (await runTool(ctx, "rename_self", { name: "way_too_long_username_12345678901", scope: "global" })).result;
    expect(tooLong.ok).toBe(false);
    expect(usernameCalls).toEqual(["m1_bot"]);
  });

  test("Discord failures become clear messages", async () => {
    const missingPerm = makeCtx({ setNicknameError: Object.assign(new Error("Missing Permissions"), { code: 50013 }) });
    const nickErr = (await runTool(missingPerm.ctx, "rename_self", { name: "M2" })).result;
    expect(nickErr.ok).toBe(false);
    if (!nickErr.ok) expect(nickErr.error).toBe("I couldn't change my nickname in this server: Missing Permissions");

    const rateLimited = makeCtx({ isOwner: true, setUsernameError: Object.assign(new Error("rate limited"), { status: 429 }) });
    const rateErr = (await runTool(rateLimited.ctx, "rename_self", { name: "m1bot", scope: "global" })).result;
    expect(rateErr.ok).toBe(false);
    if (!rateErr.ok) expect(rateErr.error).toMatch(/rate-limits name changes.*2 username changes per hour/);

    const invalid = makeCtx({ isOwner: true, setUsernameError: Object.assign(new Error("Invalid Form Body"), { code: 50035 }) });
    const invalidErr = (await runTool(invalid.ctx, "rename_self", { name: "m1bot", scope: "global" })).result;
    expect(invalidErr.ok).toBe(false);
    if (!invalidErr.ok) expect(invalidErr.error).toMatch(/Discord rejected that name/);
  });

  test("works even when the guild member cache has not caught up yet", async () => {
    const nickCalls: Array<{ nick: string | null }> = [];
    const ctx = makeCtx();
    // members.me is null but members.fetch returns my member object.
    const fetched = {
      id: "bot-1",
      setNickname: async (nick: string | null) => {
        nickCalls.push({ nick });
        return fetched;
      },
    };
    (ctx.ctx.guild as any).members.me = null;
    (ctx.ctx.guild as any).members.fetch = async () => fetched;
    const res = (await runTool(ctx.ctx, "rename_self", { name: "Fresh Name" })).result;
    expect(res.ok).toBe(true);
    expect(nickCalls).toEqual([{ nick: "Fresh Name" }]);
  });
});

function makeMemberCtx(
  opts: {
    isOwner?: boolean;
    isTrusted?: boolean;
    canRename?: boolean;
    botCanRename?: boolean;
    targetId?: string;
    targetNickname?: string | null;
    targetPosition?: number;
    setNicknameError?: unknown;
    cacheHasTarget?: boolean;
  } = {},
) {
  const targetId = opts.targetId ?? "123456789012345678";
  const setNickCalls: Array<{ nick: string | null; reason?: string }> = [];
  const target: any = {
    id: targetId,
    user: { id: targetId, username: "sam", bot: false },
    nickname: opts.targetNickname === undefined ? "old nick" : opts.targetNickname,
    roles: { highest: { position: opts.targetPosition ?? 2 } },
    setNickname: async (nick: string | null, reason?: string) => {
      setNickCalls.push({ nick, reason });
      if (opts.setNicknameError) throw opts.setNicknameError;
      target.nickname = nick;
      return target;
    },
  };
  const me = {
    id: "bot-1",
    roles: { highest: { position: 5 } },
    permissions: {
      has: (bit: bigint) => (opts.botCanRename ?? true) || bit !== PermissionFlagsBits.ManageNicknames,
    },
    setNickname: async () => me,
  };
  const actorPerms = new Set<bigint>();
  if (opts.canRename ?? true) actorPerms.add(PermissionFlagsBits.ManageNicknames);
  const cache = new Map<string, any>();
  if (opts.cacheHasTarget ?? true) cache.set(targetId, target);
  const ctx = {
    client: { user: { id: "bot-1", username: "M1", setUsername: async () => null } },
    guild: {
      id: "g1",
      name: "Test Server",
      ownerId: "guild-owner-1",
      members: {
        me,
        cache,
        fetch: async (id: string) => {
          if (id === targetId) return target;
          throw new Error("unknown member");
        },
      },
      channels: { cache: new Map() },
      roles: { cache: new Map() },
    },
    guildId: "g1",
    channel: { id: "c1" },
    channelId: "c1",
    member: { id: "staff-1", permissions: { has: (bit: bigint) => actorPerms.has(bit) } },
    userId: "staff-1",
    userName: "alice",
    isOwner: opts.isOwner ?? false,
    isTrusted: opts.isTrusted ?? true,
    config: defaultGuildConfig("g1"),
    store: {} as never,
    dmThrottle: {} as never,
    logger: quiet as never,
    requestId: "r-test",
    addPending: async () => {
      throw new Error("not expected");
    },
  } as unknown as ToolContext;
  return { ctx, target, setNickCalls, targetId };
}

describe("rename_member tool", () => {
  test("is exposed to staff runs and hidden from read-only runs", async () => {
    const { toolSpecs } = await import("../src/discord/tools/index.js");
    expect(toolSpecs(false).map((t) => t.function.name)).toContain("rename_member");
    expect(toolSpecs(true).map((t) => t.function.name)).not.toContain("rename_member");
  });

  test("staff with Manage Nicknames can rename another member by mention", async () => {
    const { ctx, targetId, setNickCalls } = makeMemberCtx();
    const res = (await runTool(ctx, "rename_member", { member: `<@${targetId}>`, name: "  Sammy  " })).result;
    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({
      renamed: true,
      member: "sam",
      member_id: targetId,
      nickname: "Sammy",
      previous_nickname: "old nick",
    });
    expect(setNickCalls).toEqual([{ nick: "Sammy", reason: "Renamed by alice via M1" }]);
  });

  test("finds members by numeric id even when the cache is cold", async () => {
    const { ctx, targetId, setNickCalls } = makeMemberCtx({ cacheHasTarget: false });
    const res = (await runTool(ctx, "rename_member", { member: targetId, name: "Cold Cache Sam" })).result;
    expect(res.ok).toBe(true);
    expect(setNickCalls.map((c) => c.nick)).toEqual(["Cold Cache Sam"]);
  });

  test("omitting name or passing an empty string clears the nickname", async () => {
    const first = makeMemberCtx();
    const cleared = (await runTool(first.ctx, "rename_member", { member: first.targetId })).result;
    expect(cleared.ok).toBe(true);
    expect(cleared.data).toMatchObject({
      renamed: true,
      member: "sam",
      nickname: null,
      previous_nickname: "old nick",
    });
    if (cleared.ok) expect((cleared.data as any).note).toContain("Nickname cleared");
    expect(first.setNickCalls).toEqual([{ nick: null, reason: "Renamed by alice via M1" }]);

    const second = makeMemberCtx();
    const blank = (await runTool(second.ctx, "rename_member", { member: `<@${second.targetId}>`, name: "   " })).result;
    expect(blank.ok).toBe(true);
    expect(second.setNickCalls).toEqual([{ nick: null, reason: "Renamed by alice via M1" }]);
  });

  test("setting the nickname they already have is a harmless no-op", async () => {
    const same = makeMemberCtx({ targetNickname: "Sammy" });
    const res = (await runTool(same.ctx, "rename_member", { member: same.targetId, name: "Sammy" })).result;
    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({ renamed: false, nickname: "Sammy" });
    expect(same.setNickCalls).toHaveLength(0);

    const alreadyClear = makeMemberCtx({ targetNickname: null });
    const none = (await runTool(alreadyClear.ctx, "rename_member", { member: alreadyClear.targetId })).result;
    expect(none.ok).toBe(true);
    expect(none.data).toMatchObject({ renamed: false, nickname: null });
    expect(alreadyClear.setNickCalls).toHaveLength(0);
  });

  test("validates the nickname", async () => {
    const { ctx, targetId, setNickCalls } = makeMemberCtx();
    const tooLong = (await runTool(ctx, "rename_member", { member: targetId, name: "x".repeat(33) })).result;
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.error).toMatch(/Invalid arguments/);

    const everyone = (await runTool(ctx, "rename_member", { member: targetId, name: "Sam @everyone" })).result;
    expect(everyone.ok).toBe(false);
    if (!everyone.ok) expect(everyone.error).toContain("@everyone");

    const here = (await runTool(ctx, "rename_member", { member: targetId, name: "sam @here" })).result;
    expect(here.ok).toBe(false);
    expect(setNickCalls).toHaveLength(0);
  });

  test("regular members cannot use it, and both actor and bot need Manage Nicknames", async () => {
    const regular = makeMemberCtx({ isTrusted: false, isOwner: false });
    const denied = (await runTool(regular.ctx, "rename_member", { member: regular.targetId, name: "Sammy" })).result;
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error).toMatch(/Only the owner, trusted users, or server admins/);
    expect(regular.setNickCalls).toHaveLength(0);

    const noActorPerm = makeMemberCtx({ canRename: false });
    const actorErr = (await runTool(noActorPerm.ctx, "rename_member", { member: noActorPerm.targetId, name: "Sammy" })).result;
    expect(actorErr.ok).toBe(false);
    if (!actorErr.ok) expect(actorErr.error).toBe("You need the ManageNicknames permission to change nicknames.");

    const noBotPerm = makeMemberCtx({ botCanRename: false });
    const botErr = (await runTool(noBotPerm.ctx, "rename_member", { member: noBotPerm.targetId, name: "Sammy" })).result;
    expect(botErr.ok).toBe(false);
    if (!botErr.ok) expect(botErr.error).toBe("I need the ManageNicknames permission to change nicknames.");
    expect(noActorPerm.setNickCalls).toHaveLength(0);
    expect(noBotPerm.setNickCalls).toHaveLength(0);
  });

  test("can't rename the server owner, itself, or members at/above its role", async () => {
    const owner = makeMemberCtx({ targetId: "999999999999999999" });
    (owner.ctx.guild as any).ownerId = owner.targetId;
    const ownerRes = (await runTool(owner.ctx, "rename_member", { member: owner.targetId, name: "Boss" })).result;
    expect(ownerRes.ok).toBe(false);
    if (!ownerRes.ok) expect(ownerRes.error).toContain("can't change the server owner's nickname");

    const self = makeMemberCtx({ targetId: "111111111111111111" });
    (self.ctx.client.user as any).id = self.targetId;
    const selfRes = (await runTool(self.ctx, "rename_member", { member: self.targetId, name: "M2" })).result;
    expect(selfRes.ok).toBe(false);
    if (!selfRes.ok) expect(selfRes.error).toContain("use rename_self");

    const equalRole = makeMemberCtx({ targetPosition: 5 });
    const equalRes = (await runTool(equalRole.ctx, "rename_member", { member: equalRole.targetId, name: "Sammy" })).result;
    expect(equalRes.ok).toBe(false);
    if (!equalRes.ok) expect(equalRes.error).toContain("highest role is at or above mine");
    expect(equalRole.setNickCalls).toHaveLength(0);

    const higherRole = makeMemberCtx({ targetPosition: 9 });
    const higherRes = (await runTool(higherRole.ctx, "rename_member", { member: higherRole.targetId, name: "Sammy" })).result;
    expect(higherRes.ok).toBe(false);
    expect(higherRole.setNickCalls).toHaveLength(0);

    const lowerRole = makeMemberCtx({ targetPosition: 4 });
    const lowerRes = (await runTool(lowerRole.ctx, "rename_member", { member: lowerRole.targetId, name: "Sammy" })).result;
    expect(lowerRes.ok).toBe(true);
    expect(lowerRole.setNickCalls.map((c) => c.nick)).toEqual(["Sammy"]);
  });

  test("read-only runs cannot rename members and Discord errors are translated", async () => {
    const ro = makeMemberCtx({ isOwner: true });
    const roRes = (await runTool(ro.ctx, "rename_member", { member: ro.targetId, name: "Sammy" }, { readOnly: true })).result;
    expect(roRes.ok).toBe(false);
    if (!roRes.ok) expect(roRes.error).toMatch(/read-only check-up/);
    expect(ro.setNickCalls).toHaveLength(0);

    const missing = makeMemberCtx({ setNicknameError: Object.assign(new Error("Missing Permissions"), { code: 50013 }) });
    const missingRes = (await runTool(missing.ctx, "rename_member", { member: missing.targetId, name: "Sammy" })).result;
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) {
      expect(missingRes.error).toContain("Discord wouldn't let me change sam's nickname: Missing Permissions");
      expect(missingRes.error).toMatch(/highest role is at or above mine/);
    }

    const other = makeMemberCtx({ setNicknameError: new Error("boom") });
    const otherRes = (await runTool(other.ctx, "rename_member", { member: other.targetId, name: "Sammy" })).result;
    expect(otherRes.ok).toBe(false);
    if (!otherRes.ok) expect(otherRes.error).toBe("Discord wouldn't let me change sam's nickname: boom");
  });
});

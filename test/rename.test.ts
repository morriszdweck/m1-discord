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

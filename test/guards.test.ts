import { describe, expect, test } from "bun:test";
import { PermissionFlagsBits } from "discord.js";
import { runTool } from "../src/agent/loop.js";
import { buildSystemPrompt } from "../src/agent/prompt.js";
import {
  canActorView,
  ensureActorPermissions,
  permissionBits,
  permissionNameList,
} from "../src/discord/guards.js";
import { canApprovePending, canInteract } from "../src/discord/router.js";
import type { ToolContext } from "../src/discord/tools/types.js";
import type { Runtime } from "../src/runtime.js";
import { defaultGuildConfig, type Access } from "../src/store.js";

interface FakeOptions {
  isOwner?: boolean;
  isTrusted?: boolean;
  memberId?: string;
  guildOwnerId?: string;
  perms?: bigint;
  access?: Access;
  trustedUserIds?: string[];
  allowMembersAdmin?: boolean;
  autoApprove?: boolean;
}

function makeCtx(opts: FakeOptions = {}): ToolContext {
  const perms = opts.perms ?? 0n;
  const member = {
    id: opts.memberId ?? "member-1",
    permissions: {
      has: (bit: bigint | string) => {
        const value = typeof bit === "string" ? (PermissionFlagsBits as unknown as Record<string, bigint | undefined>)[bit] : bit;
        return value !== undefined && (perms & value) === value;
      },
    },
  };
  const config = {
    ...defaultGuildConfig("g1"),
    access: opts.access ?? "staff",
    trustedUserIds: opts.trustedUserIds ?? [],
    allowMembersAdmin: opts.allowMembersAdmin ?? false,
    autoApproveDestructive: opts.autoApprove ?? true,
  };
  return {
    client: { user: { id: "bot-1" } },
    guild: { ownerId: opts.guildOwnerId ?? "guild-owner-1" },
    guildId: "g1",
    channel: {},
    channelId: "c1",
    member,
    userId: member.id,
    userName: "tester",
    isOwner: opts.isOwner ?? false,
    isTrusted: opts.isTrusted ?? false,
    config,
    store: {} as never,
    logger: { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } } as never,
    requestId: "r-test",
    addPending: async (tool, args, summary) => ({
      id: "p_test",
      guildId: "g1",
      channelId: "c1",
      tool,
      args,
      summary,
      requestedBy: member.id,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  } as unknown as ToolContext;
}

function makeInv(ctx: ToolContext) {
  return {
    guild: ctx.guild,
    guildId: "g1",
    channel: ctx.channel,
    channelId: "c1",
    member: ctx.member,
    authorId: ctx.userId,
    authorName: ctx.userName,
    config: ctx.config,
  };
}

function makeRuntime(ownerIds: string[] = ["owner-1"]): Runtime {
  return { ownerIds: new Set(ownerIds) } as unknown as Runtime;
}

describe("tool authorisation (who can make M1 act)", () => {
  test("a regular member cannot run a write tool", async () => {
    const outcome = await runTool(makeCtx(), "delete_channel", { channel: "c2" });
    expect(outcome.result.ok).toBe(false);
    expect(String(outcome.result.error)).toMatch(/Only the owner, trusted users, or server admins/);
    expect(outcome.pending).toBeUndefined();
  });

  test("a regular member cannot read staff notes", async () => {
    const outcome = await runTool(makeCtx(), "recall", {});
    expect(outcome.result.ok).toBe(false);
    expect(String(outcome.result.error)).toMatch(/Only the owner, trusted users, or server admins/);
  });

  test("a regular member cannot make M1 send messages elsewhere", async () => {
    const outcome = await runTool(makeCtx(), "send_message", { content: "hi" });
    expect(outcome.result.ok).toBe(false);
    expect(String(outcome.result.error)).toMatch(/Only the owner, trusted users, or server admins/);
  });

  test("a trusted user without the Discord permission is still blocked by the actor check", async () => {
    const ctx = makeCtx({ isTrusted: true, perms: 0n });
    expect(() => ensureActorPermissions(ctx, null, [PermissionFlagsBits.ManageChannels], "edit channels")).toThrow(
      /You need the ManageChannels permission/,
    );
  });

  test("ensureActorPermissions never bypasses the bot owner's own Discord permissions", () => {
    const ctx = makeCtx({ isOwner: true, perms: 0n });
    expect(() => ensureActorPermissions(ctx, null, [PermissionFlagsBits.ManageChannels], "edit channels")).toThrow(
      /You need the ManageChannels permission/,
    );
  });

  test("guild owner and Administrator holders pass actor permission checks", () => {
    const guildOwner = makeCtx({ memberId: "guild-owner-1", perms: 0n });
    expect(() => ensureActorPermissions(guildOwner, null, [PermissionFlagsBits.ManageChannels], "edit channels")).not.toThrow();

    const admin = makeCtx({ perms: PermissionFlagsBits.Administrator });
    expect(() => ensureActorPermissions(admin, null, [PermissionFlagsBits.BanMembers], "ban members")).not.toThrow();
  });

  test("canActorView respects channel overwrites (deny beats base permissions)", () => {
    const ctx = makeCtx({ perms: permissionBits(["ViewChannel"]) });
    const denied = { permissionsFor: () => ({ has: () => false }) } as never;
    const allowed = { permissionsFor: () => ({ has: () => true }) } as never;
    expect(canActorView(ctx, denied)).toBe(false);
    expect(canActorView(ctx, allowed)).toBe(true);
  });

  test("owners-only access mode ignores trusted users, staff mode allows them", async () => {
    const runtime = makeRuntime();
    const ownerOnly = makeInv(makeCtx({ isTrusted: true, access: "owner" }));
    expect(await canInteract(runtime, ownerOnly)).toBe(false);

    const staff = makeInv(makeCtx({ isTrusted: true, access: "staff", trustedUserIds: ["member-1"] }));
    expect(await canInteract(runtime, staff)).toBe(true);

    const regular = makeInv(makeCtx({ isTrusted: false, access: "staff" }));
    expect(await canInteract(runtime, regular)).toBe(false);

    const everyone = makeInv(makeCtx({ isTrusted: false, access: "everyone" }));
    expect(await canInteract(runtime, everyone)).toBe(true);
  });

  test("the configured bot owner is always allowed", async () => {
    const runtime = makeRuntime(["owner-1"]);
    const ctx = makeCtx({ memberId: "owner-1", access: "owner" });
    expect(await canInteract(runtime, makeInv(ctx))).toBe(true);
  });

  test("DMs from non-owners are never allowed", async () => {
    const runtime = makeRuntime(["owner-1"]);
    const ctx = makeCtx();
    const inv = { ...makeInv(ctx), guild: null };
    expect(await canInteract(runtime, inv)).toBe(false);
  });
});

describe("destructive actions run directly; confirmation is opt-in only", () => {
  test("by default staff (admin, trusted, owner) get no approval prompt — the tool runs immediately", async () => {
    for (const ctx of [makeCtx({ isOwner: true }), makeCtx({ isTrusted: true })]) {
      const outcome = await runTool(ctx, "delete_channel", { channel: "c2" });
      expect(outcome.pending).toBeUndefined();
      expect(outcome.result.confirmation_required).toBeUndefined();
      // It reached the tool body, which fails cleanly on the fake guild.
      expect(String(outcome.result.error)).toMatch(/inside a server|Discord call failed/);
    }
  });

  test("confirmation only happens when the owner explicitly turns it back on", async () => {
    const outcome = await runTool(makeCtx({ isOwner: true, autoApprove: false }), "delete_channel", { channel: "c2" });
    expect(outcome.result.ok).toBe(false);
    expect(outcome.result.confirmation_required).toBe(true);
    expect(outcome.pending?.id).toBe("p_test");
    expect(outcome.pending?.tool).toBe("delete_channel");
  });

  test("after confirmation the tool actually runs (opt-in mode)", async () => {
    const outcome = await runTool(makeCtx({ isOwner: true, autoApprove: false }), "delete_channel", { channel: "c2" }, { confirmed: true });
    expect(outcome.pending).toBeUndefined();
    expect(outcome.result.ok).toBe(false);
    expect(String(outcome.result.error)).toMatch(/inside a server|Discord call failed/);
  });

  test("a regular member still cannot run destructive tools even with no approval prompt", async () => {
    const outcome = await runTool(makeCtx(), "delete_channel", { channel: "c2" });
    expect(outcome.result.ok).toBe(false);
    expect(String(outcome.result.error)).toMatch(/Only the owner, trusted users, or server admins/);
    expect(outcome.pending).toBeUndefined();
  });

  test("invalid arguments are rejected before anything else", async () => {
    const outcome = await runTool(makeCtx({ isOwner: true }), "delete_channel", {});
    expect(outcome.result.ok).toBe(false);
    expect(String(outcome.result.error)).toMatch(/Invalid arguments/);
  });

  test("unknown tools fail safely", async () => {
    const outcome = await runTool(makeCtx({ isOwner: true }), "drop_database", {});
    expect(String(outcome.result.error)).toMatch(/Unknown tool/);
  });
});

describe("system prompt safety", () => {
  const base = {
    botName: "M1",
    botId: "bot-1",
    guildName: "Test Server",
    channelName: "general",
    actorName: "alice",
    actorId: "u1",
    persona: "Be the helpful moderator.",
    notes: [],
    transcript: [],
    botPermissions: ["ManageChannels"],
  };

  test("tells the model when it is speaking to a regular member", () => {
    const prompt = buildSystemPrompt({ ...base, isOwner: false, isTrusted: false });
    expect(prompt).toMatch(/regular member, not staff/);
    expect(prompt).toMatch(/always answer them/);
    expect(prompt).toMatch(/cannot change channels, roles, messages, or server settings for them/);
    expect(prompt).toMatch(/Respect Discord permissions/);
  });

  test("tells the model when it is speaking to the owner or trusted staff", () => {
    const owner = buildSystemPrompt({ ...base, isOwner: true, isTrusted: true });
    expect(owner).toMatch(/owner's authority/);
    const staff = buildSystemPrompt({ ...base, isOwner: false, isTrusted: true });
    expect(staff).toMatch(/trusted staff/);
    expect(staff).not.toMatch(/regular member, not staff/);
  });

  test("tells the model to use judgment on harmful or reckless requests", () => {
    const staff = buildSystemPrompt({ ...base, isOwner: false, isTrusted: true });
    expect(staff).toMatch(/Use judgment, not just permissions/);
    expect(staff).toMatch(/ban everyone/);
    expect(staff).toMatch(/Destructive actions you have Discord permission for run directly \(no approval prompt\)/);
    expect(staff).toMatch(/never say something 'needs approval'/);
    expect(staff).not.toMatch(/owner's confirmation/);
  });

  test("includes the owner-set persona and refuses chat-based config changes", () => {
    const prompt = buildSystemPrompt({ ...base, isOwner: false, isTrusted: false });
    expect(prompt).toContain("Be the helpful moderator.");
    expect(prompt).toMatch(/Never change your own persona/);
  });
});

describe("permission helpers", () => {
  test("permissionBits rejects unknown names with a helpful error", () => {
    expect(() => permissionBits(["NotARealPermission"])).toThrow(/Unknown permission/);
  });

  test("permissionNameList round-trips bits", () => {
    const bits = permissionBits(["ManageChannels", "ViewChannel", "SendMessages"]);
    const names = permissionNameList(bits);
    expect(names).toContain("ManageChannels");
    expect(names).toContain("ViewChannel");
    expect(names).toContain("SendMessages");
  });
});

describe("access defaults, server admins, and owner approval", () => {
  test("default config: everyone can talk to M1, server admins count as staff, heartbeat on", () => {
    const cfg = defaultGuildConfig("g1");
    expect(cfg.access).toBe("everyone");
    expect(cfg.allowMembersAdmin).toBe(true);
    expect(cfg.autoApproveDestructive).toBe(true);
    expect(cfg.approvalsMigrated).toBe(true);
    expect(cfg.attitude).toBe(true);
    expect(cfg.heartbeatEnabled).toBe(true);
    expect(cfg.heartbeatHour).toBe(9);
    expect(cfg.heartbeatChannelId).toBeNull();
  });

  test("a regular member gets answered under the default access mode", async () => {
    const runtime = makeRuntime();
    const inv = makeInv(makeCtx({ isTrusted: false, access: "everyone" }));
    expect(await canInteract(runtime, inv)).toBe(true);
  });

  test("a server admin (Manage Server) counts as staff without being on the trust list", async () => {
    const runtime = makeRuntime();
    const inv = makeInv(makeCtx({ perms: permissionBits(["ManageGuild"]), access: "staff", allowMembersAdmin: true }));
    expect(await canInteract(runtime, inv)).toBe(true);

    const admin = makeInv(makeCtx({ perms: PermissionFlagsBits.Administrator, access: "staff", allowMembersAdmin: true }));
    expect(await canInteract(runtime, admin)).toBe(true);

  });

  test("memberadmin off means only the owner and explicit trusted users are staff", async () => {
    const runtime = makeRuntime();
    const inv = makeInv(makeCtx({ perms: PermissionFlagsBits.Administrator, access: "staff", allowMembersAdmin: false }));
    expect(await canInteract(runtime, inv)).toBe(false);
  });

  test("any staff member (admin, trusted, owner) can approve their own destructive actions; nobody else can", () => {
    const adminOwn = { requestedBy: "admin-1", approverId: "admin-1", approverIsOwner: false, approverIsStaff: true };
    expect(canApprovePending(adminOwn)).toBe(true); // server admin confirms their own request
    expect(canApprovePending({ ...adminOwn, approverId: "other-admin" })).toBe(false); // another admin cannot approve it
    expect(canApprovePending({ ...adminOwn, approverId: "owner-1", approverIsOwner: true, approverIsStaff: true })).toBe(true); // owner can approve any
    expect(canApprovePending({ ...adminOwn, approverId: "member-2", approverIsStaff: false })).toBe(false); // regular member cannot
    expect(
      canApprovePending({ requestedBy: "member-2", approverId: "member-2", approverIsOwner: false, approverIsStaff: false }),
    ).toBe(false);
  });

  test("a server admin still needs the specific Discord permission for each action", () => {
    // Manage Server lets an admin use M1 like staff, but editing roles additionally needs ManageRoles.
    const ctx = makeCtx({ isTrusted: true, perms: permissionBits(["ManageGuild"]) });
    expect(() => ensureActorPermissions(ctx, null, [PermissionFlagsBits.ManageRoles], "edit roles")).toThrow(
      /You need the ManageRoles permission/,
    );
    expect(() => ensureActorPermissions(ctx, null, [PermissionFlagsBits.ManageGuild], "edit the server")).not.toThrow();
  });
});

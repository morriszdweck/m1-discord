import { PermissionFlagsBits, type Guild } from "discord.js";
import { BOOL, INT, STR, objectSchema } from "../../agent/schema.js";
import { ensureActorPermissions, ensureBotPermissions, permissionNameList, requireGuild } from "../guards.js";
import { resolveChannel } from "../resolve.js";
import { ToolError, type ToolDef } from "./types.js";

const RECOMMENDED = [
  "ManageChannels",
  "ManageRoles",
  "ManageMessages",
  "ManageThreads",
  "KickMembers",
  "BanMembers",
  "ModerateMembers",
  "CreateInstantInvite",
  "SendMessages",
  "ReadMessageHistory",
  "AddReactions",
  "ViewChannel",
];

function summary(guild: Guild) {
  return {
    id: guild.id,
    name: guild.name,
    description: guild.description,
    owner_id: guild.ownerId,
    member_count: guild.memberCount,
    channel_count: guild.channels.cache.size,
    role_count: guild.roles.cache.size,
    boost_tier: guild.premiumTier,
    boost_count: guild.premiumSubscriptionCount,
    created_at: guild.createdAt.toISOString(),
    locale: guild.preferredLocale,
    features: guild.features,
    icon_url: guild.iconURL({ size: 256 }),
    system_channel_id: guild.systemChannelId,
    rules_channel_id: guild.rulesChannelId,
  };
}

/** Friendly message for a failed rename (nickname or global username). */
function renameFailure(err: unknown, what: string): string {
  const e = err as { code?: number; status?: number; message?: string };
  if (e?.status === 429 || e?.code === 20028) {
    return `I couldn't ${what}: Discord rate-limits name changes (about 2 username changes per hour). Try again later.`;
  }
  if (e?.code === 50035) {
    return `I couldn't ${what}: Discord rejected that name — it may be invalid, reserved, or already taken.`;
  }
  return `I couldn't ${what}: ${(e?.message ?? String(err)).slice(0, 160)}`;
}

export const guildTools: ToolDef[] = [
  {
    name: "get_guild_info",
    description: "Get server metadata: name, owner, member/role/channel counts, boosts, features.",
    schema: objectSchema({}),
    execute: async (ctx) => {
      const guild = requireGuild(ctx);
      return summary(guild);
    },
  },
  {
    name: "update_guild",
    description: "Rename the server or change its description. Destructive: requires confirmation.",
    schema: objectSchema(
      {
        name: STR("New server name, 2-100 characters (optional).", { minLength: 2, maxLength: 100 }),
        description: STR("New server description, community servers only (optional).", { maxLength: 300 }),
      },
      [],
    ),
    write: true,
    destructive: true,
    requires: PermissionFlagsBits.ManageGuild,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      ensureBotPermissions(guild, null, [PermissionFlagsBits.ManageGuild], "edit the server");
      ensureActorPermissions(ctx, null, [PermissionFlagsBits.ManageGuild], "edit the server");

      const patch: Record<string, unknown> = { reason: `Requested by ${ctx.userName} via M1` };
      if (args.name !== undefined) patch.name = String(args.name);
      if (args.description !== undefined) patch.description = String(args.description);
      if (Object.keys(patch).length === 1) throw new ToolError("Provide a name or description to change.");

      try {
        await guild.edit(patch);
      } catch (err) {
        throw new ToolError(
          `Discord rejected the change: ${(err as Error).message}. Descriptions require a community server.`,
        );
      }
      return summary(guild);
    },
  },
  {
    name: "list_invites",
    description: "List active invites with codes, channels, uses, and expiry.",
    schema: objectSchema({}),
    execute: async (ctx) => {
      const guild = requireGuild(ctx);
      ensureBotPermissions(guild, null, [PermissionFlagsBits.ManageGuild], "read invites");
      ensureActorPermissions(ctx, null, [PermissionFlagsBits.ManageGuild], "view invites");
      const invites = await guild.invites.fetch();
      return {
        count: invites.size,
        invites: [...invites.values()].map((invite) => ({
          code: invite.code,
          url: invite.url,
          channel_id: invite.channelId,
          channel: invite.channel?.name ?? null,
          inviter: invite.inviter?.username ?? null,
          uses: invite.uses,
          max_uses: invite.maxUses,
          max_age_seconds: invite.maxAge,
          expires_at: invite.expiresAt?.toISOString() ?? null,
        })),
      };
    },
  },
  {
    name: "create_invite",
    description: "Create an invite link, optionally with an expiry and use limit.",
    schema: objectSchema(
      {
        channel: STR("Channel name/id (defaults to the current channel)."),
        max_age_seconds: INT("Seconds until it expires; 0 = never (default 86400).", { minimum: 0, maximum: 604800 }),
        max_uses: INT("Max uses; 0 = unlimited (default 0).", { minimum: 0, maximum: 1000 }),
        temporary: BOOL("Kick users who do not get a role (optional)."),
      },
      [],
    ),
    write: true,
    requires: PermissionFlagsBits.CreateInstantInvite,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const channel = resolveChannel(guild, args.channel ? String(args.channel) : ctx.channelId);
      if (!channel.isTextBased()) throw new ToolError(`#${channel.name} cannot hold invites.`);
      ensureBotPermissions(guild, channel, [PermissionFlagsBits.CreateInstantInvite], "create invites");
      ensureActorPermissions(ctx, channel, [PermissionFlagsBits.CreateInstantInvite], "create invites");

      const invite = await guild.invites.create(channel.id, {
        maxAge: typeof args.max_age_seconds === "number" ? args.max_age_seconds : 86_400,
        maxUses: typeof args.max_uses === "number" ? args.max_uses : 0,
        unique: true,
        reason: `Created by ${ctx.userName} via M1`,
      });
      return { code: invite.code, url: invite.url, expires_at: invite.expiresAt?.toISOString() ?? null };
    },
  },
  {
    name: "delete_invite",
    description: "Revoke an invite by its code.",
    schema: objectSchema({ code: STR("Invite code, e.g. 'abc123' or the full URL.") }, ["code"]),
    write: true,
    requires: PermissionFlagsBits.ManageGuild,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      ensureBotPermissions(guild, null, [PermissionFlagsBits.ManageGuild], "revoke invites");
      ensureActorPermissions(ctx, null, [PermissionFlagsBits.ManageGuild], "revoke invites");
      const raw = String(args.code).trim();
      const code = raw.replace(/^https?:\/\/(www\.)?(discord\.gg|discord(app)?\.com\/invite)\//i, "").replace(/\/$/, "");
      const invite = await guild.invites.fetch(code).catch(() => null);
      if (!invite) throw new ToolError(`No active invite with code "${code}".`);
      await invite.delete(`Revoked by ${ctx.userName} via M1`);
      return { revoked: code };
    },
  },
  {
    name: "rename_self",
    description:
      "Rename M1 itself. scope='server' (default) changes its nickname in this server only (needs Manage Nicknames); scope='global' (owner only) changes its Discord username across every server — 2–32 lowercase letters, numbers, dots or underscores; Discord rate-limits username changes (about 2 per hour).",
    schema: objectSchema(
      {
        name: STR("New name: 1–32 characters for a server nickname; 2–32 lowercase letters, numbers, dots or underscores for a global username.", {
          minLength: 1,
          maxLength: 32,
        }),
        scope: STR("server = nickname in this server only (default) | global = username everywhere (owner only)", {
          enum: ["server", "global"],
        }),
      },
      ["name"],
    ),
    write: true,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const scope = args.scope === "global" ? "global" : "server";
      const raw = String(args.name).trim();
      if (!raw) throw new ToolError("The new name cannot be empty.");
      if (raw.length > 32) throw new ToolError("Names can be at most 32 characters.");
      if (/@everyone|@here/i.test(raw)) throw new ToolError("I can't put @everyone or @here in my name.");

      if (scope === "global") {
        if (!ctx.isOwner) {
          throw new ToolError(
            "Only the owner can change my global username. Use scope=server to change my nickname in this server.",
          );
        }
        const username = raw.toLowerCase();
        if (!/^[a-z0-9._]{2,32}$/.test(username) || username.includes("..")) {
          throw new ToolError(
            "Global usernames must be 2–32 characters using lowercase letters, numbers, dots or underscores only — no spaces, capitals or other symbols.",
          );
        }
        try {
          await ctx.client.user.setUsername(username);
        } catch (err) {
          throw new ToolError(renameFailure(err, "change my global username"));
        }
        ctx.logger.info("renamed self (global username)", { guildId: ctx.guildId, actor: ctx.userId, username });
        return {
          renamed: true,
          scope: "global",
          username,
          note: "My username changed everywhere. Any server where I have a nickname keeps showing that nickname.",
        };
      }

      ensureActorPermissions(ctx, null, [PermissionFlagsBits.ManageNicknames], "rename me in this server");
      const me = guild.members.me ?? (await guild.members.fetch(ctx.client.user.id).catch(() => null));
      if (!me) throw new ToolError("I couldn't find myself in this server — try again in a moment.");
      try {
        await me.setNickname(raw, `Renamed by ${ctx.userName} via M1`);
      } catch (err) {
        throw new ToolError(renameFailure(err, "change my nickname in this server"));
      }
      ctx.logger.info("renamed self (server nickname)", { guildId: ctx.guildId, actor: ctx.userId, nickname: raw });
      return {
        renamed: true,
        scope: "server",
        nickname: raw,
        server: guild.name,
        note: "This changes what I'm called in this server only; my global username stays the same.",
      };
    },
  },
  {
    name: "get_bot_permissions",
    description: "Show what M1 itself is allowed to do in this server, and which recommended permissions are missing.",
    schema: objectSchema({}),
    execute: async (ctx) => {
      const guild = requireGuild(ctx);
      const me = guild.members.me;
      if (!me) throw new ToolError("I am still syncing with this server.");
      const granted = permissionNameList(me.permissions.bitfield);
      const missing = RECOMMENDED.filter((name) => !me.permissions.has(PermissionFlagsBits[name as keyof typeof PermissionFlagsBits]));
      return {
        administrator: me.permissions.has(PermissionFlagsBits.Administrator),
        granted,
        missing_recommended: missing,
        highest_role: me.roles.highest.name,
      };
    },
  },
];

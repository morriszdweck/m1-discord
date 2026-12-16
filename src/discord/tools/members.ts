import { PermissionFlagsBits, type GuildMember } from "discord.js";
import { INT, STR, objectSchema } from "../../agent/schema.js";
import { ensureActorPermissions, ensureBotPermissions, requireGuild } from "../guards.js";
import { resolveChannel, resolveMember, resolveUserId } from "../resolve.js";
import { ToolError, type ToolDef } from "./types.js";

function assertModeratable(ctx: ReturnType<typeof requireGuild>, member: GuildMember, what: string): void {
  const me = ctx.members.me;
  if (!me) throw new ToolError("I am still syncing with this server; try again in a moment.");
  if (member.id === ctx.ownerId) throw new ToolError(`I can't ${what} the server owner.`);
  if (member.id === me.id) throw new ToolError(`I can't ${what} myself.`);
  if (member.id === ctx.client?.user?.id) throw new ToolError(`I can't ${what} myself.`);
  if (member.roles.highest.position >= me.roles.highest.position) {
    throw new ToolError(`I can't ${what} ${member.user.username}: their highest role is at or above mine.`);
  }
}

function memberSummary(member: GuildMember) {
  return {
    id: member.id,
    username: member.user.username,
    display_name: member.displayName,
    bot: member.user.bot,
    joined_at: member.joinedAt?.toISOString() ?? null,
    created_at: member.user.createdAt.toISOString(),
    roles: member.roles.cache.filter((r) => r.id !== member.guild.id).map((r) => r.name),
    timed_out_until: member.communicationDisabledUntil?.toISOString() ?? null,
  };
}

export const memberTools: ToolDef[] = [
  {
    name: "list_members",
    description: "List or search server members. Returns ids, usernames, roles, and join dates.",
    schema: objectSchema({
      query: STR("Search by username/display name (optional)."),
      limit: INT("Max results, 1-100 (default 25).", { minimum: 1, maximum: 100 }),
    }),
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const limit = typeof args.limit === "number" ? Math.min(100, Math.max(1, args.limit)) : 25;
      let members: GuildMember[];
      if (typeof args.query === "string" && args.query.trim()) {
        const found = await guild.members.fetch({ query: args.query.trim(), limit });
        members = [...found.values()];
      } else {
        if (guild.members.cache.size < limit) {
          await guild.members.fetch({ limit }).catch(() => undefined);
        }
        members = [...guild.members.cache.values()].slice(0, limit);
      }
      return { count: members.length, members: members.map(memberSummary) };
    },
  },
  {
    name: "get_member",
    description: "Get one member's profile, roles, and join date.",
    schema: objectSchema({ member: STR("Member id, username, or @mention.") }, ["member"]),
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const member = await resolveMember(guild, String(args.member));
      return memberSummary(member);
    },
  },
  {
    name: "timeout_member",
    description: "Time a member out (mute) for N minutes. Use 0 minutes to lift an existing timeout.",
    schema: objectSchema(
      {
        member: STR("Member id, username, or @mention."),
        minutes: INT("Timeout length in minutes, 0-40320. 0 removes it.", { minimum: 0, maximum: 40320 }),
        reason: STR("Audit-log reason (optional)."),
      },
      ["member", "minutes"],
    ),
    write: true,
    requires: PermissionFlagsBits.ModerateMembers,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const member = await resolveMember(guild, String(args.member));
      ensureBotPermissions(guild, null, [PermissionFlagsBits.ModerateMembers], "time members out");
      ensureActorPermissions(ctx, null, [PermissionFlagsBits.ModerateMembers], "time members out");
      const minutes = Number(args.minutes);
      if (minutes > 0) assertModeratable(guild, member, "time out");
      await member.timeout(
        minutes > 0 ? minutes * 60_000 : null,
        String(args.reason ?? `Timed out by ${ctx.userName} via M1`),
      );
      return { member: member.user.username, minutes, result: minutes > 0 ? "timed out" : "timeout lifted" };
    },
  },
  {
    name: "kick_member",
    description: "Kick a member from the server. Destructive: requires owner confirmation.",
    schema: objectSchema(
      { member: STR("Member id, username, or @mention."), reason: STR("Audit-log reason (optional).") },
      ["member"],
    ),
    write: true,
    destructive: true,
    requires: PermissionFlagsBits.KickMembers,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const member = await resolveMember(guild, String(args.member));
      ensureBotPermissions(guild, null, [PermissionFlagsBits.KickMembers], "kick members");
      ensureActorPermissions(ctx, null, [PermissionFlagsBits.KickMembers], "kick members");
      assertModeratable(guild, member, "kick");
      const name = member.user.username;
      await member.kick(String(args.reason ?? `Kicked by ${ctx.userName} via M1`));
      return { kicked: name, id: member.id };
    },
  },
  {
    name: "ban_member",
    description: "Ban a member and optionally delete recent messages. Destructive: requires owner confirmation.",
    schema: objectSchema(
      {
        member: STR("Member id, username, or @mention."),
        reason: STR("Audit-log reason (optional)."),
        delete_message_seconds: INT("Delete this many seconds of recent messages, 0-604800 (optional).", {
          minimum: 0,
          maximum: 604800,
        }),
      },
      ["member"],
    ),
    write: true,
    destructive: true,
    requires: PermissionFlagsBits.BanMembers,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const member = await resolveMember(guild, String(args.member));
      ensureBotPermissions(guild, null, [PermissionFlagsBits.BanMembers], "ban members");
      ensureActorPermissions(ctx, null, [PermissionFlagsBits.BanMembers], "ban members");
      assertModeratable(guild, member, "ban");
      const name = member.user.username;
      await guild.members.ban(member.id, {
        reason: String(args.reason ?? `Banned by ${ctx.userName} via M1`),
        deleteMessageSeconds: typeof args.delete_message_seconds === "number" ? args.delete_message_seconds : 0,
      });
      return { banned: name, id: member.id };
    },
  },
  {
    name: "unban_member",
    description: "Lift a ban by user id.",
    schema: objectSchema(
      { user_id: STR("User id to unban."), reason: STR("Audit-log reason (optional).") },
      ["user_id"],
    ),
    write: true,
    requires: PermissionFlagsBits.BanMembers,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const userId = resolveUserId(String(args.user_id));
      ensureBotPermissions(guild, null, [PermissionFlagsBits.BanMembers], "unban members");
      ensureActorPermissions(ctx, null, [PermissionFlagsBits.BanMembers], "unban members");
      await guild.members.unban(userId, String(args.reason ?? `Unbanned by ${ctx.userName} via M1`));
      return { unbanned: userId };
    },
  },
  {
    name: "list_bans",
    description: "List current bans (user id, username, reason).",
    schema: objectSchema({ limit: INT("Max results, 1-100 (default 50).", { minimum: 1, maximum: 100 }) }),
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      ensureActorPermissions(ctx, null, [PermissionFlagsBits.BanMembers], "view banned users");
      const limit = typeof args.limit === "number" ? args.limit : 50;
      const bans = await guild.bans.fetch({ limit });
      return {
        count: bans.size,
        bans: [...bans.values()].map((b) => ({ user_id: b.user.id, username: b.user.username, reason: b.reason })),
      };
    },
  },
  {
    name: "move_member",
    description: "Move a member to a voice channel (or disconnect them with channel='none').",
    schema: objectSchema(
      { member: STR("Member id, username, or @mention."), channel: STR("Voice channel name/id, or 'none' to disconnect.") },
      ["member", "channel"],
    ),
    write: true,
    requires: PermissionFlagsBits.MoveMembers,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const member = await resolveMember(guild, String(args.member));
      ensureBotPermissions(guild, null, [PermissionFlagsBits.MoveMembers], "move members");
      ensureActorPermissions(ctx, null, [PermissionFlagsBits.MoveMembers], "move members");
      if (!member.voice.channelId) throw new ToolError(`${member.user.username} is not in a voice channel.`);
      const raw = String(args.channel);
      if (/^(none|disconnect|off)$/i.test(raw)) {
        await member.voice.disconnect(`Disconnected by ${ctx.userName} via M1`);
        return { member: member.user.username, result: "disconnected" };
      }
      const channel = resolveChannel(guild, raw);
      if (!channel.isVoiceBased()) throw new ToolError(`"${raw}" is not a voice channel.`);
      await member.voice.setChannel(channel, `Moved by ${ctx.userName} via M1`);
      return { member: member.user.username, moved_to: channel.name };
    },
  },
];

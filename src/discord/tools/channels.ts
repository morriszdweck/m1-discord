import {
  ChannelType,
  PermissionFlagsBits,
  type GuildBasedChannel,
} from "discord.js";
import { BOOL, INT, STR, STR_ARR, objectSchema } from "../../agent/schema.js";
import {
  canActorView,
  ensureActorPermissions,
  ensureBotPermissions,
  permissionBits,
  permissionNameList,
  requireGuild,
  resolvePermissionTarget,
} from "../guards.js";
import { resolveChannel } from "../resolve.js";
import { ToolError, type ToolContext, type ToolDef } from "./types.js";

/* eslint-disable @typescript-eslint/no-explicit-any */

function channelTypeName(type: ChannelType): string {
  switch (type) {
    case ChannelType.GuildText:
      return "text";
    case ChannelType.GuildVoice:
      return "voice";
    case ChannelType.GuildCategory:
      return "category";
    case ChannelType.GuildAnnouncement:
      return "announcement";
    case ChannelType.GuildForum:
      return "forum";
    case ChannelType.GuildStageVoice:
      return "stage";
    case ChannelType.PublicThread:
      return "public_thread";
    case ChannelType.PrivateThread:
      return "private_thread";
    default:
      return "other";
  }
}

function parseChannelType(raw: string | undefined): ChannelType {
  switch ((raw ?? "text").toLowerCase()) {
    case "text":
      return ChannelType.GuildText;
    case "voice":
      return ChannelType.GuildVoice;
    case "category":
      return ChannelType.GuildCategory;
    case "announcement":
    case "news":
      return ChannelType.GuildAnnouncement;
    case "forum":
      return ChannelType.GuildForum;
    case "stage":
      return ChannelType.GuildStageVoice;
    default:
      throw new ToolError(`Unknown channel type "${raw}". Use text, voice, category, announcement, forum, or stage.`);
  }
}

/** Compact listing entry: only fields that are set, so 100+ channels stay cheap in tokens. */
function summary(channel: any) {
  const out: Record<string, unknown> = { id: channel.id, name: channel.name, type: channelTypeName(channel.type) };
  if (channel.parent?.name) out.category = channel.parent.name;
  if (typeof channel.position === "number") out.position = channel.position;
  const topic = typeof channel.topic === "string" ? channel.topic.trim().slice(0, 120) : "";
  if (topic) out.topic = topic;
  if (channel.nsfw === true) out.nsfw = true;
  if (typeof channel.rateLimitPerUser === "number" && channel.rateLimitPerUser > 0) out.slowmode_seconds = channel.rateLimitPerUser;
  if (typeof channel.userLimit === "number" && channel.userLimit > 0) out.user_limit = channel.userLimit;
  return out;
}

function getChannel(ctx: ToolContext, ref?: string): any {
  const guild = requireGuild(ctx);
  const channel = resolveChannel(guild, ref ?? ctx.channelId);
  if (channel.isThread()) {
    throw new ToolError(`"${channel.name}" is a thread. Use the thread tools (create_thread, archive_thread) for threads.`);
  }
  return channel;
}

function findParent(guild: ReturnType<typeof requireGuild>, ref: string | undefined): any | null {
  if (!ref) return null;
  const channel = resolveChannel(guild, ref);
  if (channel.type !== ChannelType.GuildCategory) throw new ToolError(`"${ref}" is not a category.`);
  return channel;
}

export const channelTools: ToolDef[] = [
  {
    name: "list_channels",
    description: "List the server's channels and categories with ids, types, categories, and positions.",
    schema: objectSchema({}),
    execute: async (ctx) => {
      const guild = requireGuild(ctx);
      const channels = [...guild.channels.cache.values()]
        .filter((c) => !c.isThread() && canActorView(ctx, c))
        .map((c) => c as any)
        .sort((a, b) => a.position - b.position || a.rawPosition - b.rawPosition)
        .map((c) => summary(c));
      return { count: channels.length, channels };
    },
  },
  {
    name: "get_channel",
    description: "Get details for one channel: topic, slowmode, nsfw, category, and permission overwrite targets.",
    schema: objectSchema({ channel: STR("Channel id, name, or #mention.") }, ["channel"]),
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const channel = getChannel(ctx, String(args.channel));
      if (!canActorView(ctx, channel)) throw new ToolError("You don't have access to that channel in Discord.");
      const overwrites = [...(channel.permissionOverwrites?.cache?.values() ?? [])].map((o: any) => ({
        target_id: o.id,
        target_type: o.type === 0 ? "role" : "member",
        target_name:
          o.type === 0
            ? guild.roles.cache.get(o.id)?.name ?? "@everyone"
            : guild.members.cache.get(o.id)?.user.username ?? o.id,
      }));
      return { ...summary(channel), overwrites };
    },
  },
  {
    name: "create_channel",
    description:
      "Create a text, voice, category, announcement, forum, or stage channel. Optionally set category, topic, slowmode, nsfw, user limit.",
    schema: objectSchema(
      {
        name: STR("Channel name (Discord will lowercase/normalize it)."),
        type: STR("text | voice | category | announcement | forum | stage", {
          enum: ["text", "voice", "category", "announcement", "forum", "stage"],
        }),
        category: STR("Parent category name or id (optional)."),
        topic: STR("Text channel topic (optional)."),
        nsfw: BOOL("Mark as age-restricted (optional)."),
        slowmode_seconds: INT("Slowmode in seconds, 0-21600 (optional).", { minimum: 0, maximum: 21600 }),
        user_limit: INT("Voice channel user limit, 0 = unlimited (optional).", { minimum: 0, maximum: 99 }),
        position: INT("Sort position (optional).", { minimum: 0, maximum: 500 }),
      },
      ["name"],
    ),
    write: true,
    requires: PermissionFlagsBits.ManageChannels,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      ensureBotPermissions(guild, null, [PermissionFlagsBits.ManageChannels], "create channels");
      ensureActorPermissions(ctx, null, [PermissionFlagsBits.ManageChannels], "create channels");

      const type = parseChannelType(args.type ? String(args.type) : "text");
      const parent = findParent(guild, args.category ? String(args.category) : undefined);
      const created: any = await guild.channels.create({
        name: String(args.name),
        type,
        parent: parent?.id,
        topic: type === ChannelType.GuildText && args.topic ? String(args.topic) : undefined,
        nsfw: args.nsfw === undefined ? undefined : Boolean(args.nsfw),
        rateLimitPerUser: args.slowmode_seconds === undefined ? undefined : Number(args.slowmode_seconds),
        userLimit: args.user_limit === undefined ? undefined : Number(args.user_limit),
        position: args.position === undefined ? undefined : Number(args.position),
        reason: `Requested by ${ctx.userName} via M1`,
      } as any);
      return { created: summary(created) };
    },
  },
  {
    name: "edit_channel",
    description: "Rename a channel or change its topic, slowmode, nsfw flag, category, or position.",
    schema: objectSchema(
      {
        channel: STR("Channel id, name, or #mention."),
        name: STR("New name (optional)."),
        topic: STR("New topic (optional)."),
        nsfw: BOOL("Age-restricted flag (optional)."),
        slowmode_seconds: INT("Slowmode seconds, 0-21600 (optional).", { minimum: 0, maximum: 21600 }),
        category: STR("Move into this category name/id, or 'none' to remove the parent."),
        position: INT("New sort position (optional).", { minimum: 0, maximum: 500 }),
      },
      ["channel"],
    ),
    write: true,
    requires: PermissionFlagsBits.ManageChannels,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const channel = getChannel(ctx, String(args.channel));
      ensureBotPermissions(guild, channel, [PermissionFlagsBits.ManageChannels], "edit that channel");
      ensureActorPermissions(ctx, channel, [PermissionFlagsBits.ManageChannels], "edit that channel");

      const patch: Record<string, unknown> = { reason: `Requested by ${ctx.userName} via M1` };
      if (args.name !== undefined) patch.name = String(args.name);
      if (args.topic !== undefined && typeof channel.setTopic === "function") patch.topic = String(args.topic);
      if (args.nsfw !== undefined && typeof channel.setNSFW === "function") patch.nsfw = Boolean(args.nsfw);
      if (args.slowmode_seconds !== undefined && typeof channel.setRateLimitPerUser === "function") {
        patch.rateLimitPerUser = Number(args.slowmode_seconds);
      }
      if (Object.keys(patch).length > 1) await channel.edit(patch);

      if (args.category !== undefined) {
        const raw = String(args.category);
        const parent = /^(none|no|off)$/i.test(raw) ? null : findParent(guild, raw);
        await (channel as any).setParent(parent?.id ?? null, { lockPermissions: false, reason: `Requested by ${ctx.userName} via M1` });
      }
      if (args.position !== undefined) await channel.setPosition(Number(args.position));
      return { updated: summary(resolveChannel(guild, channel.id)) };
    },
  },
  {
    name: "delete_channel",
    description: "Permanently delete a channel. Destructive: requires owner confirmation.",
    schema: objectSchema(
      { channel: STR("Channel id, name, or #mention."), reason: STR("Why it is being deleted (optional).") },
      ["channel"],
    ),
    write: true,
    destructive: true,
    requires: PermissionFlagsBits.ManageChannels,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const channel = getChannel(ctx, String(args.channel));
      ensureBotPermissions(guild, channel, [PermissionFlagsBits.ManageChannels], "delete that channel");
      ensureActorPermissions(ctx, channel, [PermissionFlagsBits.ManageChannels], "delete that channel");
      const label = `#${channel.name}`;
      await channel.delete(args.reason ? String(args.reason) : `Deleted by ${ctx.userName} via M1`);
      return { deleted: label, id: channel.id };
    },
  },
  {
    name: "set_channel_permissions",
    description:
      "Change permission overwrites for a role, member, or @everyone on one channel. mode=overwrite applies allow/deny; mode=reset removes the overwrite; lock/unlock toggles @everyone sending.",
    schema: objectSchema(
      {
        channel: STR("Channel id, name, or #mention."),
        target: STR("Role/member name, id, mention, or 'everyone'."),
        target_type: STR("role | member | everyone (optional; inferred).", { enum: ["role", "member", "everyone"] }),
        allow: STR_ARR('Permission names to allow, e.g. ["ViewChannel","SendMessages"].'),
        deny: STR_ARR("Permission names to deny."),
        mode: STR("overwrite | reset | lock | unlock", { enum: ["overwrite", "reset", "lock", "unlock"] }),
      },
      ["channel", "target"],
    ),
    write: true,
    requires: PermissionFlagsBits.ManageRoles,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const channel = getChannel(ctx, String(args.channel));
      ensureBotPermissions(
        guild,
        channel,
        [PermissionFlagsBits.ManageRoles, PermissionFlagsBits.ManageChannels],
        "edit channel permissions",
      );
      ensureActorPermissions(ctx, channel, [PermissionFlagsBits.ManageRoles], "edit channel permissions");

      const target = resolvePermissionTarget(guild, String(args.target), args.target_type ? String(args.target_type) : undefined);
      const targetId = target.id;
      const mode = (args.mode ? String(args.mode) : "overwrite") as "overwrite" | "reset" | "lock" | "unlock";
      const reason = `Requested by ${ctx.userName} via M1`;

      if (mode === "reset") {
        await (channel as any).permissionOverwrites.delete(targetId, reason);
        return { channel: channel.name, target: target.name, mode, result: "overwrite removed" };
      }

      if (mode === "lock" || mode === "unlock") {
        const options = {
          ViewChannel: true,
          SendMessages: mode === "unlock",
          AddReactions: mode === "unlock",
          CreatePublicThreads: mode === "unlock",
          CreatePrivateThreads: mode === "unlock",
          SendMessagesInThreads: mode === "unlock",
          Speak: mode === "unlock",
        } as Record<string, boolean>;
        await (channel as any).permissionOverwrites.edit(guild.roles.everyone.id, options, { reason });
        return { channel: channel.name, target: "@everyone", mode, result: mode === "lock" ? "channel locked" : "channel unlocked" };
      }

      const allowBits = permissionBits(args.allow as string[] | undefined);
      const denyBits = permissionBits(args.deny as string[] | undefined);
      if (allowBits === 0n && denyBits === 0n) {
        throw new ToolError("Provide at least one permission in allow or deny.");
      }
      const overwrite: Record<string, boolean> = {};
      for (const [name, bit] of Object.entries(PermissionFlagsBits as unknown as Record<string, bigint>)) {
        if (typeof bit !== "bigint" || bit === 0n) continue;
        if (allowBits && (allowBits & bit) === bit) overwrite[name] = true;
        if (denyBits && (denyBits & bit) === bit) overwrite[name] = false;
      }
      await (channel as any).permissionOverwrites.edit(targetId, overwrite, { reason });
      return { channel: channel.name, target: target.name, allow: args.allow ?? [], deny: args.deny ?? [] };
    },
  },
];

export type { GuildBasedChannel };

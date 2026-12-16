import {
  PermissionFlagsBits,
  type Guild,
  type GuildBasedChannel,
  type GuildMember,
} from "discord.js";
import { ToolError, type ToolContext } from "./tools/types.js";

export function isSnowflake(value: string): boolean {
  return /^\d{15,25}$/.test(value.trim());
}

export function requireGuild(ctx: ToolContext): Guild {
  if (!ctx.guild) throw new ToolError("That only works inside a server, not in DMs.");
  return ctx.guild;
}

export function requireTrusted(ctx: ToolContext): void {
  if (ctx.isOwner || ctx.isTrusted) return;
  throw new ToolError(
    "Only the owner (or a user the owner marked trusted) can make changes like that. You can still answer questions and chat.",
  );
}

export function requireActorMember(ctx: ToolContext): GuildMember {
  if (!ctx.member) throw new ToolError("I could not resolve your server membership.");
  return ctx.member;
}

function missing(bot: GuildMember, bits: bigint[], where?: string): string[] {
  return bits
    .filter((bit) => !bot.permissions.has(bit))
    .flatMap((bit) => permissionNameList(bit));
}

/** Throws a user-readable error when the bot itself cannot perform an operation. */
export function ensureBotPermissions(
  guild: Guild,
  channel: GuildBasedChannel | null,
  bits: bigint[],
  what: string,
): void {
  const me = guild.members.me;
  if (!me) throw new ToolError("I am still syncing with this server; try again in a moment.");
  const perms = channel ? channel.permissionsFor(me) : me.permissions;
  const absent = bits.filter((bit) => !perms.has(bit)).flatMap((bit) => permissionNameList(bit));
  if (absent.length > 0) {
    throw new ToolError(`I need the ${[...new Set(absent)].join(", ")} permission to ${what}.`);
  }
}

/** True when the actor owns the guild or holds Administrator there. */
export function actorIsGuildAdmin(ctx: ToolContext, member: GuildMember): boolean {
  if (!ctx.guild) return false;
  return member.id === ctx.guild.ownerId || member.permissions.has(PermissionFlagsBits.Administrator);
}

function actorMissingPermissions(ctx: ToolContext, channel: GuildBasedChannel | null, bits: bigint[]): string[] {
  const member = requireActorMember(ctx);
  if (actorIsGuildAdmin(ctx, member)) return [];
  let perms = member.permissions;
  if (channel) {
    try {
      const inChannel = channel.permissionsFor(member);
      if (inChannel) perms = inChannel;
    } catch {
      /* fall back to guild-level permissions */
    }
  }
  const absent = bits.filter((bit) => !perms.has(bit)).flatMap((bit) => permissionNameList(bit));
  return [...new Set(absent)];
}

/**
 * Permission-aware check against the person talking to M1 (never bypassed by "owner" status:
 * even the bot owner can only make M1 do what they could do in Discord themselves).
 */
export function ensureActorPermissions(
  ctx: ToolContext,
  channel: GuildBasedChannel | null,
  bits: bigint[],
  what: string,
): void {
  const absent = actorMissingPermissions(ctx, channel, bits);
  if (absent.length > 0) {
    throw new ToolError(`You need the ${absent.join(", ")} permission to ${what}.`);
  }
}

/** Whether the person talking to M1 can see this channel in Discord. */
export function canActorView(ctx: ToolContext, channel: GuildBasedChannel): boolean {
  if (!ctx.guild) return true;
  try {
    return actorMissingPermissions(ctx, channel, [PermissionFlagsBits.ViewChannel]).length === 0;
  } catch {
    return false;
  }
}

export function permissionBits(names: string[] | undefined): bigint {
  if (!names?.length) return 0n;
  let bits = 0n;
  for (const raw of names) {
    const name = raw.trim().replace(/\s+/g, "");
    const value = (PermissionFlagsBits as unknown as Record<string, bigint | undefined>)[name];
    if (value === undefined) {
      throw new ToolError(
        `Unknown permission "${raw}". Use names like ViewChannel, SendMessages, ManageChannels, ManageRoles, ManageMessages, KickMembers, BanMembers, ModerateMembers.`,
      );
    }
    bits |= value;
  }
  return bits;
}

export function permissionNameList(bits: bigint): string[] {
  const names: string[] = [];
  for (const [name, value] of Object.entries(PermissionFlagsBits as unknown as Record<string, bigint>)) {
    if (typeof value === "bigint" && value !== 0n && (bits & value) === value) names.push(name);
  }
  return names;
}

export function resolvePermissionTarget(
  guild: Guild,
  ref: string,
  targetType?: string,
): { kind: "role" | "member" | "everyone"; id: string; name: string } {
  const raw = ref.trim();
  if (raw === "@everyone" || raw.toLowerCase() === "everyone" || targetType === "everyone") {
    return { kind: "everyone", id: guild.id, name: "@everyone" };
  }

  const roleMention = /^<@&(\d{15,25})>$/.exec(raw)?.[1];
  const memberMention = /^<@!?(\d{15,25})>$/.exec(raw)?.[1];

  const roleId = roleMention ?? (targetType === "role" && isSnowflake(raw) ? raw : null);
  if (roleId) {
    const role = guild.roles.cache.get(roleId);
    if (!role) throw new ToolError(`No role with id ${roleId}.`);
    return { kind: "role", id: role.id, name: role.name };
  }

  const memberId = memberMention ?? (targetType === "member" && isSnowflake(raw) ? raw : null);
  if (memberId) {
    const member = guild.members.cache.get(memberId);
    if (!member) throw new ToolError(`No member with id ${memberId}.`);
    return { kind: "member", id: member.id, name: member.user.username };
  }

  const needle = raw.replace(/^@/, "").toLowerCase();
  const roleMatch = guild.roles.cache.find((r) => r.name.toLowerCase() === needle);
  const memberMatch = guild.members.cache.find(
    (m) =>
      m.user.username.toLowerCase() === needle ||
      m.displayName.toLowerCase() === needle ||
      (m.nickname ?? "").toLowerCase() === needle,
  );

  if (targetType === "role" && roleMatch) return { kind: "role", id: roleMatch.id, name: roleMatch.name };
  if (targetType === "member" && memberMatch) {
    return { kind: "member", id: memberMatch.id, name: memberMatch.user.username };
  }
  if (roleMatch && !memberMatch) return { kind: "role", id: roleMatch.id, name: roleMatch.name };
  if (memberMatch && !roleMatch) return { kind: "member", id: memberMatch.id, name: memberMatch.user.username };
  if (roleMatch && memberMatch) {
    throw new ToolError(`"${raw}" matches both a role and a member. Pass target_type role|member.`);
  }
  throw new ToolError(`No role or member named "${raw}".`);
}

import {
  ChannelType,
  PermissionFlagsBits,
  type Guild,
  type GuildBasedChannel,
  type GuildMember,
  type Role,
  type TextBasedChannel,
} from "discord.js";
import { ToolError } from "./tools/types.js";

const MENTION_CHANNEL = /^<#(\d{15,25})>$/;
const MENTION_USER = /^<@!?(\d{15,25})>$/;
const MENTION_ROLE = /^<@&(\d{15,25})>$/;

function clean(ref: string): string {
  return ref.trim().replace(/^#/, "");
}

export function resolveChannel(guild: Guild, ref: string): GuildBasedChannel {
  const raw = ref.trim();
  const id = MENTION_CHANNEL.exec(raw)?.[1] ?? (/^\d{15,25}$/.test(raw) ? raw : null);
  if (id) {
    const channel = guild.channels.cache.get(id);
    if (channel) return channel;
    throw new ToolError(`No channel with id ${id} in this server.`);
  }

  const name = clean(raw).toLowerCase();
  const matches = guild.channels.cache.filter((c) => c.name.toLowerCase() === name);
  if (matches.size === 1) return matches.first() as GuildBasedChannel;
  if (matches.size > 1) {
    const text = matches.filter((c) => c.type === ChannelType.GuildText);
    if (text.size === 1) return text.first() as GuildBasedChannel;
    throw new ToolError(`Channel name "${name}" is ambiguous. Use the channel id.`);
  }
  throw new ToolError(`No channel named "${name}". Try list_channels first.`);
}

export function resolveTextChannel(guild: Guild, ref: string): TextBasedChannel {
  const channel = resolveChannel(guild, ref);
  if (!channel.isTextBased()) {
    throw new ToolError(`#${channel.name} is not a text channel.`);
  }
  return channel as TextBasedChannel;
}

export function resolveRole(guild: Guild, ref: string): Role {
  const raw = ref.trim();
  const id = MENTION_ROLE.exec(raw)?.[1] ?? (/^\d{15,25}$/.test(raw) ? raw : null);
  if (id) {
    const role = guild.roles.cache.get(id);
    if (role) return role;
    throw new ToolError(`No role with id ${id}.`);
  }

  const name = raw.replace(/^@/, "").toLowerCase();
  const matches = guild.roles.cache.filter((r) => r.name.toLowerCase() === name);
  if (matches.size === 1) return matches.first() as Role;
  if (matches.size > 1) throw new ToolError(`Role name "${name}" is ambiguous. Use the role id.`);
  throw new ToolError(`No role named "${name}". Try list_roles first.`);
}

export async function resolveMember(guild: Guild, ref: string): Promise<GuildMember> {
  const raw = ref.trim();
  const userId = MENTION_USER.exec(raw)?.[1] ?? (/^\d{15,25}$/.test(raw) ? raw : null);
  if (userId) {
    const cached = guild.members.cache.get(userId);
    if (cached) return cached;
    try {
      return await guild.members.fetch(userId);
    } catch {
      throw new ToolError(`No member with id ${userId}.`);
    }
  }

  const needle = raw.replace(/^@/, "").toLowerCase();
  const cachedMatch = guild.members.cache.find(
    (m) =>
      m.user.username.toLowerCase() === needle ||
      (m.nickname ?? "").toLowerCase() === needle ||
      m.displayName.toLowerCase() === needle,
  );
  if (cachedMatch) return cachedMatch;

  try {
    const results = await guild.members.fetch({ query: raw.replace(/^@/, ""), limit: 10 });
    if (results.size === 1) return results.first() as GuildMember;
    if (results.size > 1) {
      const exact = results.find(
        (m) =>
          m.user.username.toLowerCase() === needle ||
          (m.nickname ?? "").toLowerCase() === needle ||
          m.displayName.toLowerCase() === needle,
      );
      if (exact) return exact;
      throw new ToolError(`Multiple members match "${raw}". Use their user id.`);
    }
  } catch (err) {
    if (err instanceof ToolError) throw err;
  }
  throw new ToolError(`No member matching "${raw}".`);
}

export function resolveUserId(ref: string): string {
  const raw = ref.trim();
  const id = MENTION_USER.exec(raw)?.[1] ?? (/^\d{15,25}$/.test(raw) ? raw : null);
  if (!id) throw new ToolError(`"${ref}" is not a user id or mention.`);
  return id;
}

export function isTextBasedChannel(channel: unknown): channel is TextBasedChannel {
  return Boolean(channel && typeof (channel as TextBasedChannel).isTextBased === "function" && (channel as TextBasedChannel).isTextBased());
}

export function requireGuild(guild: Guild | null): Guild {
  if (!guild) throw new ToolError("This tool only works inside a server.");
  return guild;
}

export function parsePermissions(names: string[] | undefined): bigint | undefined {
  if (!names || names.length === 0) return undefined;
  let bits = 0n;
  const unknown: string[] = [];
  for (const raw of names) {
    const name = raw.trim();
    const value = (PermissionFlagsBits as unknown as Record<string, bigint | undefined>)[name];
    if (value === undefined) {
      unknown.push(name);
      continue;
    }
    bits |= value;
  }
  if (unknown.length > 0) {
    throw new ToolError(
      `Unknown permission(s): ${unknown.join(", ")}. Use names like ViewChannel, SendMessages, ManageChannels, ManageRoles, KickMembers, BanMembers, ModerateMembers, ManageMessages.`,
    );
  }
  return bits;
}

export function permissionNames(bits: bigint): string[] {
  return Object.entries(PermissionFlagsBits as unknown as Record<string, bigint>)
    .filter(([, value]) => typeof value === "bigint" && (bits & value) === value)
    .map(([name]) => name);
}

export function ensureBotPermission(guild: Guild, permission: bigint, what: string): void {
  const me = guild.members.me;
  if (!me) throw new ToolError("I am not cached as a member of this server yet.");
  if (!me.permissions.has(permission)) {
    const names = permissionNames(permission).join(", ");
    throw new ToolError(`I lack the ${names} permission, so I cannot ${what}.`);
  }
}

export function ensureActorPermission(member: GuildMember | null, permission: bigint, what: string): void {
  if (!member) throw new ToolError(`You need to be in the server to ${what}.`);
  if (!member.permissions.has(permission)) {
    const names = permissionNames(permission).join(", ");
    throw new ToolError(`You need the ${names} permission to ${what}.`);
  }
}

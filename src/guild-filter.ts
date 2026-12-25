import { Events, type Client, type Guild } from "discord.js";
import type { Logger } from "./logger.js";
import { shorten, toWellFormed } from "./text.js";

/**
 * Excluded servers. A guild is excluded when its name matches EXCLUDED_GUILD_NAMES or when its
 * ID was recorded as excluded earlier. When a name match is first seen (startup, join, or rename),
 * the guild ID is saved permanently in state.json, so a later rename does not lift the exclusion.
 * Excluded guilds are left immediately and ignored everywhere even if leaving fails: messages,
 * slash commands, scheduled tasks, watchers, heartbeat and scheduled work skip them silently.
 */

export interface ExcludedGuildRef {
  id?: string;
  name?: string | null;
}

/** Loose name key: case, spacing, punctuation, compatibility forms and zero-width marks ignored. */
export function normalizeGuildName(name: string | null | undefined): string {
  return toWellFormed(String(name ?? ""))
    .normalize("NFKC")
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

export function isExcludedGuildName(name: string | null | undefined, excluded: readonly string[] | undefined): boolean {
  if (!excluded || excluded.length === 0) return false;
  const target = normalizeGuildName(name);
  if (!target) return false;
  return excluded.some((entry) => {
    const key = normalizeGuildName(entry);
    return key.length > 0 && key === target;
  });
}

/** Excluded by permanent guild ID, or by name when the ID is not recorded yet. */
export function isExcludedGuild(
  guild: ExcludedGuildRef | null | undefined,
  excludedNames: readonly string[] | undefined,
  excludedIds?: ReadonlySet<string> | undefined,
): boolean {
  if (!guild) return false;
  if (guild.id && excludedIds?.has(guild.id)) return true;
  return isExcludedGuildName(guild.name, excludedNames);
}

/** Number of guilds M1 actually serves (excluded guilds are not counted). */
export function activeGuildCount(
  guilds: Iterable<ExcludedGuildRef>,
  excludedNames: readonly string[] | undefined,
  excludedIds?: ReadonlySet<string> | undefined,
): number {
  let count = 0;
  for (const guild of guilds) {
    if (!isExcludedGuild(guild, excludedNames, excludedIds)) count += 1;
  }
  return count;
}

const leaving = new Set<string>();

/** Leave one excluded guild. Logs only the guild id and a neutral message. */
export async function leaveExcludedGuild(guild: Guild, logger: Logger): Promise<boolean> {
  const id = guild.id;
  if (leaving.has(id)) return false;
  leaving.add(id);
  try {
    await guild.leave();
    logger.info("left excluded server", { guildId: id });
    return true;
  } catch (err) {
    logger.warn("could not leave excluded server", { guildId: id, err: shorten((err as Error).message, 160) });
    return false;
  } finally {
    leaving.delete(id);
  }
}

export interface ExcludedGuildPolicy {
  /** EXCLUDED_GUILD_NAMES: name triggers that record a guild ID permanently. */
  names: readonly string[] | undefined;
  /** Live set of permanently excluded guild IDs (shared with Runtime). */
  ids: Set<string>;
  /** Persist a newly recorded guild ID (Store.excludeGuild). */
  persistId?: (guildId: string) => Promise<unknown>;
  logger: Logger;
}

/**
 * If the guild is excluded (by name or recorded ID), make sure a name match is recorded
 * permanently and return true. Returns false for normal guilds.
 */
export async function markExcludedGuild(guild: ExcludedGuildRef, policy: ExcludedGuildPolicy): Promise<boolean> {
  const byName = isExcludedGuildName(guild.name, policy.names);
  const id = guild.id;
  const byId = Boolean(id && policy.ids.has(id));
  if (!byName && !byId) return false;
  if (byName && id && !byId) {
    // Add to the live set first so every request path blocks the guild while the ID is persisted.
    policy.ids.add(id);
    if (policy.persistId) {
      try {
        await policy.persistId(id);
      } catch (err) {
        policy.logger.warn("could not record excluded server", {
          guildId: id,
          err: shorten((err as Error).message, 160),
        });
      }
    }
  }
  return true;
}

/** Record and leave every currently cached guild that is excluded by name or by saved ID. */
export async function leaveExcludedGuilds(
  client: Pick<Client, "guilds">,
  policy: ExcludedGuildPolicy,
): Promise<string[]> {
  const left: string[] = [];
  const hasNames = Boolean(policy.names && policy.names.length > 0);
  if (!hasNames && policy.ids.size === 0) return left;
  for (const guild of [...client.guilds.cache.values()]) {
    if (!(await markExcludedGuild(guild, policy))) continue;
    if (await leaveExcludedGuild(guild, policy.logger)) left.push(guild.id);
  }
  return left;
}

/**
 * Leave immediately whenever a guild is joined or renamed into an excluded state. A recorded ID
 * keeps matching after any rename, so re-joining a previously excluded server also leaves.
 */
export function watchExcludedGuilds(client: Pick<Client, "on">, policy: ExcludedGuildPolicy): void {
  const hasNames = Boolean(policy.names && policy.names.length > 0);
  if (!hasNames && policy.ids.size === 0) return;
  const handle = async (guild: Guild): Promise<void> => {
    if (!(await markExcludedGuild(guild, policy))) return;
    await leaveExcludedGuild(guild, policy.logger);
  };
  client.on(Events.GuildCreate, (guild) => {
    void handle(guild);
  });
  client.on(Events.GuildUpdate, (_oldGuild, newGuild) => {
    void handle(newGuild);
  });
}

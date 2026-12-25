import { ChannelType, PermissionFlagsBits, type Guild, type GuildBasedChannel } from "discord.js";
import { runTurn } from "./agent/loop.js";
import { beginRun, endRun } from "./control.js";
import { buildSystemPrompt } from "./agent/prompt.js";
import { buildToolContext, replyToChannel, type Invocation } from "./discord/router.js";
import type { Runtime } from "./runtime.js";
import { isExcludedGuild } from "./guild-filter.js";
import { formatLocal, localDateKey } from "./schedule.js";

const busy = new Set<string>();

export interface HeartbeatResult {
  ran: boolean;
  guildId: string;
  channelId?: string;
  reason?: string;
}

function canPost(guild: Guild, channel: unknown): boolean {
  const ch = channel as { isTextBased?: () => boolean; isThread?: () => boolean; permissionsFor?: (m: unknown) => { has(b: bigint): boolean } | null };
  if (!ch || typeof ch.isTextBased !== "function" || !ch.isTextBased()) return false;
  if (typeof ch.isThread === "function" && ch.isThread()) return false;
  const me = guild.members.me;
  if (!me) return false;
  try {
    const perms = ch.permissionsFor?.(me);
    if (perms && !perms.has(PermissionFlagsBits.SendMessages)) return false;
  } catch {
    /* fall through: let the send attempt decide */
  }
  return true;
}

/** Configured channel → most recently active channel → system channel → first writable text channel. */
export async function resolveHeartbeatChannel(
  runtime: Runtime,
  guild: Guild,
  configuredChannelId: string | null,
): Promise<GuildBasedChannel | null> {
  const get = async (id: string | null | undefined): Promise<GuildBasedChannel | null> => {
    if (!id) return null;
    const cached = guild.channels.cache.get(id);
    if (cached) return cached;
    try {
      return await guild.channels.fetch(id);
    } catch {
      return null;
    }
  };

  if (configuredChannelId) {
    const ch = await get(configuredChannelId);
    if (ch && canPost(guild, ch)) return ch;
    runtime.logger.warn("heartbeat channel unavailable; falling back to auto", { guildId: guild.id, channelId: configuredChannelId });
  }
  const active = await get(await runtime.store.activeChannel(guild.id));
  if (active && canPost(guild, active)) return active;
  if (guild.systemChannel && canPost(guild, guild.systemChannel)) return guild.systemChannel;
  const fallback = [...guild.channels.cache.values()]
    .filter((c) => (c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement) && c.id !== guild.rulesChannelId)
    .sort((a, b) => (a as unknown as { rawPosition: number }).rawPosition - (b as unknown as { rawPosition: number }).rawPosition)
    .find((c) => canPost(guild, c));
  return fallback ?? null;
}

export function heartbeatUserPrompt(guildName: string, date: string): string {
  return [
    `[DAILY HEARTBEAT — ${date} — automatic, no human is typing right now]`,
    `Do a light daily check-up of "${guildName}" and post a short report in this channel.`,
    "You are READ-ONLY in this run: you can look, not change. If something needs fixing, name it in the report so the owner can ask you to fix it.",
    "",
    "Keep it lean — at most about 10 tool calls:",
    "1. get_guild_info, list_channels, list_roles for a quick shape of the server.",
    "2. read_messages in the most recently active channels to catch unanswered questions, spam, rule-breaking, or anything odd.",
    "3. list_invites (and list_bans if useful) to spot stale or unexpected entries.",
    "",
    "Report format: start with \"**Daily check — <date>**\", then at most 5 short bullets: what you checked, anything that needs attention (with channel/role names), and one optional suggestion. If everything looks fine, say so in 1–2 lines. Never ping @everyone or @here, and do not quote private channels.",
  ].join("\n");
}

/** Runs one read-only heartbeat for a guild and posts the report. */
export async function runHeartbeat(runtime: Runtime, guild: Guild, opts: { manual?: boolean } = {}): Promise<HeartbeatResult> {
  if (isExcludedGuild(guild, runtime.config.excludedGuildNames, runtime.excludedGuildIds)) {
    return { ran: false, guildId: guild.id, reason: "skipped" };
  }
  const key = `heartbeat:${guild.id}`;
  if (busy.has(key)) return { ran: false, guildId: guild.id, reason: "already running" };
  busy.add(key);
  try {
    const config = await runtime.store.getConfig(guild.id);
    const channel = await resolveHeartbeatChannel(runtime, guild, config.heartbeatChannelId);
    if (!channel || !channel.isTextBased()) {
      runtime.logger.warn("heartbeat skipped: no writable channel", { guildId: guild.id });
      return { ran: false, guildId: guild.id, reason: "no writable channel" };
    }

    const today = formatLocal(new Date()).slice(0, 10);
    const inv: Invocation = {
      guild,
      guildId: guild.id,
      channel,
      channelId: channel.id,
      member: guild.members.me ?? null,
      authorId: runtime.client.user.id,
      authorName: "heartbeat",
      config,
    };
    const ctx = await buildToolContext(runtime, inv);
    const notes = (await runtime.store.listNotes(guild.id)).filter(
      (n) => n.scope === "guild" || (n.scope === "channel" && n.channelId === channel.id),
    );
    const transcript = await runtime.store.recentMessages(guild.id, channel.id, 10);
    const system = buildSystemPrompt({
      botName: runtime.client.user.username,
      botId: runtime.client.user.id,
      guildName: guild.name,
      channelName: "name" in channel ? String(channel.name) : "channel",
      actorName: "heartbeat",
      actorId: runtime.client.user.id,
      isOwner: false,
      isTrusted: false,
      persona: config.persona,
      notes,
      transcript,
      botPermissions: guild.members.me?.permissions.toArray() ?? [],
      mode: "heartbeat",
      attitude: config.attitude,
      botNickname: guild.members.me?.nickname ?? null,
      mood: config.mood,
    });

    const started = Date.now();
    const run = beginRun(guild.id, "the daily check-up");
    let result;
    try {
      result = await runTurn({
        llm: runtime.llm,
        ctx,
        system,
        user: heartbeatUserPrompt(guild.name, today),
        logger: runtime.logger.child({ guildId: guild.id, channelId: channel.id, heartbeat: true }),
        sessionId: `${guild.id}:heartbeat`,
        readOnly: true,
        signal: run.controller.signal,
        autoCompactTokens: runtime.config.autoCompactTokens,
      });
    } finally {
      endRun(run);
    }
    runtime.stats.turns += 1;
    runtime.stats.toolCalls += result.toolCalls;
    runtime.stats.promptTokens += result.usage.prompt;
    runtime.stats.completionTokens += result.usage.completion;

    if (result.stopped) {
      runtime.logger.info("heartbeat stopped", { guildId: guild.id, manual: Boolean(opts.manual) });
      return { ran: false, guildId: guild.id, reason: "stopped" };
    }

    await replyToChannel(runtime, channel, result.text);
    await runtime.store.appendMessage(guild.id, channel.id, {
      authorId: runtime.client.user.id,
      authorName: runtime.client.user.username,
      content: result.text,
      at: new Date().toISOString(),
      bot: true,
    });

    runtime.logger.info("heartbeat complete", {
      guildId: guild.id,
      channelId: channel.id,
      manual: Boolean(opts.manual),
      steps: result.steps,
      tools: result.toolCalls,
      ms: Date.now() - started,
      truncated: result.truncated || undefined,
    });
    return { ran: true, guildId: guild.id, channelId: channel.id };
  } catch (err) {
    runtime.stats.errors += 1;
    runtime.stats.lastError = (err as Error).message;
    runtime.stats.lastErrorAt = new Date().toISOString();
    runtime.logger.error("heartbeat failed", { guildId: guild.id, err: (err as Error).message });
    return { ran: false, guildId: guild.id, reason: (err as Error).message };
  } finally {
    busy.delete(key);
  }
}

/**
 * Daily check across all guilds. A guild runs once per local day, at or after its configured hour
 * (so a bot that was offline at 09:00 catches up on the next tick). The date is marked before the
 * run so a failing heartbeat cannot retry in a loop.
 */
export async function tickHeartbeat(
  runtime: Runtime,
  now: Date = new Date(),
  runner: (runtime: Runtime, guild: Guild) => Promise<HeartbeatResult> = (rt, g) => runHeartbeat(rt, g),
): Promise<string[]> {
  const ran: string[] = [];
  const today = localDateKey(now);
  for (const guild of runtime.client.guilds.cache.values()) {
    if (isExcludedGuild(guild, runtime.config.excludedGuildNames, runtime.excludedGuildIds)) continue;
    if (runtime.config.allowedGuildIds.length > 0 && !runtime.config.allowedGuildIds.includes(guild.id)) continue;
    try {
      const cfg = await runtime.store.getConfig(guild.id);
      if (!cfg.heartbeatEnabled) continue;
      if (cfg.lastHeartbeatDate === today) continue;
      if (now.getHours() < cfg.heartbeatHour) continue;
      await runtime.store.patchConfig(guild.id, { lastHeartbeatDate: today });
      const res = await runner(runtime, guild);
      if (res.ran) ran.push(guild.id);
    } catch (err) {
      runtime.logger.error("heartbeat tick failed", { guildId: guild.id, err: (err as Error).message });
    }
  }
  return ran;
}

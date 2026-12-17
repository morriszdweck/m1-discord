import { Events, type Guild, type GuildMember, type Message, type TextBasedChannel } from "discord.js";
import { runTurn } from "./agent/loop.js";
import { beginRun, endRun } from "./control.js";
import { limitNotice } from "./usage.js";
import { buildSystemPrompt } from "./agent/prompt.js";
import { buildToolContext, replyToChannel, type Invocation } from "./discord/router.js";
import type { Runtime } from "./runtime.js";
import type { Watcher } from "./store.js";

const running = new Set<string>();
const MAX_SEEN = 40;

/** Pure keyword test (exported for unit tests). */
export function keywordMatches(
  watcher: Pick<Watcher, "keywords" | "monitorChannelId">,
  channelId: string,
  content: string,
): boolean {
  if (watcher.monitorChannelId && watcher.monitorChannelId !== channelId) return false;
  const text = content.toLowerCase();
  return (watcher.keywords ?? []).some((k) => k.trim().length > 0 && text.includes(k.trim().toLowerCase()));
}

/** Heuristic: does this message read like a question that expects an answer? */
export function looksLikeQuestion(content: string): boolean {
  const t = content.trim();
  if (t.length < 8) return false;
  if (t.includes("?")) return true;
  return /\b(anyone|anybody|can someone|can anyone|help me|how do i|how to|where (is|are|do)|why (is|does|do)|what('s| is) the)\b/i.test(t);
}

function targetOf(guild: Guild, watcher: Watcher): (TextBasedChannel & { id: string; name?: string }) | null {
  if (!watcher.channelId) return null;
  const ch = guild.channels.cache.get(watcher.channelId);
  if (!ch || !ch.isTextBased() || ch.isThread()) return null;
  return ch as TextBasedChannel & { id: string; name?: string };
}

function cooldownActive(watcher: Watcher, now: number): boolean {
  if (!watcher.lastTriggeredAt) return false;
  const last = Date.parse(watcher.lastTriggeredAt);
  return Number.isFinite(last) && now - last < Math.max(0, watcher.cooldownMinutes) * 60_000;
}

/**
 * Runs a watcher's standing instruction through the agent loop as the user who created it,
 * then posts the reply in the watcher's channel (unless the reply starts with SKIP).
 */
export async function triggerWatcher(
  runtime: Runtime,
  guild: Guild,
  watcher: Watcher,
  triggerText: string,
  opts: { manual?: boolean } = {},
): Promise<boolean> {
  const key = `watcher:${watcher.id}`;
  if (running.has(key)) return false;
  const now = Date.now();
  if (!opts.manual && cooldownActive(watcher, now)) return false;
  const channel = targetOf(guild, watcher);
  if (!channel) {
    runtime.logger.warn("watcher skipped: target channel missing", { guildId: guild.id, watcherId: watcher.id });
    return false;
  }
  // Charge the watcher creator's token budget; skip quietly when it's used up.
  const preBudget = runtime.usage.blockReason(watcher.createdBy);
  if (preBudget) {
    runtime.logger.info("watcher skipped: token budget reached", {
      guildId: guild.id,
      watcherId: watcher.id,
      name: watcher.name,
      used: preBudget.used,
      limit: preBudget.limit,
    });
    return false;
  }
  running.add(key);
  // Record the trigger time first so the same event cannot fire twice in parallel ticks.
  await runtime.store.updateWatcher(guild.id, watcher.id, { lastTriggeredAt: new Date(now).toISOString() }).catch(() => null);

  try {
    const config = await runtime.store.getConfig(guild.id);
    const creator = await guild.members.fetch(watcher.createdBy).catch(() => null);
    const member = creator ?? guild.members.me ?? null;
    const inv: Invocation = {
      guild,
      guildId: guild.id,
      channel,
      channelId: channel.id,
      member,
      authorId: watcher.createdBy,
      authorName: `watcher "${watcher.name}"`,
      config,
    };
    const ctx = await buildToolContext(runtime, inv);
    const notes = (await runtime.store.listNotes(guild.id)).filter(
      (n) => n.scope === "guild" || (n.scope === "channel" && n.channelId === channel.id),
    );
    const transcript = await runtime.store.recentMessages(guild.id, channel.id, 8);
    const channelName = "name" in channel && channel.name ? String(channel.name) : "channel";
    const system = buildSystemPrompt({
      botName: runtime.client.user.username,
      botId: runtime.client.user.id,
      guildName: guild.name,
      channelName,
      actorName: inv.authorName,
      actorId: watcher.createdBy,
      isOwner: ctx.isOwner,
      isTrusted: ctx.isTrusted,
      persona: config.persona,
      notes,
      transcript,
      botPermissions: guild.members.me?.permissions.toArray() ?? [],
    });
    const user = [
      `[WATCHER TRIGGERED — "${watcher.name}" (${watcher.type})]`,
      triggerText,
      "",
      "The owner's standing instruction for this watcher:",
      watcher.prompt,
      "",
      `Carry out that instruction now. Reply with the message to post in <#${channel.id}>, or reply with exactly SKIP if nothing should be posted.`,
    ].join("\n");

    const started = Date.now();
    const run = beginRun(guild.id, `for ${watcher.name}`);
    let result;
    try {
      result = await runTurn({
        llm: runtime.llm,
        ctx,
        system,
        user,
        maxSteps: 10,
        logger: runtime.logger.child({ guildId: guild.id, channelId: channel.id, watcherId: watcher.id }),
        sessionId: `${guild.id}:watcher:${watcher.id}`,
        signal: run.controller.signal,
        onUsage: (u) => runtime.usage.add(watcher.createdBy, u.prompt + u.completion),
        limitReason: () => {
          const block = runtime.usage.blockReason(watcher.createdBy);
          return block ? limitNotice(block) : null;
        },
      });
    } finally {
      endRun(run);
    }
    runtime.stats.turns += 1;
    runtime.stats.toolCalls += result.toolCalls;
    runtime.stats.promptTokens += result.usage.prompt;
    runtime.stats.completionTokens += result.usage.completion;

    const skip = result.stopped || /^skip\b/i.test(result.text.trim());
    if (!skip) {
      await replyToChannel(runtime, channel, result.text);
      await runtime.store.appendMessage(guild.id, channel.id, {
        authorId: runtime.client.user.id,
        authorName: runtime.client.user.username,
        content: result.text,
        at: new Date().toISOString(),
        bot: true,
      });
    }
    runtime.logger.info("watcher complete", {
      guildId: guild.id,
      watcherId: watcher.id,
      name: watcher.name,
      type: watcher.type,
      manual: Boolean(opts.manual),
      steps: result.steps,
      tools: result.toolCalls,
      ms: Date.now() - started,
      posted: !skip,
      stopped: result.stopped || undefined,
      limited: result.limited || undefined,
      truncated: result.truncated || undefined,
    });
    return !result.stopped;
  } catch (err) {
    runtime.stats.errors += 1;
    runtime.stats.lastError = (err as Error).message;
    runtime.stats.lastErrorAt = new Date().toISOString();
    runtime.logger.error("watcher failed", { guildId: guild.id, watcherId: watcher.id, name: watcher.name, err: (err as Error).message });
    return false;
  } finally {
    running.delete(key);
  }
}

/** Keyword watchers: called for every incoming human message in a guild. Fire-and-forget. */
export async function evaluateMessageWatchers(runtime: Runtime, guild: Guild, message: Message): Promise<void> {
  if (!message.content) return;
  let watchers: Watcher[];
  try {
    watchers = await runtime.store.listWatchers(guild.id);
  } catch {
    return;
  }
  for (const watcher of watchers) {
    if (!watcher.enabled || watcher.type !== "keyword") continue;
    if (!keywordMatches(watcher, message.channelId, message.content)) continue;
    if (cooldownActive(watcher, Date.now()) || running.has(`watcher:${watcher.id}`)) continue;

    const channelName = "name" in message.channel ? `#${String((message.channel as { name?: string }).name ?? message.channelId)}` : message.channelId;
    const matched = (watcher.keywords ?? []).filter((k) => k.trim() && message.content.toLowerCase().includes(k.trim().toLowerCase()));
    const triggerText = [
      `A message in ${channelName} from ${message.author.username} (${message.author.id}) matched keyword(s): ${matched.join(", ")}.`,
      `Message (${message.createdAt.toISOString()}):`,
      `"${message.content.slice(0, 1_200)}"`,
      `Link: https://discord.com/channels/${guild.id}/${message.channelId}/${message.id}`,
    ].join("\n");
    void triggerWatcher(runtime, guild, watcher, triggerText).catch(() => undefined);
  }
}

/** "Unanswered question" watchers: polled by the scheduler. */
export async function tickWatchers(runtime: Runtime, now: Date = new Date()): Promise<string[]> {
  const fired: string[] = [];
  for (const guild of runtime.client.guilds.cache.values()) {
    if (runtime.config.allowedGuildIds.length > 0 && !runtime.config.allowedGuildIds.includes(guild.id)) continue;
    let watchers: Watcher[];
    try {
      watchers = await runtime.store.listWatchers(guild.id);
    } catch {
      continue;
    }
    for (const watcher of watchers) {
      if (!watcher.enabled || watcher.type !== "unanswered") continue;
      if (running.has(`watcher:${watcher.id}`) || cooldownActive(watcher, now.getTime())) continue;
      try {
        if (await checkUnanswered(runtime, guild, watcher, now)) fired.push(watcher.id);
      } catch (err) {
        runtime.logger.error("unanswered watcher check failed", { guildId: guild.id, watcherId: watcher.id, err: (err as Error).message });
      }
    }
  }
  return fired;
}

async function checkUnanswered(runtime: Runtime, guild: Guild, watcher: Watcher, now: Date): Promise<boolean> {
  const channel = targetOf(guild, watcher);
  const messagesApi = (channel as unknown as { messages?: { fetch(opts: { limit: number }): Promise<Map<string, Message>> } } | null)?.messages;
  if (!channel || !messagesApi) return false;

  const fetched = await messagesApi.fetch({ limit: 40 });
  const messages = [...fetched.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const newest = messages[messages.length - 1];
  if (!newest) return false;
  // Only the newest message in the channel can be "unanswered": any reply moves the channel on.
  if (newest.author.bot) return false;
  const minutes = Math.max(1, watcher.minutes ?? 60);
  const age = now.getTime() - newest.createdTimestamp;
  if (age < minutes * 60_000) return false;
  if (age > 48 * 3600_000) return false;
  if (newest.createdTimestamp < Date.parse(watcher.createdAt) - 60_000) return false;
  if ((watcher.seenIds ?? []).includes(newest.id)) return false;
  if (!looksLikeQuestion(newest.content)) return false;

  const channelName = channel.name ? `#${channel.name}` : channel.id;
  const triggerText = [
    `Unanswered question in ${channelName}: ${newest.author.username} asked ${Math.round(age / 60_000)} minutes ago and nobody has replied since.`,
    `Message: "${newest.content.slice(0, 1_200)}"`,
    `Link: https://discord.com/channels/${guild.id}/${channel.id}/${newest.id}`,
  ].join("\n");
  const fired = await triggerWatcher(runtime, guild, watcher, triggerText);
  if (fired) {
    const nextSeen = [...(watcher.seenIds ?? []), newest.id].slice(-MAX_SEEN);
    await runtime.store.updateWatcher(guild.id, watcher.id, { seenIds: nextSeen });
  }
  return fired;
}

/** Join watchers: fire when a human joins the server. */
export async function handleMemberJoin(runtime: Runtime, member: GuildMember): Promise<void> {
  if (member.user.bot) return;
  let watchers: Watcher[];
  try {
    watchers = await runtime.store.listWatchers(member.guild.id);
  } catch {
    return;
  }
  for (const watcher of watchers) {
    if (!watcher.enabled || watcher.type !== "join") continue;
    if (cooldownActive(watcher, Date.now()) || running.has(`watcher:${watcher.id}`)) continue;
    const triggerText = [
      `New member joined the server: ${member.user.username} (${member.user.id}, mention ${member}).`,
      `Account created ${member.user.createdAt.toISOString()}. Member count is now ${member.guild.memberCount}.`,
    ].join("\n");
    void triggerWatcher(runtime, member.guild, watcher, triggerText).catch(() => undefined);
  }
}

export function attachWatcherEvents(runtime: Runtime): void {
  runtime.client.on(Events.GuildMemberAdd, (member) => {
    void handleMemberJoin(runtime, member).catch((err) => {
      runtime.logger.error("join watcher crashed", { err: (err as Error).message });
    });
  });
}

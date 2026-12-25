import { ChannelType, Events, PermissionFlagsBits, type Guild, type GuildMember, type Message, type TextBasedChannel } from "discord.js";
import { runTurn } from "./agent/loop.js";
import { beginRun, endRun } from "./control.js";
import { buildSystemPrompt } from "./agent/prompt.js";
import { buildToolContext, replyToChannel, type Invocation } from "./discord/router.js";
import { isExcludedGuild } from "./guild-filter.js";
import type { Runtime } from "./runtime.js";
import type { ChannelState, GuildSnapshot, RoleState, Watcher } from "./store.js";
import { describeChanges, filterChanges, type Change } from "./watcher-rules.js";

const running = new Set<string>();
const MAX_SEEN = 40;
const MAX_DIGEST_CHANNELS = 60;
const MAX_LISTED_CHANGES = 40;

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

function cooldownActive(watcher: Pick<Watcher, "lastTriggeredAt" | "cooldownMinutes">, now: number): boolean {
  if (!watcher.lastTriggeredAt) return false;
  const last = Date.parse(watcher.lastTriggeredAt);
  return Number.isFinite(last) && now - last < Math.max(0, watcher.cooldownMinutes) * 60_000;
}

// ---------------------------------------------------------------------------
// Channel + role state: describing channels, snapshots, diffs, digests
// ---------------------------------------------------------------------------

const TYPE_LABELS: Record<number, string> = {
  [ChannelType.GuildText]: "text",
  [ChannelType.GuildVoice]: "voice",
  [ChannelType.GuildCategory]: "category",
  [ChannelType.GuildAnnouncement]: "announcement",
  [ChannelType.GuildStageVoice]: "stage",
  [ChannelType.GuildForum]: "forum",
  [ChannelType.GuildMedia]: "media",
};

/** Friendly name for a guild channel type, or "" for things we don't track (threads, DMs, …). */
export function channelTypeLabel(type: number): string {
  return TYPE_LABELS[type] ?? "";
}

function clip(text: string, max = 120): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/**
 * Describe a guild channel as a plain state object: name, type, category, and its "status"
 * fields (topic, slowmode, NSFW flag, locked = @everyone denied SendMessages). Returns null for
 * threads, DMs, and anything that isn't a normal guild channel.
 */
export function describeChannel(channel: unknown): ChannelState | null {
  const ch = channel as Record<string, any> | null | undefined;
  if (!ch || typeof ch !== "object") return null;
  if (typeof ch.isThread === "function" && ch.isThread()) return null;
  if (typeof ch.isDMBased === "function" && ch.isDMBased()) return null;
  if (typeof ch.isTextBased !== "function") return null;
  const guild = ch.guild as { id?: string } | undefined;
  if (!guild || typeof guild.id !== "string") return null;
  const type = channelTypeLabel(Number(ch.type));
  if (!type) return null;
  if (typeof ch.name !== "string" || !ch.name) return null;

  const parent =
    ch.parent && typeof ch.parent.name === "string"
      ? String(ch.parent.name)
      : typeof ch.parentId === "string" && ch.parentId
        ? `category ${ch.parentId}`
        : null;
  const isText = type === "text" || type === "announcement" || type === "forum" || type === "media";
  const topicRaw = isText && typeof ch.topic === "string" ? ch.topic.replace(/\s+/g, " ").trim() : "";
  const overwrite = isText ? ch.permissionOverwrites?.cache?.get?.(guild.id) : undefined;
  const locked = isText ? Boolean(overwrite?.deny?.has?.(PermissionFlagsBits.SendMessages)) : null;

  return {
    name: ch.name,
    type,
    parent: parent ?? null,
    topic: isText && topicRaw ? topicRaw.slice(0, 400) : null,
    slowmode: isText && typeof ch.rateLimitPerUser === "number" ? Math.max(0, ch.rateLimitPerUser) : null,
    nsfw: isText ? Boolean(ch.nsfw) : null,
    locked,
  };
}

/** Short human summary: "text · category Staff · locked · slowmode 30s". */
export function channelStateBits(state: ChannelState): string {
  const bits = [state.type];
  if (state.parent) bits.push(`category ${state.parent}`);
  if (state.locked) bits.push("locked");
  if (state.nsfw) bits.push("NSFW");
  if (state.slowmode) bits.push(`slowmode ${state.slowmode}s`);
  return bits.join(" · ");
}

/** Compare two snapshots of the same channel and describe what changed. */
export function diffChannelStates(prev: ChannelState, next: ChannelState): Change[] {
  const out: Change[] = [];
  const who = `#${next.name}`;
  if (prev.name !== next.name) {
    out.push({ kind: "renamed", text: `${who}: renamed "${prev.name}" → "${next.name}"` });
  }
  if ((prev.parent ?? null) !== (next.parent ?? null)) {
    out.push({
      kind: "category",
      text: `${who}: moved from ${prev.parent ? `category "${prev.parent}"` : "no category"} to ${next.parent ? `category "${next.parent}"` : "no category"}`,
    });
  }
  if ((prev.topic ?? null) !== (next.topic ?? null)) {
    out.push({
      kind: "topic",
      text: `${who}: topic changed ${prev.topic ? `"${clip(prev.topic)}"` : "(none)"} → ${next.topic ? `"${clip(next.topic)}"` : "(none)"}`,
    });
  }
  if (prev.slowmode !== null && next.slowmode !== null && prev.slowmode !== next.slowmode) {
    out.push({ kind: "slowmode", text: `${who}: slowmode changed ${prev.slowmode}s → ${next.slowmode}s` });
  }
  if (prev.nsfw !== null && next.nsfw !== null && prev.nsfw !== next.nsfw) {
    out.push({ kind: "nsfw", text: `${who}: ${next.nsfw ? "marked NSFW" : "NSFW removed"}` });
  }
  if (prev.locked !== null && next.locked !== null && prev.locked !== next.locked) {
    out.push({
      kind: "locked",
      text: `${who}: ${next.locked ? "locked (@everyone can no longer send messages)" : "unlocked (@everyone can send messages again)"}`,
    });
  }
  return out;
}

function roleLabel(guildId: string, id: string, name: string): string {
  return id === guildId ? "@everyone" : `@${name}`;
}

function permissionList(names: string[]): string {
  const shown = names.slice(0, 8).join(", ");
  return names.length > 8 ? `${shown} +${names.length - 8} more` : shown;
}

/** Compare role maps and describe created/deleted/renamed roles and permission changes. */
export function diffRoleStates(prev: Record<string, RoleState>, next: Record<string, RoleState>, guildId = ""): Change[] {
  const out: Change[] = [];
  for (const [id, n] of Object.entries(next)) {
    const p = prev[id];
    if (!p) {
      const perms = n.permissions.length > 0 ? ` — permissions: ${permissionList(n.permissions)}` : "";
      out.push({ kind: "role", text: `new role ${roleLabel(guildId, id, n.name)}${perms}` });
      continue;
    }
    if (p.name !== n.name) {
      out.push({ kind: "role", text: `${roleLabel(guildId, id, n.name)}: renamed "${p.name}" → "${n.name}"` });
    }
    const before = new Set(p.permissions);
    const after = new Set(n.permissions);
    const added = n.permissions.filter((perm) => !before.has(perm));
    const removed = p.permissions.filter((perm) => !after.has(perm));
    if (added.length > 0 || removed.length > 0) {
      const parts: string[] = [];
      if (added.length > 0) parts.push(`gained ${permissionList(added)}`);
      if (removed.length > 0) parts.push(`lost ${permissionList(removed)}`);
      out.push({ kind: "role", text: `${roleLabel(guildId, id, n.name)}: permissions ${parts.join("; ")}` });
    }
  }
  for (const [id, p] of Object.entries(prev)) {
    if (!next[id]) out.push({ kind: "role", text: `role deleted: ${roleLabel(guildId, id, p.name)}` });
  }
  return out;
}

/** Compare two guild snapshots: channels created/deleted/changed, then role changes. */
export function diffSnapshots(prev: GuildSnapshot, next: GuildSnapshot, guildId = ""): Change[] {
  const out: Change[] = [];
  for (const [id, n] of Object.entries(next.channels)) {
    const p = prev.channels[id];
    if (!p) {
      const label = n.type === "category" ? n.name : `#${n.name}`;
      out.push({ kind: "created", text: `new channel ${label} (${channelStateBits(n)})` });
      continue;
    }
    out.push(...diffChannelStates(p, n));
  }
  for (const [id, p] of Object.entries(prev.channels)) {
    if (!next.channels[id]) {
      const label = p.type === "category" ? p.name : `#${p.name}`;
      out.push({ kind: "deleted", text: `channel deleted: ${label} (${channelStateBits(p)})` });
    }
  }
  out.push(...diffRoleStates(prev.roles ?? {}, next.roles ?? {}, guildId));
  return out;
}

/**
 * Capture the guild's channel + role state. With `onlyChannelId`, only that one channel is
 * included (no roles) — used by check watchers restricted to a single channel.
 */
export function snapshotGuild(guild: Guild, onlyChannelId?: string | null): GuildSnapshot {
  const channels: Record<string, ChannelState> = {};
  const cache = guild.channels?.cache as unknown as Map<string, unknown> | undefined;
  const list: unknown[] = [];
  if (onlyChannelId) {
    const one = cache?.get(onlyChannelId);
    if (one) list.push(one);
  } else if (cache) {
    for (const ch of cache.values()) list.push(ch);
  }
  for (const ch of list) {
    const state = describeChannel(ch);
    const id = (ch as { id?: unknown }).id;
    if (state && typeof id === "string") channels[id] = state;
  }
  const roles: Record<string, RoleState> = {};
  if (!onlyChannelId) {
    const roleCache = guild.roles?.cache as unknown as
      | Map<string, { id: string; name: string; permissions?: { toArray?: () => string[] } }>
      | undefined;
    for (const role of roleCache?.values?.() ?? []) {
      roles[role.id] = {
        name: role.name,
        permissions: [...(role.permissions?.toArray?.() ?? [])].sort(),
      };
    }
  }
  return { channels, roles };
}

/** Text block handed to the model on check-runs: channel names, topics/statuses, roles, counts. */
export function formatGuildDigest(guild: Guild, snapshot: GuildSnapshot): string {
  const channelEntries = Object.entries(snapshot.channels).sort(([, a], [, b]) => {
    const ac = a.type === "category" ? 0 : 1;
    const bc = b.type === "category" ? 0 : 1;
    return ac - bc || a.name.localeCompare(b.name);
  });
  const roleEntries = Object.entries(snapshot.roles ?? {});
  const memberBit = typeof guild.memberCount === "number" ? `, members: ${guild.memberCount}` : "";
  const lines: string[] = [
    `Server state — ${guild.name} (channels: ${channelEntries.length}${roleEntries.length > 0 ? `, roles: ${roleEntries.length}` : ""}${memberBit})`,
  ];
  if (channelEntries.length > 0) {
    lines.push("Channels:");
    for (const [, s] of channelEntries.slice(0, MAX_DIGEST_CHANNELS)) {
      const label = s.type === "category" ? s.name : `#${s.name}`;
      const bits = [channelStateBits(s)];
      if (s.topic) bits.push(`topic: "${clip(s.topic, 90)}"`);
      lines.push(`• ${label} — ${bits.join(" · ")}`);
    }
    const rest = channelEntries.length - MAX_DIGEST_CHANNELS;
    if (rest > 0) lines.push(`• … and ${rest} more channels (use list_channels to see them)`);
  } else {
    lines.push("Channels: (none tracked)");
  }
  if (roleEntries.length > 0) {
    const names = roleEntries.map(([id, r]) => (id === guild.id ? "@everyone" : `@${r.name}`));
    const shown = names.slice(0, 25).join(", ");
    lines.push(`Roles (${roleEntries.length}): ${shown}${names.length > 25 ? `, … +${names.length - 25} more` : ""}`);
  }
  return lines.join("\n");
}

/** Event-style trigger text for channel created / updated / deleted. */
export function buildChannelTrigger(
  guild: Guild,
  channelId: string,
  changes: Change[],
  state: ChannelState | null,
  deleted = false,
): string {
  const lines = [`Channel change detected in ${guild.name}:`];
  for (const c of changes.slice(0, MAX_LISTED_CHANGES)) lines.push(`• ${c.text}`);
  if (changes.length > MAX_LISTED_CHANGES) lines.push(`• … and ${changes.length - MAX_LISTED_CHANGES} more`);
  if (state) {
    const label = state.type === "category" ? state.name : `#${state.name}`;
    lines.push(`Channel: ${label} (${channelStateBits(state)}) — <#${channelId}>`);
  }
  if (!deleted) lines.push(`Link: https://discord.com/channels/${guild.id}/${channelId}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Check watchers (periodic server check-ups)
// ---------------------------------------------------------------------------

/** Interval between a check watcher's automatic runs (default 15 minutes, clamped 1–1440). */
export function checkIntervalMs(watcher: Pick<Watcher, "everyMinutes">): number {
  const minutes = Math.max(1, Math.min(1440, Math.floor(watcher.everyMinutes ?? 15)));
  return minutes * 60_000;
}

/** Is a check watcher due for another run at `now`? */
export function checkDue(watcher: Pick<Watcher, "everyMinutes" | "lastCheckAt">, now: Date): boolean {
  if (!watcher.lastCheckAt) return true;
  const last = Date.parse(watcher.lastCheckAt);
  if (!Number.isFinite(last)) return true;
  return now.getTime() - last >= checkIntervalMs(watcher);
}

function isoUtc(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * Full user message for a check watcher run: what kind of run this is, what changed since the
 * last check, the live server snapshot (channel names + statuses + roles) and the standing
 * instruction. The agent then uses its tools for anything deeper (messages, members, …) and
 * replies SKIP when nothing is worth posting.
 */
export function buildCheckUserMessage(
  guild: Guild,
  watcher: Watcher,
  prev: GuildSnapshot | undefined,
  current: GuildSnapshot,
  changes: Change[],
  now: Date,
  opts: { manual?: boolean } = {},
): string {
  const every = Math.max(1, Math.min(1440, Math.floor(watcher.everyMinutes ?? 15)));
  const lines: string[] = [];
  if (opts.manual) {
    lines.push(`[WATCHER TEST RUN — "${watcher.name}" (periodic check, normally every ${every}m)]`);
    lines.push(
      "A staff member asked for a manual test run of this check-up watcher. Nobody else is typing right now — use your tools (list_channels, get_channel, list_roles, read_messages, …) to inspect anything the instruction needs.",
    );
  } else {
    lines.push(`[WATCHER TRIGGERED — "${watcher.name}" (periodic check, every ${every}m)]`);
    lines.push(
      "This is an automatic periodic check-up. Nobody is typing right now — use your tools (list_channels, get_channel, list_roles, read_messages, …) to inspect anything the instruction needs.",
    );
  }
  lines.push("");
  if (prev && watcher.lastCheckAt) {
    const stamp = isoUtc(new Date(watcher.lastCheckAt));
    if (changes.length > 0) {
      lines.push(`Changes since the last check (${stamp}):`);
      for (const c of changes.slice(0, MAX_LISTED_CHANGES)) lines.push(`• ${c.text}`);
      if (changes.length > MAX_LISTED_CHANGES) lines.push(`• … and ${changes.length - MAX_LISTED_CHANGES} more changes`);
    } else {
      lines.push(`No tracked changes since the last check (${stamp}).`);
    }
  } else if (prev) {
    lines.push("No earlier check has completed yet — this is the first check-up; current server state is below.");
  } else {
    lines.push("First check-up — no earlier snapshot is saved yet; current server state is below (it will be remembered for next time).");
  }
  lines.push("", `Checked at ${isoUtc(now)}.`, formatGuildDigest(guild, current));
  lines.push(
    "",
    "Standing instruction for this watcher:",
    watcher.prompt,
    "",
    `Carry out that instruction now. Reply with the message to post in <#${watcher.channelId}>, or reply with exactly SKIP if nothing should be posted.`,
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Running a watcher through the agent loop
// ---------------------------------------------------------------------------

export interface TriggerOptions {
  manual?: boolean;
  /** Check watchers: snapshot + time to persist once the run completes (not stopped/limited). */
  snapshot?: GuildSnapshot;
  now?: number;
  /** Overrides the default user message (used by check watchers). */
  userText?: string;
}

/**
 * Runs a watcher's standing instruction through the agent loop as the user who created it,
 * then posts the reply in the watcher's channel (unless the reply starts with SKIP).
 * Returns true when the run completed (even if it replied SKIP).
 */
export async function triggerWatcher(
  runtime: Runtime,
  guild: Guild,
  watcher: Watcher,
  triggerText: string,
  opts: TriggerOptions = {},
): Promise<boolean> {
  if (isExcludedGuild(guild, runtime.config.excludedGuildNames, runtime.excludedGuildIds)) return false;
  const key = `watcher:${watcher.id}`;
  if (running.has(key)) return false;
  const now = opts.now ?? Date.now();
  if (!opts.manual && cooldownActive(watcher, now)) return false;
  const channel = targetOf(guild, watcher);
  if (!channel) {
    runtime.logger.warn("watcher skipped: target channel missing", { guildId: guild.id, watcherId: watcher.id });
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
      attitude: config.attitude,
      botNickname: guild.members.me?.nickname ?? null,
      mood: config.mood,
    });
    const user =
      opts.userText ??
      [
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
        logger: runtime.logger.child({ guildId: guild.id, channelId: channel.id, watcherId: watcher.id }),
        sessionId: `${guild.id}:watcher:${watcher.id}`,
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

    const skip = result.stopped || result.silent || /^skip\b/i.test(result.text.trim());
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
      truncated: result.truncated || undefined,
    });
    // Check watchers remember the new snapshot + check time once the run completes, so the next
    // run only reports changes that happened since this one. Stopped runs retry later.
    if (!result.stopped && opts.snapshot) {
      await runtime.store
        .updateWatcher(guild.id, watcher.id, { snapshot: opts.snapshot, lastCheckAt: new Date(now).toISOString() })
        .catch(() => null);
    }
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

/** Manual test run (used by `/agent watch action:run`). Never persists check snapshots/timers. */
export async function runWatcherManually(runtime: Runtime, guild: Guild, watcher: Watcher, byName: string): Promise<boolean> {
  if (isExcludedGuild(guild, runtime.config.excludedGuildNames, runtime.excludedGuildIds)) return false;
  if (running.has(`watcher:${watcher.id}`)) return false;
  if (watcher.type === "check") {
    const now = new Date();
    const current = snapshotGuild(guild, watcher.monitorChannelId ?? null);
    const prev = watcher.snapshot;
    const changes = prev ? filterChanges(watcher.changes, diffSnapshots(prev, current, guild.id)) : [];
    const userText = buildCheckUserMessage(guild, watcher, prev, current, changes, now, { manual: true });
    return triggerWatcher(runtime, guild, watcher, "", { manual: true, now: now.getTime(), userText });
  }
  const triggerText =
    watcher.type === "channel"
      ? `Manual test run requested by ${byName}. This watcher normally fires when a channel is created, deleted, renamed, or its topic / slowmode / NSFW / lock state / category changes (filter: ${describeChanges(watcher.changes)}).`
      : `Manual test run requested by ${byName}. There is no live event behind this test — use the standing instruction below and the server's current state to decide what to post.`;
  return triggerWatcher(runtime, guild, watcher, triggerText, { manual: true });
}

// ---------------------------------------------------------------------------
// Event-driven watchers: keyword, channel changes, member joins
// ---------------------------------------------------------------------------

/** Keyword watchers: called for every incoming human message in a guild. Fire-and-forget. */
export async function evaluateMessageWatchers(runtime: Runtime, guild: Guild, message: Message): Promise<void> {
  if (isExcludedGuild(guild, runtime.config.excludedGuildNames, runtime.excludedGuildIds)) return;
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

function channelDetails(channel: unknown): { guild: Guild; state: ChannelState } | null {
  const ch = channel as { guild?: Guild } | null | undefined;
  const guild = ch?.guild;
  if (!guild || typeof guild.id !== "string") return null;
  const state = describeChannel(channel);
  if (!state) return null;
  return { guild, state };
}

/** Fan a channel change out to the enabled `channel` watchers that care about it. */
async function handleChannelChanges(
  runtime: Runtime,
  guild: Guild,
  channelId: string,
  changes: Change[],
  state: ChannelState | null,
  deleted = false,
): Promise<void> {
  if (isExcludedGuild(guild, runtime.config.excludedGuildNames, runtime.excludedGuildIds)) return;
  if (changes.length === 0) return;
  let watchers: Watcher[];
  try {
    watchers = await runtime.store.listWatchers(guild.id);
  } catch {
    return;
  }
  for (const watcher of watchers) {
    if (!watcher.enabled || watcher.type !== "channel") continue;
    if (watcher.monitorChannelId && watcher.monitorChannelId !== channelId) continue;
    const relevant = filterChanges(watcher.changes, changes);
    if (relevant.length === 0) continue;
    if (cooldownActive(watcher, Date.now()) || running.has(`watcher:${watcher.id}`)) continue;
    const triggerText = buildChannelTrigger(guild, channelId, relevant, state, deleted);
    void triggerWatcher(runtime, guild, watcher, triggerText).catch(() => undefined);
  }
}

/** Join watchers: fire when a human joins the server. */
export async function handleMemberJoin(runtime: Runtime, member: GuildMember): Promise<void> {
  if (isExcludedGuild(member.guild, runtime.config.excludedGuildNames, runtime.excludedGuildIds)) return;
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

// ---------------------------------------------------------------------------
// Polled watchers: unanswered questions + periodic check-ups
// ---------------------------------------------------------------------------

async function runCheckWatcher(runtime: Runtime, guild: Guild, watcher: Watcher, now: Date): Promise<boolean> {
  const current = snapshotGuild(guild, watcher.monitorChannelId ?? null);
  const prev = watcher.snapshot;
  const changes = prev ? filterChanges(watcher.changes, diffSnapshots(prev, current, guild.id)) : [];
  const userText = buildCheckUserMessage(guild, watcher, prev, current, changes, now);
  return triggerWatcher(runtime, guild, watcher, "", { snapshot: current, now: now.getTime(), userText });
}

/** Polled watchers (`unanswered`, `check`): called by the scheduler every ~30 s. */
export async function tickWatchers(runtime: Runtime, now: Date = new Date()): Promise<string[]> {
  const fired: string[] = [];
  for (const guild of runtime.client.guilds.cache.values()) {
    if (isExcludedGuild(guild, runtime.config.excludedGuildNames, runtime.excludedGuildIds)) continue;
    if (runtime.config.allowedGuildIds.length > 0 && !runtime.config.allowedGuildIds.includes(guild.id)) continue;
    let watchers: Watcher[];
    try {
      watchers = await runtime.store.listWatchers(guild.id);
    } catch {
      continue;
    }
    for (const watcher of watchers) {
      if (!watcher.enabled) continue;
      if (watcher.type !== "unanswered" && watcher.type !== "check") continue;
      if (running.has(`watcher:${watcher.id}`)) continue;
      if (watcher.type === "unanswered") {
        if (cooldownActive(watcher, now.getTime())) continue;
        try {
          if (await checkUnanswered(runtime, guild, watcher, now)) fired.push(watcher.id);
        } catch (err) {
          runtime.logger.error("unanswered watcher check failed", { guildId: guild.id, watcherId: watcher.id, err: (err as Error).message });
        }
      } else {
        if (!checkDue(watcher, now)) continue;
        try {
          if (await runCheckWatcher(runtime, guild, watcher, now)) fired.push(watcher.id);
        } catch (err) {
          runtime.logger.error("check watcher failed", { guildId: guild.id, watcherId: watcher.id, err: (err as Error).message });
        }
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

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

export function attachWatcherEvents(runtime: Runtime): void {
  runtime.client.on(Events.GuildMemberAdd, (member) => {
    void handleMemberJoin(runtime, member).catch((err) => {
      runtime.logger.error("join watcher crashed", { err: (err as Error).message });
    });
  });

  runtime.client.on(Events.ChannelCreate, (channel) => {
    void (async () => {
      const details = channelDetails(channel);
      if (!details) return;
      const { guild, state } = details;
      const label = state.type === "category" ? state.name : `#${state.name}`;
      const changes: Change[] = [{ kind: "created", text: `new channel ${label} (${channelStateBits(state)})` }];
      await handleChannelChanges(runtime, guild, channel.id, changes, state);
    })().catch((err) => runtime.logger.error("channel watcher crashed", { err: (err as Error).message }));
  });

  runtime.client.on(Events.ChannelUpdate, (oldChannel, newChannel) => {
    void (async () => {
      const prev = describeChannel(oldChannel);
      const details = channelDetails(newChannel);
      if (!prev || !details) return;
      const changes = diffChannelStates(prev, details.state);
      await handleChannelChanges(runtime, details.guild, newChannel.id, changes, details.state);
    })().catch((err) => runtime.logger.error("channel watcher crashed", { err: (err as Error).message }));
  });

  runtime.client.on(Events.ChannelDelete, (channel) => {
    void (async () => {
      const details = channelDetails(channel);
      if (!details) return;
      const { guild, state } = details;
      const label = state.type === "category" ? state.name : `#${state.name}`;
      const changes: Change[] = [{ kind: "deleted", text: `channel deleted: ${label} (${channelStateBits(state)})` }];
      await handleChannelChanges(runtime, guild, channel.id, changes, state, true);
    })().catch((err) => runtime.logger.error("channel watcher crashed", { err: (err as Error).message }));
  });
}

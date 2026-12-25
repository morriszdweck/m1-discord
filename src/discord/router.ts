import { Events, PermissionFlagsBits, type Channel, type ChatInputCommandInteraction, type Guild, type GuildMember, type Message } from "discord.js";
import { evaluateMessageWatchers } from "../watchers.js";
import { beginRun, endRun, stopGuild } from "../control.js";
import { buildSystemPrompt } from "../agent/prompt.js";
import { runTool, runTurn, type TurnResult } from "../agent/loop.js";
import type { ToolContext } from "./tools/types.js";
import type { GuildConfig } from "../store.js";
import { newId } from "../store.js";
import { chunkMessage, sanitizeOutgoing, shorten, truncate } from "../text.js";
import { isOwner, type Runtime } from "../runtime.js";
import { advanceMood } from "../mood.js";
import { isExcludedGuild } from "../guild-filter.js";
import {
  attachmentSummary,
  buildUserContent,
  prepareAttachments,
  type IncomingAttachment,
  type PreparedAttachments,
} from "../attachments.js";

const processed = new Set<string>();

function rememberProcessed(id: string): void {
  processed.add(id);
  if (processed.size > 2_000) {
    const first = processed.values().next().value;
    if (first) processed.delete(first);
  }
}

/** A request to M1, normalised from a Discord message or a slash command. */
export interface Invocation {
  guild: Guild | null;
  guildId: string;
  channel: Channel;
  channelId: string;
  member: GuildMember | null;
  authorId: string;
  authorName: string;
  config: GuildConfig;
}

export function guildKeyOf(guildId: string | null, userId: string): string {
  return guildId ?? `dm:${userId}`;
}

export function stripMentions(content: string, botId: string, roleIds: string[] = []): string {
  let out = content.replace(new RegExp(`<@!?${botId}>`, "g"), "");
  for (const id of roleIds) out = out.replace(new RegExp(`<@&${id}>`, "g"), "");
  return out.replace(/\s+/g, " ").trim();
}

export async function invocationFromMessage(runtime: Runtime, message: Message): Promise<Invocation> {
  const guildId = guildKeyOf(message.guildId, message.author.id);
  const config = await runtime.store.getConfig(guildId);
  return {
    guild: message.guild,
    guildId,
    channel: message.channel,
    channelId: message.channelId,
    member: message.member,
    authorId: message.author.id,
    authorName: message.author.username,
    config,
  };
}

export async function invocationFromInteraction(
  runtime: Runtime,
  interaction: ChatInputCommandInteraction,
): Promise<Invocation | null> {
  if (!interaction.channel) return null;
  const guildId = guildKeyOf(interaction.guildId, interaction.user.id);
  const config = await runtime.store.getConfig(guildId);
  const member = interaction.member && "roles" in interaction.member ? (interaction.member as GuildMember) : null;
  return {
    guild: interaction.guild,
    guildId,
    channel: interaction.channel,
    channelId: interaction.channelId,
    member,
    authorId: interaction.user.id,
    authorName: interaction.user.username,
    config,
  };
}

async function isTrustedIn(runtime: Runtime, inv: Invocation): Promise<boolean> {
  if (isOwner(runtime, inv.authorId)) return true;
  if (inv.config.trustedUserIds.includes(inv.authorId)) return true;
  // Server admins (Manage Server or Administrator) may use admin tools like trusted staff,
  // always bounded by their own Discord permissions (checked per tool).
  if (inv.config.allowMembersAdmin && inv.member) {
    if (
      inv.member.permissions.has(PermissionFlagsBits.ManageGuild) ||
      inv.member.permissions.has(PermissionFlagsBits.Administrator)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether this person may talk to / direct M1 under the guild's access setting:
 *  - owner:    only the bot owner(s)
 *  - staff:    owner + trusted users + server admins (Manage Server / Administrator)
 *  - everyone: (default) any member; they get answers and can read only what they can see in Discord,
 *              but every state-changing tool still requires staff status, their own Discord
 *              permissions; destructive actions still stop for an explicit yes from the staff member who asked.
 */
export async function canInteract(runtime: Runtime, inv: Invocation): Promise<boolean> {
  if (isOwner(runtime, inv.authorId)) return true;
  if (!inv.guild) return false;
  const access = inv.config.access ?? "everyone";
  if (access === "owner") return false;
  if (access === "everyone") return true;
  return isTrustedIn(runtime, inv);
}

/** Roles that address M1: roles with the bot's name, or any role the bot itself holds. */
function addressedRoleIds(runtime: Runtime, message: Message): string[] {
  if (!message.guild) return [];
  const botName = runtime.client.user.username.toLowerCase();
  const me = message.guild.members.me;
  return message.mentions.roles
    .filter((role) => role.name.toLowerCase() === botName || Boolean(me?.roles.cache.has(role.id)))
    .map((role) => role.id);
}

export async function buildToolContext(runtime: Runtime, inv: Invocation): Promise<ToolContext> {
  return {
    client: runtime.client,
    guild: inv.guild,
    guildId: inv.guildId,
    channel: inv.channel,
    channelId: inv.channelId,
    member: inv.member,
    userId: inv.authorId,
    userName: inv.authorName,
    isOwner: isOwner(runtime, inv.authorId),
    isTrusted: await isTrustedIn(runtime, inv),
    config: inv.config,
    store: runtime.store,
    dmThrottle: runtime.dmThrottle,
    browser: runtime.browser,
    logger: runtime.logger.child({ guildId: inv.guildId, channelId: inv.channelId }),
    requestId: newId("r_"),
    addPending: (tool, args, summary) =>
      runtime.store.addPending(
        { guildId: inv.guildId, channelId: inv.channelId, tool, args, summary, requestedBy: inv.authorId },
        runtime.config.confirmTtlSeconds,
      ),
  };
}

function formatToolResult(result: Record<string, unknown>): string {
  if (result.ok) return `Done: ${truncate(JSON.stringify(result.data), 900)}`;
  if (result.confirmation_required) return String(result.note ?? "Confirmation required.");
  return `Couldn't do it: ${String(result.error ?? "unknown error")}`;
}

type Sendable = { send(options: unknown): Promise<unknown>; sendTyping?(): Promise<void> };

export async function replyToChannel(runtime: Runtime, channel: Channel, text: string): Promise<void> {
  if (!channel.isTextBased()) return;
  const sendable = channel as unknown as Sendable;
  for (const chunk of chunkMessage(sanitizeOutgoing(text))) {
    await sendable.send({ content: chunk, allowedMentions: { parse: [] } }).catch((err: unknown) => {
      runtime.logger.warn("failed to send chunk", { err: (err as Error).message });
    });
  }
}

export async function replyToMessage(
  runtime: Runtime,
  message: Message,
  text: string,
  fallbackChannel?: Channel | null,
): Promise<void> {
  const chunks = chunkMessage(sanitizeOutgoing(text));
  if (chunks.length === 0) return;
  // message.channel becomes null when the channel is deleted mid-turn; fall back to the captured channel.
  const channel = (message.channel ?? fallbackChannel ?? null) as unknown as Sendable | null;
  try {
    await message.reply({ content: chunks[0] ?? "", allowedMentions: { parse: [], repliedUser: false } });
  } catch {
    if (channel) await channel.send({ content: chunks[0] ?? "", allowedMentions: { parse: [] } }).catch(() => undefined);
  }
  for (const chunk of chunks.slice(1)) {
    if (channel) await channel.send({ content: chunk, allowedMentions: { parse: [] } }).catch(() => undefined);
  }
}

/** Owner, trusted users, or server admins (Manage Server / Administrator). */
export async function isStaff(runtime: Runtime, inv: Invocation): Promise<boolean> {
  return isTrustedIn(runtime, inv);
}

/**
 * Who may approve a pending destructive action: the configured owner(s) can approve anything;
 * a staff member (owner, trusted user, server admin) can approve the action they requested themselves;
 * regular members can never approve.
 */
export function canApprovePending(opts: {
  requestedBy: string;
  approverId: string;
  approverIsOwner: boolean;
  approverIsStaff: boolean;
}): boolean {
  if (opts.approverIsOwner) return true;
  return opts.approverIsStaff && opts.requestedBy === opts.approverId;
}

/** Handles "yes"/"no" for a pending destructive action. Returns true when consumed. */
async function handleConfirmation(runtime: Runtime, message: Message, inv: Invocation): Promise<boolean> {
  const pending = await runtime.store.listPending(inv.guildId, inv.channelId);
  if (pending.length === 0) return false;

  const content = stripMentions(message.content, runtime.client.user.id).toLowerCase().trim();
  const explicit = /^confirm\s+(\S+)/.exec(content)?.[1];
  const yes = explicit !== undefined || /^(y|ye|yes|yeah|yep|sure|ok|okay|do it|go ahead|confirm)\b/.test(content);
  const no = !yes && /^(n|no|nope|cancel|stop|don'?t)\b/.test(content);
  if (!yes && !no) return false;

  // Admins can approve their own destructive actions; owners can approve any; nobody else can.
  const approverIsOwner = isOwner(runtime, message.author.id);
  const approverIsStaff = approverIsOwner || (await isTrustedIn(runtime, inv));
  const mine = pending.filter((p) =>
    canApprovePending({ requestedBy: p.requestedBy, approverId: message.author.id, approverIsOwner, approverIsStaff }),
  );
  if (mine.length === 0) {
    await replyToMessage(
      runtime,
      message,
      "Only the staff member who requested this change, or an owner, can approve or cancel it. I've left it waiting.",
      inv.channel,
    );
    return true;
  }
  const action =
    (explicit ? mine.find((p) => p.id === explicit || p.id.slice(2).startsWith(explicit)) : undefined) ?? mine[0];
  if (!action) return false;

  await runtime.store.removePending(inv.guildId, action.id);
  const remember = async (text: string) => {
    await runtime.store.appendMessage(inv.guildId, inv.channelId, {
      authorId: runtime.client.user.id,
      authorName: runtime.client.user.username,
      content: text,
      at: new Date().toISOString(),
      bot: true,
    });
  };
  if (no) {
    const text = "Cancelled. Nothing was changed.";
    await remember(text);
    await replyToMessage(runtime, message, text, inv.channel);
    return true;
  }

  const ctx = await buildToolContext(runtime, inv);
  runtime.logger.info("confirmation approved", { guildId: inv.guildId, tool: action.tool, actor: inv.authorId });
  const outcome = await runTool(ctx, action.tool, action.args, { confirmed: true });
  runtime.stats.toolCalls += 1;
  const text = formatToolResult(outcome.result);
  await remember(`${text} (confirmed action: ${action.summary})`);
  await replyToMessage(runtime, message, text, inv.channel);
  return true;
}

export async function runAgentTurn(
  runtime: Runtime,
  inv: Invocation,
  prompt: string,
  attachments?: PreparedAttachments,
): Promise<TurnResult> {
  // M1's mood shifts from how it is treated before the prompt is built (and persists per server).
  const botNickname = inv.guild?.members.me?.nickname ?? null;
  const advanced = advanceMood(inv.config.mood, {
    text: prompt,
    speakerId: inv.authorId,
    speakerName: inv.authorName,
    botName: runtime.client.user.username,
    botNickname,
  });
  if (advanced.changed) {
    inv.config = await runtime.store.patchConfig(inv.guildId, { mood: advanced.mood });
  } else {
    inv.config = { ...inv.config, mood: advanced.mood };
  }
  const ctx = await buildToolContext(runtime, inv);

  const allNotes = await runtime.store.listNotes(inv.guildId);
  const notes = allNotes.filter(
    (n) => n.scope === "guild" || (n.scope === "channel" && n.channelId === inv.channelId),
  );
  const transcript = await runtime.store.recentMessages(inv.guildId, inv.channelId, 12);
  const stableTranscript = transcript.filter(
    (m, i) => !(i === transcript.length - 1 && m.authorId === inv.authorId && !m.bot),
  );

  const system = buildSystemPrompt({
    botName: runtime.client.user.username,
    botId: runtime.client.user.id,
    guildName: inv.guild?.name ?? "Direct messages",
    channelName: "name" in inv.channel ? String(inv.channel.name) : "DM",
    actorName: inv.authorName,
    actorId: inv.authorId,
    isOwner: ctx.isOwner,
    isTrusted: ctx.isTrusted,
    persona: inv.config.persona,
    notes,
    transcript: stableTranscript,
    botPermissions: inv.guild?.members.me?.permissions.toArray() ?? [],
    attitude: inv.config.attitude,
    botNickname,
    mood: inv.config.mood,
  });

  // Keep the status general (no server names): "Watching #web-chat", "Watching your DMs".
  const channelLabel = "name" in inv.channel ? `#${String(inv.channel.name)}` : "your DMs";
  const run = beginRun(inv.guildId, channelLabel);
  const basePrompt = `${inv.authorName} (${inv.authorId}): ${prompt || "(no text)"}`;
  const userContent = buildUserContent(basePrompt, attachments);
  try {
    return await runTurn({
      llm: runtime.llm,
      ctx,
      system,
      user: userContent,
      logger: runtime.logger.child({ guildId: inv.guildId, channelId: inv.channelId }),
      sessionId: `${inv.guildId}:${inv.channelId}`,
      signal: run.controller.signal,
      autoCompactTokens: runtime.config.autoCompactTokens,
    });
  } finally {
    endRun(run);
  }
}

async function isAddressed(runtime: Runtime, message: Message, inv: Invocation): Promise<boolean> {
  if (!message.guild) return isOwner(runtime, message.author.id);
  const botId = runtime.client.user.id;
  if (message.mentions.users.has(botId)) return true;
  if (addressedRoleIds(runtime, message).length > 0) return true;

  if (message.reference?.messageId) {
    try {
      const referenced = await message.fetchReference();
      if (referenced.author.id === botId) return true;
    } catch {
      /* deleted reference is fine */
    }
  }

  if (inv.config.autonomy === "all") return true;
  if (inv.config.autonomy === "channels") {
    if (inv.config.autoChannels.includes(message.channelId)) return true;
    const parentId = message.channel.isThread() ? message.channel.parentId : null;
    if (parentId && inv.config.autoChannels.includes(parentId)) return true;
  }
  return false;
}

function directAttachmentsOf(message: Message): IncomingAttachment[] {
  return [...message.attachments.values()].map((a) => ({
    url: a.url,
    name: a.name ?? "attachment",
    contentType: a.contentType,
    size: a.size,
  }));
}

/**
 * Attachments in the message itself plus any on the message being replied to (so "what is this?"
 * in reply to an image or PDF works). Duplicate URLs are skipped; preparation enforces the caps.
 */
async function collectIncomingAttachments(
  message: Message,
  direct: IncomingAttachment[],
): Promise<IncomingAttachment[]> {
  const out = [...direct];
  if (message.reference?.messageId) {
    try {
      const referenced = await message.fetchReference();
      if (referenced && !referenced.author?.bot) {
        for (const a of referenced.attachments.values()) {
          if (out.some((x) => x.url === a.url)) continue;
          out.push({
            url: a.url,
            name: a.name ?? "attachment",
            contentType: a.contentType,
            size: a.size,
          });
        }
      }
    } catch {
      /* deleted/forbidden reference: just use the current message's own attachments */
    }
  }
  return out;
}

async function handleMessage(runtime: Runtime, message: Message): Promise<void> {
  if (message.author.bot || message.system) return;
  if (message.guild && isExcludedGuild(message.guild, runtime.config.excludedGuildNames, runtime.excludedGuildIds)) return;
  if (processed.has(message.id)) return;
  rememberProcessed(message.id);

  if (message.guild && runtime.config.allowedGuildIds.length > 0) {
    if (!runtime.config.allowedGuildIds.includes(message.guild.id)) return;
  }

  const inv = await invocationFromMessage(runtime, message);

  // Always store context, even when M1 is not addressed.
  const directAttachments = directAttachmentsOf(message);
  const attachNames = attachmentSummary(directAttachments);
  const storedText = message.content
    ? `${message.content}${attachNames ? ` [attachments: ${attachNames}]` : ""}`
    : attachNames
      ? `[attachments: ${attachNames}]`
      : "[empty message]";
  await runtime.store.appendMessage(inv.guildId, inv.channelId, {
    authorId: inv.authorId,
    authorName: inv.authorName,
    content: storedText,
    at: message.createdAt.toISOString(),
  });

  if (inv.config.paused) return;

  // Watchers (keyword type) see every incoming human message, even when M1 was not addressed.
  if (message.guild) {
    void evaluateMessageWatchers(runtime, message.guild, message).catch((err) => {
      runtime.logger.error("watcher evaluation failed", { err: (err as Error).message });
    });
  }

  // In-chat stop: staff can abort whatever is running in this server by saying "stop"/"halt"/"abort".
  if (message.guild && /^(stop|halt|abort)(\s+(it|now|the task|that|everything|all|this))?[.!]*$/.test(stripMentions(message.content, runtime.client.user.id).toLowerCase())) {
    if (await isTrustedIn(runtime, inv)) {
      const stopped = stopGuild(inv.guildId);
      runtime.logger.info("stop requested in chat", { guildId: inv.guildId, by: inv.authorId, stopped });
      if (stopped > 0 || (await isAddressed(runtime, message, inv))) {
        await replyToMessage(
          runtime,
          message,
          stopped > 0 ? `⏹ Stopped ${stopped} running task${stopped === 1 ? "" : "s"}.` : "Nothing is running right now.",
          inv.channel,
        );
        return;
      }
    }
  }

  if (message.guild && (await handleConfirmation(runtime, message, inv))) return;
  if (!(await isAddressed(runtime, message, inv))) return;

  // Permission gate: who is allowed to talk to M1 at all.
  if (!(await canInteract(runtime, inv))) {
    runtime.logger.debug("ignored message: speaker is not allowed by access setting", {
      guildId: inv.guildId,
      userId: inv.authorId,
      access: inv.config.access,
    });
    return;
  }

  const prompt = stripMentions(message.content, runtime.client.user.id, addressedRoleIds(runtime, message));

  await runtime.queue.run(`channel:${inv.channelId}`, async () => {
    // Use the channel captured at invocation time: message.channel turns null if the channel is deleted mid-turn.
    const typingChannel = inv.channel as unknown as Sendable | null;
    const pingTyping = () => {
      try {
        void typingChannel?.sendTyping?.().catch(() => undefined);
      } catch {
        /* the channel object is gone */
      }
    };
    const typingTimer = setInterval(pingTyping, 8_000);
    pingTyping();

    try {
      runtime.stats.turns += 1;
      let prepared: PreparedAttachments | undefined;
      const incoming = await collectIncomingAttachments(message, directAttachments);
      if (incoming.length > 0) {
        try {
          prepared = await prepareAttachments(incoming, { logger: runtime.logger });
          runtime.logger.info("attachments prepared", {
            guildId: inv.guildId,
            channelId: inv.channelId,
            images: prepared.images.length,
            files: prepared.files.length,
            skipped: prepared.skipped.length,
          });
        } catch (err) {
          runtime.logger.warn("attachment preparation failed", {
            guildId: inv.guildId,
            channelId: inv.channelId,
            err: (err as Error).message,
          });
          prepared = {
            images: [],
            files: [],
            skipped: incoming.map((a) => ({ name: a.name, reason: "couldn't be read" })),
          };
        }
      }
      const result = await runAgentTurn(runtime, inv, prompt, prepared);
      runtime.stats.toolCalls += result.toolCalls;
      runtime.stats.promptTokens += result.usage.prompt;
      runtime.stats.completionTokens += result.usage.completion;

      if (result.stopped) {
        runtime.logger.info("turn stopped", {
          guildId: inv.guildId,
          channelId: inv.channelId,
          steps: result.steps,
          tools: result.toolCalls,
        });
        await replyToMessage(runtime, message, "⏹ Stopped. That request is no longer running.", inv.channel);
        return;
      }

      if (result.silent) {
        runtime.logger.info("turn silent: chose not to respond", {
          guildId: inv.guildId,
          channelId: inv.channelId,
          authorId: inv.authorId,
          steps: result.steps,
          tools: result.toolCalls,
        });
        return;
      }

      await replyToMessage(runtime, message, result.text, inv.channel);
      await runtime.store.appendMessage(inv.guildId, inv.channelId, {
        authorId: runtime.client.user.id,
        authorName: runtime.client.user.username,
        content: result.text,
        at: new Date().toISOString(),
        bot: true,
      });

      if (result.pending.length > 0) {
        const lines = result.pending.map((p) => `• ${shorten(p.summary, 140)} (id \`${p.id}\`)`);
        await replyToMessage(
          runtime,
          message,
          ["Waiting on you:", ...lines, "", "Reply **yes** to confirm or **no** to cancel."].join("\n"),
          inv.channel,
        );
      }

      runtime.logger.info("turn complete", {
        guildId: inv.guildId,
        channelId: inv.channelId,
        steps: result.steps,
        tools: result.toolCalls,
        ms: result.ms,
        tokens: result.usage,
        truncated: result.truncated || undefined,
      });
    } catch (err) {
      runtime.stats.errors += 1;
      runtime.stats.lastError = (err as Error).message;
      runtime.stats.lastErrorAt = new Date().toISOString();
      runtime.logger.error("turn failed", {
        guildId: inv.guildId,
        channelId: inv.channelId,
        err: (err as Error).message,
      });
      const raw = (err as Error).message;
      const reason = /401|403|Entitlement/i.test(raw)
        ? "my inference key was rejected. The owner needs to check the OpenCode Go key."
        : shorten(raw, 200);
      await replyToMessage(runtime, message, `I hit an error: ${reason}`, inv.channel);
    } finally {
      clearInterval(typingTimer);
    }
  });
}

export function attachRouter(runtime: Runtime): void {
  runtime.client.on(Events.MessageCreate, (message) => {
    void handleMessage(runtime, message).catch((err) => {
      runtime.logger.error("message handler crashed", { err: (err as Error).message });
    });
  });
}

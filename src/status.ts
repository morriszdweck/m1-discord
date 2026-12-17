import type { ChatInputCommandInteraction, Message, MessageMentionOptions } from "discord.js";
import type { TurnProgressEvent } from "./agent/loop.js";
import { shorten } from "./text.js";

export const WORKING_TEXT = "*working…*";
/** Don't edit the status message more often than this (Discord rate-limits message edits per channel). */
export const STATUS_EDIT_INTERVAL_MS = 1_200;
const MAX_STATUS_CHARS = 160;
const NO_MENTIONS: MessageMentionOptions = { parse: [] };

function firstArg(args: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return shorten(value.trim(), 40);
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return "";
}

/** Friendly one-line description of what a tool call is doing, for the live status message. */
export function describeToolActivity(tool: string, args: Record<string, unknown>): string {
  const channel = firstArg(args, "channel", "channel_id");
  const member = firstArg(args, "member", "user", "user_id", "member_id");
  const role = firstArg(args, "role", "role_id");
  const name = firstArg(args, "name");
  const task = firstArg(args, "task");
  const watcher = firstArg(args, "watcher");
  switch (tool) {
    case "get_guild_info":
      return "checking server info";
    case "get_bot_permissions":
      return "checking my permissions";
    case "list_channels":
      return "listing channels";
    case "get_channel":
      return channel ? `checking channel ${channel}` : "checking a channel";
    case "list_roles":
      return "listing roles";
    case "list_members":
      return "looking up members";
    case "get_member":
      return member ? `checking member ${member}` : "checking a member";
    case "read_messages":
      return channel ? `reading messages in ${channel}` : "reading recent messages";
    case "list_bans":
      return "checking bans";
    case "list_invites":
      return "checking invites";
    case "recall":
      return "searching saved context";
    case "send_message":
      return channel ? `sending a message in ${channel}` : "sending a message";
    case "edit_message":
      return "editing a message";
    case "pin_message":
      return "pinning a message";
    case "unpin_message":
      return "unpinning a message";
    case "create_channel":
      return `creating channel ${name || "(new)"}`;
    case "edit_channel":
      return channel ? `editing channel ${channel}` : "editing a channel";
    case "set_channel_permissions":
      return channel ? `updating permissions on ${channel}` : "updating channel permissions";
    case "delete_channel":
      return channel ? `deleting channel ${channel}` : "deleting a channel";
    case "create_role":
      return `creating role ${name || "(new)"}`;
    case "edit_role":
      return role ? `editing role ${role}` : "editing a role";
    case "set_role_position":
      return role ? `moving role ${role}` : "reordering roles";
    case "delete_role":
      return role ? `deleting role ${role}` : "deleting a role";
    case "add_role_to_member":
      return role && member ? `giving ${role} to ${member}` : "updating member roles";
    case "remove_role_from_member":
      return role && member ? `removing ${role} from ${member}` : "updating member roles";
    case "kick_member":
      return member ? `kicking ${member}` : "kicking a member";
    case "ban_member":
      return member ? `banning ${member}` : "banning a member";
    case "unban_member":
      return member ? `unbanning ${member}` : "unbanning a user";
    case "timeout_member":
      return member ? `timing out ${member}` : "timing out a member";
    case "move_member":
      return member ? `moving ${member}` : "moving a member";
    case "delete_message":
      return "deleting a message";
    case "purge_messages":
      return channel ? `cleaning up messages in ${channel}` : "cleaning up messages";
    case "create_invite":
      return "creating an invite";
    case "delete_invite":
      return "deleting an invite";
    case "update_guild":
      return "updating server settings";
    case "create_thread":
      return channel ? `creating a thread in ${channel}` : "creating a thread";
    case "archive_thread":
      return "archiving a thread";
    case "add_reaction":
      return "adding a reaction";
    case "remember":
      return "saving a note";
    case "forget":
      return "updating notes";
    case "schedule_task":
      return name ? `scheduling task "${name}"` : "scheduling a task";
    case "list_scheduled_tasks":
      return "checking scheduled tasks";
    case "cancel_scheduled_task":
      return task ? `cancelling task ${task}` : "cancelling a task";
    case "add_watcher":
      return name ? `adding watcher "${name}"` : "adding a watcher";
    case "list_watchers":
      return "checking watchers";
    case "remove_watcher":
      return watcher ? `removing watcher ${watcher}` : "removing a watcher";
    case "send_dm":
      return member ? `sending a DM to ${member}` : "sending a DM";
    default:
      return `using \`${tool}\``;
  }
}

/** Status line for a progress event: "*working…* — reading messages in #general". */
export function formatProgress(event: TurnProgressEvent): string {
  if (event.kind === "thinking") return event.step <= 1 ? WORKING_TEXT : `${WORKING_TEXT} — thinking…`;
  return `${WORKING_TEXT} — ${describeToolActivity(event.tool, event.args)}`;
}

export interface StatusIO {
  edit(text: string): Promise<unknown>;
  remove(): Promise<unknown>;
}

/**
 * Drives one live status message: updates are throttled and coalesced so a burst of tool calls
 * becomes at most one edit per interval (always showing the latest activity). `finish()` removes
 * the status message before the real reply is posted; `detach()` stops it without deleting.
 */
export class LiveStatus {
  private shown: string;
  private pending: string | null = null;
  private lastEditAt = 0;
  private timer: NodeJS.Timeout | null = null;
  private chain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly io: StatusIO,
    initial: string = WORKING_TEXT,
    private readonly minIntervalMs: number = STATUS_EDIT_INTERVAL_MS,
    private readonly now: () => number = Date.now,
  ) {
    this.shown = shorten(initial, MAX_STATUS_CHARS);
  }

  /** Feed a loop progress event into the status message. */
  update(event: TurnProgressEvent): void {
    this.setText(formatProgress(event));
  }

  /** Queue a new status text (ignored when unchanged or closed). */
  setText(text: string): void {
    if (this.closed) return;
    const next = shorten(text, MAX_STATUS_CHARS);
    if (next === this.shown || next === this.pending) return;
    this.pending = next;
    this.pump();
  }

  private pump(): void {
    if (this.closed || this.pending === null) return;
    const wait = this.lastEditAt + this.minIntervalMs - this.now();
    if (wait <= 0) {
      this.flush();
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pump();
    }, wait);
    this.timer.unref?.();
  }

  private flush(): void {
    const next = this.pending;
    if (next === null) return;
    this.pending = null;
    this.lastEditAt = this.now();
    this.shown = next;
    this.chain = this.chain.then(async () => {
      try {
        await this.io.edit(next);
      } catch {
        /* status edits are best-effort */
      }
    });
  }

  /** Stop future edits and wait for any in-flight edit to settle (the message stays as-is). */
  async detach(): Promise<void> {
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = null;
    await this.chain;
  }

  /** Stop edits and delete the status message (chat replies post the final answer separately). */
  async finish(): Promise<void> {
    await this.detach();
    await this.io.remove().catch(() => undefined);
  }

  /** A controller for when no status message could be sent — every call is a no-op. */
  static noop(): LiveStatus {
    const status = new LiveStatus({ edit: async () => undefined, remove: async () => undefined });
    void status.detach();
    return status;
  }
}

type EditableMessage = { edit(options: unknown): Promise<unknown>; delete(): Promise<unknown> };

/**
 * Send "*working…*" as a reply to the user's message and return a controller that edits it as
 * M1 works and deletes it when the turn is done. Falls back to a plain channel message, then to
 * a no-op controller if the bot can't send messages there.
 */
export async function startMessageStatus(message: Message, channel?: unknown): Promise<LiveStatus> {
  let sent: EditableMessage | null = null;
  try {
    sent = (await message.reply({
      content: WORKING_TEXT,
      allowedMentions: { parse: [], repliedUser: false },
    })) as unknown as EditableMessage;
  } catch {
    try {
      const fallback = (message.channel ?? channel ?? null) as unknown as
        | { send?(options: unknown): Promise<EditableMessage> }
        | null;
      sent = (await fallback?.send?.({ content: WORKING_TEXT, allowedMentions: NO_MENTIONS })) ?? null;
    } catch {
      sent = null;
    }
  }
  if (!sent) return LiveStatus.noop();
  const statusMessage = sent;
  return new LiveStatus({
    edit: (text) => statusMessage.edit({ content: text, allowedMentions: NO_MENTIONS }),
    remove: () => statusMessage.delete(),
  });
}

/** Status controller for a deferred slash-command reply (edited in place, never deleted). */
export function interactionStatus(interaction: ChatInputCommandInteraction): LiveStatus {
  return new LiveStatus({
    edit: (text) => interaction.editReply({ content: text, allowedMentions: NO_MENTIONS }),
    remove: async () => undefined,
  });
}

import type {
  Channel,
  Client,
  Guild,
  GuildMember,
} from "discord.js";
import type { JsonSchema } from "../../agent/types.js";
import type { BrowserController } from "../../browser/manager.js";
import type { DmThrottle } from "../../dm.js";
import type { Logger } from "../../logger.js";
import type { GuildConfig, PendingAction, Store } from "../../store.js";

/** Error whose message is safe and useful to show to Discord users / the model. */
export class ToolError extends Error {
  override name = "ToolError";
}

export interface ToolContext {
  client: Client<true>;
  guild: Guild | null;
  guildId: string;
  channel: Channel;
  channelId: string;
  member: GuildMember | null;
  userId: string;
  userName: string;
  isOwner: boolean;
  isTrusted: boolean;
  config: GuildConfig;
  store: Store;
  dmThrottle: DmThrottle;
  /** M1's browser controller (optional in unit-test fixtures). */
  browser?: BrowserController;
  logger: Logger;
  requestId: string;
  addPending(tool: string, args: Record<string, unknown>, summary: string): Promise<PendingAction>;
}

export interface ToolDef<A = Record<string, unknown>> {
  name: string;
  description: string;
  schema: JsonSchema;
  /** Mutates Discord state; gated to owner / trusted staff. */
  write?: boolean;
  /** Read-only but still restricted to owner / trusted staff (e.g. private notes). */
  staffOnly?: boolean;
  /** Only the bot owner may run it. */
  ownerOnly?: boolean;
  /** Ends the turn with no reply posted (e.g. ignore_message); excluded from read-only runs. */
  silent?: boolean;
  /** Posts output or has side effects that do not belong in read-only runs (e.g. browser_screenshot). */
  readOnlyExcluded?: boolean;
  /** Confirmation required unless the guild enables autoApproveDestructive. */
  destructive?: boolean;
  /** Discord permissions the actor must hold (when not the owner). */
  requires?: bigint;
  execute(ctx: ToolContext, args: A): Promise<unknown>;
}

export interface ExecuteOptions {
  /** Set when replaying a user-confirmed pending action. */
  confirmed?: boolean;
}

export type ToolResult =
  | { ok: true; data: unknown }
  | { ok: false; error: string }
  | { ok: false; confirmation_required: true; pending_id: string; summary: string };

export function optStr(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  return String(v);
}

export function str(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (v === undefined || v === null || String(v).length === 0) {
    throw new ToolError(`\`${key}\` is required`);
  }
  return String(v);
}

export function num(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new ToolError(`\`${key}\` must be a number`);
  return n;
}

export function bool(args: Record<string, unknown>, key: string): boolean | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v === "boolean") return v;
  return String(v).toLowerCase() === "true";
}

export function arr(args: Record<string, unknown>, key: string): string[] | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string") return v.split(",").map((s) => s.trim()).filter(Boolean);
  return undefined;
}

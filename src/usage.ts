import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Logger } from "./logger.js";

interface UsageEvent {
  at: number;
  userId: string;
  tokens: number;
}

interface UsageFile {
  events?: UsageEvent[];
}

export interface UsageBlock {
  kind: "user";
  used: number;
  limit: number;
  windowMs: number;
  resetInMs: number;
}

export interface UsageTopEntry {
  userId: string;
  tokens: number;
}

const FLUSH_DELAY_MS = 2_000;
const MAX_EVENTS = 50_000;

/** 20,000,000 → "20M", 18,400,000 → "18.4M", 500,000 → "500K", 950 → "950". */
export function formatTokens(n: number): string {
  const value = Math.max(0, Math.round(n));
  const trim = (s: string) => s.replace(/\.0+$/, "").replace(/(\.\d*[1-9])0+$/, "$1");
  if (value >= 1_000_000_000) return `${trim((value / 1_000_000_000).toFixed(2))}B`;
  if (value >= 1_000_000) return `${trim((value / 1_000_000).toFixed(1))}M`;
  if (value >= 1_000) return `${trim((value / 1_000).toFixed(1))}K`;
  return String(value);
}

/** 5 min → "5m", 60 min → "1h", 80 min → "1h 20m". */
export function formatReset(ms: number): string {
  const totalMinutes = Math.ceil(Math.max(0, ms) / 60_000);
  if (totalMinutes < 1) return "<1m";
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

/** 5 h → "5h", 90 min → "1h 30m", 30 min → "30m". */
export function windowLabel(windowMs: number): string {
  const totalMinutes = Math.round(windowMs / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (totalMinutes % 60 === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

/** Natural phrase for a rolling window: 1 h → "this hour", 24 h → "today", else "this 5h window". */
export function windowPhrase(windowMs: number): string {
  const totalMinutes = Math.round(windowMs / 60_000);
  if (totalMinutes === 60) return "this hour";
  if (totalMinutes === 24 * 60) return "today";
  return `this ${windowLabel(windowMs)} window`;
}

/**
 * The message shown when a person has used up their allowance for the rolling window. Reports
 * only the percentage left and when usage frees up — no token counts and no configured cap.
 */
export function limitNotice(block: UsageBlock): string {
  return (
    `⚠️ Usage limit reached — 0% usage left ${windowPhrase(block.windowMs)}. ` +
    `Your usage frees up in ~${formatReset(block.resetInMs)}; try again then.`
  );
}

/**
 * Per-person token budget (prompt + completion) over a rolling window ("usage session").
 * Every event records when a model call happened and how many tokens it cost; events older than
 * the window continuously roll off. Persisted to data/usage.json so budgets survive restarts.
 * A limit of 0 (or less) disables the budget.
 */
export class UsageMeter {
  readonly limit: number;
  readonly windowMs: number;
  private events: UsageEvent[] = [];
  private dirty = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly file: string,
    opts: { limit: number; windowMs: number },
    private readonly logger: Logger,
  ) {
    this.limit = Math.max(0, Math.floor(opts.limit));
    this.windowMs = Math.max(1_000, Math.floor(opts.windowMs));
  }

  get enabled(): boolean {
    return this.limit > 0;
  }

  /** Human label for the rolling window, e.g. "5h". */
  get windowText(): string {
    return windowLabel(this.windowMs);
  }

  init(): void {
    if (!existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as UsageFile;
      const now = Date.now();
      const cutoff = now - this.windowMs;
      const raw = Array.isArray(parsed?.events) ? parsed.events : [];
      this.events = raw
        .filter(
          (e): e is UsageEvent =>
            Boolean(e) &&
            typeof e.at === "number" &&
            Number.isFinite(e.at) &&
            typeof e.userId === "string" &&
            typeof e.tokens === "number" &&
            Number.isFinite(e.tokens) &&
            e.tokens > 0 &&
            e.at > cutoff,
        )
        .map((e) => ({ at: e.at, userId: e.userId, tokens: e.tokens }))
        .sort((a, b) => a.at - b.at);
      if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    } catch (err) {
      this.logger.warn("could not read usage.json; starting with an empty usage log", { error: String(err) });
      this.events = [];
    }
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    let drop = 0;
    while (drop < this.events.length && (this.events[drop] as UsageEvent).at <= cutoff) drop += 1;
    if (drop > 0) this.events.splice(0, drop);
  }

  /** Record tokens spent by `userId` (prompt + completion) at `now`. */
  add(userId: string, tokens: number, now: number = Date.now()): void {
    if (!this.enabled) return;
    const amount = Math.max(0, Math.round(tokens));
    if (amount <= 0) return;
    this.events.push({ at: now, userId, tokens: amount });
    this.prune(now);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.scheduleFlush();
  }

  /** Tokens spent by `userId` inside the current window. */
  used(userId: string, now: number = Date.now()): number {
    this.prune(now);
    let total = 0;
    for (const e of this.events) {
      if (e.userId === userId && now - e.at < this.windowMs) total += e.tokens;
    }
    return total;
  }

  /** Tokens left in the current window (Infinity when the budget is disabled). */
  remaining(userId: string, now: number = Date.now()): number {
    if (!this.enabled) return Number.POSITIVE_INFINITY;
    return Math.max(0, this.limit - this.used(userId, now));
  }

  /** 0–100, rounded up so any usable remainder shows at least 1% and only a spent budget shows 0. */
  remainingPercent(userId: string, now: number = Date.now()): number {
    if (!this.enabled) return 100;
    const left = this.limit - this.used(userId, now);
    if (left <= 0) return 0;
    return Math.min(100, Math.max(1, Math.ceil((left / this.limit) * 100)));
  }

  /**
   * Null while `userId` may keep going; otherwise why they're blocked and when their usage will
   * have rolled off enough to fit under the limit again.
   */
  blockReason(userId: string, now: number = Date.now()): UsageBlock | null {
    if (!this.enabled) return null;
    this.prune(now);
    const mine = this.events.filter((e) => e.userId === userId).sort((a, b) => a.at - b.at);
    let total = 0;
    for (const e of mine) total += e.tokens;
    if (total < this.limit) return null;

    // Events expire oldest-first. Find the first event whose expiry drops the remaining total
    // back under the limit; that is when the person can send again.
    let remaining = total;
    let resetAt = now + this.windowMs;
    for (const e of mine) {
      remaining -= e.tokens;
      if (remaining < this.limit) {
        resetAt = e.at + this.windowMs;
        break;
      }
    }
    return {
      kind: "user",
      used: total,
      limit: this.limit,
      windowMs: this.windowMs,
      resetInMs: Math.max(0, resetAt - now),
    };
  }

  /** Heaviest users inside the current window, highest first. */
  topUsers(now: number = Date.now(), n = 6): UsageTopEntry[] {
    this.prune(now);
    const totals = new Map<string, number>();
    for (const e of this.events) {
      if (now - e.at < this.windowMs) totals.set(e.userId, (totals.get(e.userId) ?? 0) + e.tokens);
    }
    return [...totals.entries()]
      .map(([userId, tokens]) => ({ userId, tokens }))
      .sort((a, b) => b.tokens - a.tokens || a.userId.localeCompare(b.userId))
      .slice(0, Math.max(0, n));
  }

  private scheduleFlush(): void {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, FLUSH_DELAY_MS);
    this.timer.unref?.();
  }

  flush(now: number = Date.now()): void {
    if (!this.dirty) return;
    this.dirty = false;
    try {
      this.prune(now);
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify({ events: this.events }), "utf8");
      renameSync(tmp, this.file);
    } catch (err) {
      this.dirty = true;
      this.logger.error("failed to persist usage.json", { error: String(err) });
    }
  }
}

/**
 * One-line usage summary for the rolling window, e.g. "98% usage left this hour" (plus when it
 * frees up if capped). Percentage only — never token counts or the configured cap.
 */
export function usageStatus(meter: UsageMeter, userId: string, now: number = Date.now()): string {
  if (!meter.enabled) return "unlimited usage (no usage limit configured)";
  const left = meter.remainingPercent(userId, now);
  const block = meter.blockReason(userId, now);
  const capped = block ? ` — frees up in ~${formatReset(block.resetInMs)}` : "";
  return `${left}% usage left ${windowPhrase(meter.windowMs)}${capped}`;
}

/**
 * Small grey footer appended to chat / /ask replies, e.g. "-# 98% usage left this hour".
 * Percentage only — never token counts or the configured cap.
 */
export function usageFooter(meter: UsageMeter, userId: string, now: number = Date.now()): string {
  if (!meter.enabled) return "";
  const pct = meter.remainingPercent(userId, now);
  return `\n-# ${pct}% usage left ${windowPhrase(meter.windowMs)}`;
}

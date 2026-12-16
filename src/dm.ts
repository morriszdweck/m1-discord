import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Logger } from "./logger.js";

export interface DmLogEntry {
  at: number;
  from: string;
  to: string;
}

export type DmCheckResult =
  | { ok: true }
  | { ok: false; kind: "target" | "requester"; retryInMs: number; reason: string };

interface DmLogFile {
  log?: DmLogEntry[];
}

const HOUR_MS = 60 * 60 * 1000;
const FLUSH_DELAY_MS = 2_000;

export function formatWait(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return minutes < 60 ? `${minutes}m` : `${(minutes / 60).toFixed(1)}h`;
}

/**
 * Cooldowns for member DMs sent by M1:
 *  - per target user: at most one DM every `cooldownMs` (bot-wide, so nobody gets spammed by several requesters)
 *  - per requester: at most `hourlyLimit` DMs in a rolling hour
 * Persisted to data/dm-log.json so cooldowns survive restarts.
 */
export class DmThrottle {
  readonly cooldownMs: number;
  readonly hourlyLimit: number;
  readonly windowMs: number;
  private log: DmLogEntry[] = [];
  private dirty = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly file: string,
    opts: { cooldownMs: number; hourlyLimit: number; windowMs?: number },
    private readonly logger: Logger,
  ) {
    this.cooldownMs = Math.max(0, opts.cooldownMs);
    this.hourlyLimit = Math.max(1, opts.hourlyLimit);
    this.windowMs = opts.windowMs ?? HOUR_MS;
  }

  private get retentionMs(): number {
    return Math.max(this.cooldownMs, this.windowMs);
  }

  init(): void {
    if (!existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as DmLogFile;
      const now = Date.now();
      const cutoff = now - this.retentionMs;
      this.log = (Array.isArray(parsed.log) ? parsed.log : [])
        .filter(
          (e) =>
            e &&
            typeof e.at === "number" &&
            typeof e.from === "string" &&
            typeof e.to === "string" &&
            e.at > cutoff,
        )
        .sort((a, b) => a.at - b.at);
    } catch (err) {
      this.logger.warn("could not read dm-log.json; starting with an empty DM cooldown log", { error: String(err) });
    }
  }

  private prune(now: number): void {
    const cutoff = now - this.retentionMs;
    let drop = 0;
    while (drop < this.log.length && (this.log[drop] as DmLogEntry).at <= cutoff) drop += 1;
    if (drop > 0) this.log.splice(0, drop);
  }

  /** Null when the DM may be sent; otherwise why not, and when it would be allowed again. */
  check(from: string, to: string, now: number = Date.now()): DmCheckResult {
    this.prune(now);

    if (this.cooldownMs > 0) {
      for (let i = this.log.length - 1; i >= 0; i--) {
        const entry = this.log[i] as DmLogEntry;
        if (entry.to !== to) continue;
        if (now - entry.at < this.cooldownMs) {
          const retryInMs = entry.at + this.cooldownMs - now;
          return {
            ok: false,
            kind: "target",
            retryInMs,
            reason: `I already DM'd that person recently. Cooldown is ${formatWait(this.cooldownMs)} per person — try again in ~${formatWait(retryInMs)}.`,
          };
        }
        break;
      }
    }

    const mine = this.log.filter((e) => e.from === from && now - e.at < this.windowMs);
    if (mine.length >= this.hourlyLimit) {
      const sorted = mine.sort((a, b) => a.at - b.at);
      // Wait until enough of the oldest entries have aged out to get back under the cap.
      const excess = mine.length - this.hourlyLimit + 1;
      const pivot = sorted[Math.min(excess - 1, sorted.length - 1)] as DmLogEntry;
      const retryInMs = Math.max(0, pivot.at + this.windowMs - now);
      return {
        ok: false,
        kind: "requester",
        retryInMs,
        reason: `You've reached the DM limit (${this.hourlyLimit} per hour). Try again in ~${formatWait(retryInMs)}.`,
      };
    }

    return { ok: true };
  }

  record(from: string, to: string, now: number = Date.now()): void {
    this.log.push({ at: now, from, to });
    this.prune(now);
    // Keep the log bounded even under heavy use.
    if (this.log.length > 5_000) this.log.splice(0, this.log.length - 5_000);
    this.scheduleFlush();
  }

  /** How many DMs `from` can still send in the current rolling hour. */
  remainingForRequester(from: string, now: number = Date.now()): number {
    this.prune(now);
    const used = this.log.filter((e) => e.from === from && now - e.at < this.windowMs).length;
    return Math.max(0, this.hourlyLimit - used);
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
      writeFileSync(tmp, JSON.stringify({ log: this.log }), "utf8");
      renameSync(tmp, this.file);
    } catch (err) {
      this.dirty = true;
      this.logger.error("failed to persist dm-log.json", { error: String(err) });
    }
  }
}

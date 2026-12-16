import type { LogLevel } from "./config.js";

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // Discord bot tokens: <base64 id>.<timestamp>.<hmac>
  [/[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{20,}/g, "[redacted-token]"],
  // OpenCode keys
  [/sk-[A-Za-z0-9_-]{8,}/g, "[redacted-key]"],
  [/Bearer\s+[A-Za-z0-9._-]{8,}/gi, "Bearer [redacted]"],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, repl] of SECRET_PATTERNS) out = out.replace(re, repl);
  return out;
}

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

export interface LoggerOptions {
  level: LogLevel;
  /** Receives every already-formatted line, e.g. for /agent logs. */
  sink?: (line: string) => void;
}

export function createLogger(level: LogLevel, sink?: (line: string) => void): Logger {
  const opts: LoggerOptions = { level, sink };
  const threshold = ORDER[opts.level];

  const emit = (lvl: LogLevel, msg: string, meta?: Record<string, unknown>, base?: Record<string, unknown>) => {
    if (ORDER[lvl] < threshold) return;
    const record = { ts: new Date().toISOString(), level: lvl, msg, ...base, ...meta };
    let line: string;
    try {
      line = JSON.stringify(record, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    } catch {
      line = `${record.ts} ${lvl} ${msg}`;
    }
    line = redact(line);
    opts.sink?.(line);
    if (lvl === "error" || lvl === "warn") console.error(line);
    else console.log(line);
  };

  const make = (base?: Record<string, unknown>): Logger => ({
    debug: (m, meta) => emit("debug", m, meta, base),
    info: (m, meta) => emit("info", m, meta, base),
    warn: (m, meta) => emit("warn", m, meta, base),
    error: (m, meta) => emit("error", m, meta, base),
    child: (fields) => make({ ...base, ...fields }),
  });

  return make();
}

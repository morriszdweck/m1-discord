import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_AUTOCOMPACT_TOKENS } from "./context.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface AppConfig {
  /** Bot token from the Discord developer portal. */
  discordToken: string;
  /** Discord user IDs allowed to run owner-only commands and destructive tools. */
  ownerIds: string[];
  /** Empty array means "every guild the bot is a member of". */
  allowedGuildIds: string[];
  /** Guild names M1 leaves and ignores completely (EXCLUDED_GUILD_NAMES, comma-separated). */
  excludedGuildNames: string[];
  /** Guild IDs permanently excluded (EXCLUDED_GUILD_IDS, comma-separated snowflakes). */
  excludedGuildIds: string[];
  apiKey: string;
  baseUrl: string;
  model: string;
  reasoningEffort: string;
  dataDir: string;
  logLevel: LogLevel;
  healthHost: string;
  healthPort: number;
  confirmTtlSeconds: number;
  /** Per-person cooldown for member DMs sent by M1 (minutes; 0 disables the per-person cooldown). */
  dmCooldownMinutes: number;
  /** Max member DMs one requester can send per rolling hour. */
  dmHourlyLimit: number;
  /** Estimated prompt-token budget at which older tool steps are auto-compacted (0 disables). */
  autoCompactTokens: number;
  /** Explicit Chromium executable for M1's browser (optional; auto-detected when empty). */
  browserExecutable?: string;
  /** When set, the bot uses a deterministic offline model instead of OpenCode Go. */
  mockLlm: boolean;
  /** Bot application id (optional; resolved at runtime when absent). */
  clientId?: string;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

const LEVELS: LogLevel[] = ["debug", "info", "warn", "error"];

/** Minimal .env reader so `npm run dev` needs no extra flags. */
export function readDotEnv(path = resolve(process.cwd(), ".env")): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function splitIds(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,\s]+/)
    .map((v) => v.trim())
    .filter((v) => /^\d{15,25}$/.test(v));
}

function splitNames(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

function intOr(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function autoCompactTokensOr(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_AUTOCOMPACT_TOKENS;
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n)) return DEFAULT_AUTOCOMPACT_TOKENS;
  if (n <= 0) return 0; // explicitly disabled
  return Math.min(2_000_000, Math.max(8_000, n));
}

export interface LoadOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Permit a tokenless boot so offline tests and `doctor` can import config. */
  allowMissingCredentials?: boolean;
}

export function loadConfig(options: LoadOptions = {}): AppConfig {
  const cwd = options.cwd ?? process.cwd();
  const fileEnv = readDotEnv(resolve(cwd, ".env"));
  const env = { ...fileEnv, ...options.env } as Record<string, string | undefined>;

  const token = (env.DISCORD_TOKEN ?? "").trim();
  const apiKey = (env.OPENCODE_API_KEY ?? "").trim();
  const mock = env.MOCK_LLM === "1" || env.MOCK_LLM === "true";

  if (!token && !options.allowMissingCredentials) {
    throw new ConfigError("DISCORD_TOKEN is missing. Copy .env.example to .env and fill it in.");
  }
  if (!apiKey && !mock && !options.allowMissingCredentials) {
    throw new ConfigError("OPENCODE_API_KEY is missing. Set it in .env or set MOCK_LLM=1 for an offline smoke test.");
  }

  const logLevelRaw = (env.LOG_LEVEL ?? "info").toLowerCase();
  const logLevel = (LEVELS as string[]).includes(logLevelRaw) ? (logLevelRaw as LogLevel) : "info";

  const dataDir = resolve(cwd, env.DATA_DIR ?? "./data");

  return {
    discordToken: token,
    ownerIds: [...splitIds(env.DISCORD_OWNER_ID), ...splitIds(env.EXTRA_OWNER_IDS)],
    allowedGuildIds: splitIds(env.ALLOWED_GUILD_IDS),
    excludedGuildNames: splitNames(env.EXCLUDED_GUILD_NAMES),
    excludedGuildIds: splitIds(env.EXCLUDED_GUILD_IDS),
    apiKey,
    baseUrl: (env.OPENCODE_BASE_URL ?? "https://opencode.ai/inference/go/openai/v1").replace(/\/+$/, ""),
    model: (env.OPENCODE_MODEL ?? "deepseek-v4.1-flash").trim(),
    reasoningEffort: (env.OPENCODE_REASONING_EFFORT ?? "high").trim(),
    dataDir,
    logLevel,
    healthHost: env.HEALTH_HOST ?? "127.0.0.1",
    healthPort: intOr(env.HEALTH_PORT, 8790, 0, 65535),
    confirmTtlSeconds: intOr(env.CONFIRM_TTL_SECONDS, 900, 30, 86_400),
    dmCooldownMinutes: intOr(env.DM_COOLDOWN_MINUTES, 60, 0, 10_080),
    dmHourlyLimit: intOr(env.DM_HOURLY_LIMIT, 5, 1, 100),
    autoCompactTokens: autoCompactTokensOr(env.AUTOCOMPACT_AT_TOKENS),
    browserExecutable: env.BROWSER_EXECUTABLE?.trim() || undefined,
    mockLlm: mock,
    clientId: env.DISCORD_CLIENT_ID?.trim() || undefined,
  };
}

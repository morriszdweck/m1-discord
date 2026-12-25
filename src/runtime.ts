import type { Client } from "discord.js";
import type { BrowserManager } from "./browser/manager.js";
import type { AppConfig } from "./config.js";
import type { DmThrottle } from "./dm.js";
import type { Llm } from "./agent/types.js";
import type { Logger } from "./logger.js";
import type { KeyedQueue } from "./queue.js";
import type { Store } from "./store.js";

export interface RuntimeStats {
  turns: number;
  toolCalls: number;
  errors: number;
  lastError?: string;
  lastErrorAt?: string;
  promptTokens: number;
  completionTokens: number;
}

export interface Runtime {
  client: Client<true>;
  config: AppConfig;
  store: Store;
  llm: Llm;
  logger: Logger;
  queue: KeyedQueue;
  dmThrottle: DmThrottle;
  browser: BrowserManager;
  /** Permanently excluded guild IDs (kept in sync with the store). */
  excludedGuildIds: Set<string>;
  startedAt: number;
  ownerIds: Set<string>;
  stats: RuntimeStats;
}

export function isOwner(runtime: Runtime, userId: string | null | undefined): boolean {
  return Boolean(userId && runtime.ownerIds.has(userId));
}

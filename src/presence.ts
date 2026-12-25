import { ActivityType } from "discord.js";
import { activeRuns, setRunListener } from "./control.js";
import { activeGuildCount } from "./guild-filter.js";
import type { Runtime } from "./runtime.js";

/** Discord rate-limits presence updates; coalesce changes and send at most one every 4s. */
const MIN_INTERVAL_MS = 4_000;
let lastSentAt = 0;
let timer: NodeJS.Timeout | null = null;
let pendingRuntime: Runtime | null = null;

export function idlePresenceName(guildCount: number): string {
  return guildCount === 1 ? "over 1 server" : `over ${guildCount} servers`;
}

/**
 * Pure: what M1's Discord status should say right now, phrased to read after "Watching …".
 * Idle → "over N servers"; working → the most recent run's label (e.g. "#web-chat"),
 * with a "+N more" suffix when several runs overlap. Labels never include server names.
 */
export function presenceName(runtime: Runtime, guildId?: string): string {
  const all = activeRuns().filter((r) => !r.controller.signal.aborted);
  const runs = guildId ? all.filter((r) => r.guildId === guildId) : all;
  if (runs.length === 0) {
    return idlePresenceName(
      activeGuildCount(runtime.client.guilds.cache.values(), runtime.config?.excludedGuildNames, runtime.excludedGuildIds),
    );
  }
  const latest = runs.reduce((a, b) => (b.startedAt >= a.startedAt ? b : a));
  return runs.length > 1 ? `${latest.label} (+${runs.length - 1} more)` : latest.label;
}

function send(runtime: Runtime): void {
  lastSentAt = Date.now();
  try {
    runtime.client.user.setPresence({
      status: "online",
      activities: [{ name: presenceName(runtime), type: ActivityType.Watching }],
    });
  } catch {
    /* presence is cosmetic */
  }
}

/** Debounced presence refresh, called whenever a run starts or ends. */
export function schedulePresence(runtime: Runtime): void {
  pendingRuntime = runtime;
  if (timer) return;
  const wait = Math.max(0, MIN_INTERVAL_MS - (Date.now() - lastSentAt));
  timer = setTimeout(() => {
    timer = null;
    const rt = pendingRuntime;
    pendingRuntime = null;
    if (rt) send(rt);
  }, wait);
  timer.unref?.();
}

/** Call once on startup: sets the idle presence and subscribes to run changes. */
export function startPresence(runtime: Runtime): void {
  lastSentAt = 0;
  setRunListener(() => schedulePresence(runtime));
  send(runtime);
}

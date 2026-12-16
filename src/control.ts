/**
 * Registry of in-flight agent runs so "stop" can abort whatever M1 is doing in a server:
 * chat turns, /ask, scheduled tasks, watchers and heartbeats all register here and pass
 * their AbortSignal into runTurn (which stops before the next model call or tool call).
 */

export interface ActiveRun {
  guildId: string;
  label: string;
  controller: AbortController;
  startedAt: number;
}

const active = new Set<ActiveRun>();
let listener: (() => void) | null = null;

/** Called whenever the set of active runs changes (used to refresh the bot's Discord status). */
export function setRunListener(fn: (() => void) | null): void {
  listener = fn;
}

function notify(): void {
  try {
    listener?.();
  } catch {
    /* a listener must never break a run */
  }
}

export function beginRun(guildId: string, label: string): ActiveRun {
  const run: ActiveRun = { guildId, label, controller: new AbortController(), startedAt: Date.now() };
  active.add(run);
  notify();
  return run;
}

export function endRun(run: ActiveRun): void {
  if (active.delete(run)) notify();
}

/** Aborts every active run in a guild and returns how many were still running. */
export function stopGuild(guildId: string): number {
  let stopped = 0;
  for (const run of [...active]) {
    if (run.guildId !== guildId) continue;
    if (!run.controller.signal.aborted) {
      run.controller.abort();
      stopped += 1;
    }
  }
  if (stopped > 0) notify();
  return stopped;
}

export function activeRuns(guildId?: string): ActiveRun[] {
  return [...active].filter((run) => (guildId ? run.guildId === guildId : true));
}

/** Test helper. */
export function clearAllRuns(): void {
  for (const run of active) run.controller.abort();
  active.clear();
  notify();
}

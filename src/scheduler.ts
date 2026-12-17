import { tickHeartbeat } from "./heartbeat.js";
import type { Runtime } from "./runtime.js";
import { tickTasks } from "./tasks.js";
import { tickWatchers } from "./watchers.js";

let running = false;

/** One scheduler pass: daily heartbeat, due scheduled tasks, unanswered-question watchers. */
export async function tickAll(runtime: Runtime, now: Date = new Date()): Promise<void> {
  if (running) return;
  running = true;
  try {
    await tickHeartbeat(runtime, now).catch((err) => runtime.logger.error("heartbeat tick error", { err: (err as Error).message }));
    await tickTasks(runtime, now).catch((err) => runtime.logger.error("task tick error", { err: (err as Error).message }));
    await tickWatchers(runtime, now).catch((err) => runtime.logger.error("watcher tick error", { err: (err as Error).message }));
  } finally {
    running = false;
  }
}

/**
 * Starts the always-on scheduler: ticks every 30s plus one pass shortly after boot
 * (so missed heartbeats run right away and due tasks fire soon after a restart).
 */
export function startScheduler(runtime: Runtime, tickMs = 30_000): NodeJS.Timeout {
  const run = () => {
    void tickAll(runtime).catch((err) => runtime.logger.error("scheduler tick crashed", { err: (err as Error).message }));
  };
  const timer = setInterval(run, tickMs);
  timer.unref?.();
  const first = setTimeout(run, 8_000);
  first.unref?.();
  runtime.logger.info("scheduler started", { tickMs, heartbeat: "daily per server", tasks: "scheduled", watchers: "keyword + unanswered + join + channel + check" });
  return timer;
}

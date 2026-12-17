import type { Guild } from "discord.js";
import { runTurn } from "./agent/loop.js";
import { beginRun, endRun } from "./control.js";
import { limitNotice } from "./usage.js";
import { buildSystemPrompt } from "./agent/prompt.js";
import { buildToolContext, replyToChannel, type Invocation } from "./discord/router.js";
import type { Runtime } from "./runtime.js";
import { formatLocal, nextRunAfter } from "./schedule.js";
import type { ScheduledTask } from "./store.js";

const running = new Set<string>();
const MAX_TASKS_PER_TICK = 5;

export interface TaskRunResult {
  ran: boolean;
  status: string;
  posted?: boolean;
  text?: string;
}

function resolveChannel(guild: Guild, channelId: string | null | undefined) {
  if (!channelId) return null;
  const ch = guild.channels.cache.get(channelId);
  if (ch && ch.isTextBased() && !ch.isThread()) return ch;
  return null;
}

/** Runs one scheduled task through the agent loop as the person who created it. */
export async function runScheduledTask(
  runtime: Runtime,
  guild: Guild,
  task: ScheduledTask,
  opts: { manual?: boolean } = {},
): Promise<TaskRunResult> {
  const key = `task:${task.id}`;
  if (running.has(key)) return { ran: false, status: "already running" };
  running.add(key);
  try {
    const config = await runtime.store.getConfig(guild.id);
    const channel =
      resolveChannel(guild, task.channelId) ??
      resolveChannel(guild, await runtime.store.activeChannel(guild.id)) ??
      (guild.systemChannel && guild.systemChannel.isTextBased() ? guild.systemChannel : null);
    if (!channel) return { ran: false, status: "error: no writable channel" };

    // Charge the creator's token budget; skip without spending when it's already used up.
    const preBudget = runtime.usage.blockReason(task.createdBy);
    if (preBudget) {
      runtime.logger.info("scheduled task skipped: token budget reached", {
        guildId: guild.id,
        taskId: task.id,
        name: task.name,
        used: preBudget.used,
        limit: preBudget.limit,
      });
      return { ran: false, status: "skipped — creator's token budget reached" };
    }

    const creator = await guild.members.fetch(task.createdBy).catch(() => null);
    const member = creator ?? guild.members.me ?? null;
    const inv: Invocation = {
      guild,
      guildId: guild.id,
      channel,
      channelId: channel.id,
      member,
      authorId: task.createdBy,
      authorName: `scheduled task "${task.name}"`,
      config,
    };
    const ctx = await buildToolContext(runtime, inv);
    const notes = (await runtime.store.listNotes(guild.id)).filter(
      (n) => n.scope === "guild" || (n.scope === "channel" && n.channelId === channel.id),
    );
    const transcript = await runtime.store.recentMessages(guild.id, channel.id, 10);
    const channelName = "name" in channel ? String(channel.name) : "channel";
    const system = buildSystemPrompt({
      botName: runtime.client.user.username,
      botId: runtime.client.user.id,
      guildName: guild.name,
      channelName,
      actorName: inv.authorName,
      actorId: task.createdBy,
      isOwner: ctx.isOwner,
      isTrusted: ctx.isTrusted,
      persona: config.persona,
      notes,
      transcript,
      botPermissions: guild.members.me?.permissions.toArray() ?? [],
    });
    const user = [
      `[SCHEDULED TASK — "${task.name}" — ${formatLocal(new Date())} (${task.scheduleText})]`,
      "This task runs automatically on a schedule set by the owner. Nobody is typing right now.",
      "",
      "Task:",
      task.prompt,
      "",
      `When finished, reply with the message to post in <#${channel.id}>, or reply with exactly SKIP if there is nothing worth posting.`,
    ].join("\n");

    const started = Date.now();
    const run = beginRun(guild.id, `the ${task.name} task`);
    let result;
    try {
      result = await runTurn({
        llm: runtime.llm,
        ctx,
        system,
        user,
        maxSteps: 12,
        logger: runtime.logger.child({ guildId: guild.id, channelId: channel.id, taskId: task.id }),
        sessionId: `${guild.id}:task:${task.id}`,
        signal: run.controller.signal,
        onUsage: (u) => runtime.usage.add(task.createdBy, u.prompt + u.completion),
        limitReason: () => {
          const block = runtime.usage.blockReason(task.createdBy);
          return block ? limitNotice(block) : null;
        },
      });
    } finally {
      endRun(run);
    }
    runtime.stats.turns += 1;
    runtime.stats.toolCalls += result.toolCalls;
    runtime.stats.promptTokens += result.usage.prompt;
    runtime.stats.completionTokens += result.usage.completion;

    const skip = result.stopped || /^skip\b/i.test(result.text.trim());
    if (!skip) {
      await replyToChannel(runtime, channel, result.text);
      await runtime.store.appendMessage(guild.id, channel.id, {
        authorId: runtime.client.user.id,
        authorName: runtime.client.user.username,
        content: result.text,
        at: new Date().toISOString(),
        bot: true,
      });
    }
    const status = result.limited
      ? "token budget reached — stopped mid-task"
      : result.stopped
        ? "stopped by request"
        : skip
          ? "ok (nothing worth posting)"
          : `ok — posted in #${channelName}`;
    runtime.logger.info("scheduled task complete", {
      guildId: guild.id,
      taskId: task.id,
      name: task.name,
      manual: Boolean(opts.manual),
      steps: result.steps,
      tools: result.toolCalls,
      ms: Date.now() - started,
      posted: !skip,
      stopped: result.stopped || undefined,
      limited: result.limited || undefined,
      truncated: result.truncated || undefined,
    });
    return { ran: true, status, posted: !skip, text: result.text };
  } catch (err) {
    runtime.stats.errors += 1;
    runtime.stats.lastError = (err as Error).message;
    runtime.stats.lastErrorAt = new Date().toISOString();
    runtime.logger.error("scheduled task failed", {
      guildId: guild.id,
      taskId: task.id,
      name: task.name,
      err: (err as Error).message,
    });
    return { ran: false, status: `error: ${(err as Error).message}` };
  } finally {
    running.delete(key);
  }
}

/**
 * Runs every due task once. The next run time is advanced BEFORE the task executes, so a crash or a
 * slow run can never trigger the same slot twice; one-off tasks disable themselves after firing.
 */
export async function tickTasks(
  runtime: Runtime,
  now: Date = new Date(),
  runner: typeof runScheduledTask = runScheduledTask,
): Promise<string[]> {
  const ran: string[] = [];
  for (const guild of runtime.client.guilds.cache.values()) {
    if (runtime.config.allowedGuildIds.length > 0 && !runtime.config.allowedGuildIds.includes(guild.id)) continue;
    let tasks: ScheduledTask[];
    try {
      tasks = await runtime.store.listTasks(guild.id);
    } catch (err) {
      runtime.logger.error("could not list scheduled tasks", { guildId: guild.id, err: (err as Error).message });
      continue;
    }
    let fired = 0;
    for (const task of tasks) {
      if (fired >= MAX_TASKS_PER_TICK) break;
      if (!task.enabled) continue;
      if (Date.parse(task.nextRunAt) > now.getTime()) continue;
      if (running.has(`task:${task.id}`)) continue;

      const next = task.schedule.kind === "once" ? null : nextRunAfter(task.schedule, now);
      await runtime.store.updateTask(guild.id, task.id, {
        nextRunAt: next ? next.toISOString() : task.nextRunAt,
        enabled: next ? task.enabled : false,
      });
      fired += 1;
      try {
        const res = await runner(runtime, guild, task, {});
        await runtime.store.updateTask(guild.id, task.id, {
          lastRunAt: new Date().toISOString(),
          lastStatus: res.status,
        });
        if (res.ran) ran.push(task.id);
      } catch (err) {
        runtime.logger.error("task runner threw", { guildId: guild.id, taskId: task.id, err: (err as Error).message });
        await runtime.store.updateTask(guild.id, task.id, {
          lastRunAt: new Date().toISOString(),
          lastStatus: `error: ${(err as Error).message}`,
        });
      }
    }
  }
  return ran;
}

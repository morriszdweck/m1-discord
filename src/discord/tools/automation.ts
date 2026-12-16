import { INT, STR, objectSchema } from "../../agent/schema.js";
import { formatLocal, parseSchedule } from "../../schedule.js";
import { requireGuild } from "../guards.js";
import { resolveChannel } from "../resolve.js";
import { ToolError, type ToolContext, type ToolDef } from "./types.js";

/** Resolve an optional channel argument (name / #mention / id) to a text channel id; default = current channel. */
function targetChannelId(ctx: ToolContext, ref: unknown): string {
  if (ref === undefined || ref === null || String(ref).trim() === "") return ctx.channelId;
  const guild = requireGuild(ctx);
  const channel = resolveChannel(guild, String(ref));
  if (!channel.isTextBased()) throw new ToolError(`#${channel.name} is not a text channel.`);
  return channel.id;
}

export const automationTools: ToolDef[] = [
  {
    name: "schedule_task",
    description:
      "Schedule an automatic task: M1 will run `prompt` later or repeatedly (every N minutes/hours, daily, weekdays, weekly) and post the result in the channel. Use this whenever staff ask for something recurring, later, or 'every hour' — you DO have a built-in scheduler. Times are the bot host's local time.",
    schema: objectSchema(
      {
        when: STR(
          'When to run: "every 1h", "every 30m", "daily 09:00", "weekdays 08:30", "weekly mon 10:00", "in 2h", "once 2026-12-16 18:00", or "09:00".',
          { maxLength: 60 },
        ),
        prompt: STR("What M1 should do when the task fires. Be specific and self-contained.", { maxLength: 1000 }),
        name: STR("Short label for the task (optional).", { maxLength: 60 }),
        channel: STR("Channel name/#mention/id where it runs and posts (default: this channel)."),
      },
      ["when", "prompt"],
    ),
    write: true,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const rawWhen = String(args.when).trim();
      let parsed;
      try {
        parsed = parseSchedule(rawWhen);
      } catch (err) {
        throw new ToolError((err as Error).message);
      }
      const prompt = String(args.prompt).trim();
      if (!prompt) throw new ToolError("`prompt` cannot be empty.");
      const channelId = targetChannelId(ctx, args.channel);
      const channelName = guild.channels.cache.get(channelId)?.name ?? channelId;
      const name = (args.name ? String(args.name) : prompt.split(/\s+/).slice(0, 5).join(" ")).slice(0, 60);

      const task = await ctx.store.addTask(ctx.guildId, {
        name,
        prompt,
        schedule: parsed.schedule,
        scheduleText: parsed.scheduleText,
        channelId,
        createdBy: ctx.userId,
        createdByName: ctx.userName,
        nextRunAt: parsed.nextRunAt,
        enabled: true,
      });
      ctx.logger.info("scheduled task added via chat", { guildId: ctx.guildId, taskId: task.id, name: task.name, schedule: task.scheduleText, by: ctx.userId });
      return {
        task_id: task.id,
        name: task.name,
        when: task.scheduleText,
        next_run: formatLocal(new Date(task.nextRunAt)),
        channel: `#${channelName}`,
        note: "It will run automatically on the scheduler, even when nobody is chatting. Local time is the bot host's timezone.",
      };
    },
  },
  {
    name: "list_scheduled_tasks",
    description: "List the scheduled tasks in this server with their ids, schedules, next run times, and last status.",
    schema: objectSchema({}),
    staffOnly: true,
    execute: async (ctx) => {
      requireGuild(ctx);
      const tasks = await ctx.store.listTasks(ctx.guildId);
      return {
        count: tasks.length,
        tasks: tasks.map((t) => ({
          id: t.id,
          name: t.name,
          when: t.scheduleText,
          next_run: t.enabled ? formatLocal(new Date(t.nextRunAt)) : "disabled",
          channel_id: t.channelId,
          enabled: t.enabled,
          created_by: t.createdByName ?? t.createdBy,
          last_run: t.lastRunAt ? formatLocal(new Date(t.lastRunAt)) : null,
          last_status: t.lastStatus ?? null,
        })),
      };
    },
  },
  {
    name: "cancel_scheduled_task",
    description: "Cancel (remove) a scheduled task by id or name. Staff can cancel tasks they created themselves; the owner can cancel any.",
    schema: objectSchema({ task: STR("Task id or name.") }, ["task"]),
    write: true,
    execute: async (ctx, args) => {
      requireGuild(ctx);
      const task = await ctx.store.findTask(ctx.guildId, String(args.task));
      if (!task) throw new ToolError(`No scheduled task matches "${args.task}". Try list_scheduled_tasks.`);
      if (!ctx.isOwner && task.createdBy !== ctx.userId) {
        throw new ToolError("You can only cancel tasks you created yourself (or ask the owner).");
      }
      await ctx.store.removeTask(ctx.guildId, task.id);
      ctx.logger.info("scheduled task cancelled via chat", { guildId: ctx.guildId, taskId: task.id, by: ctx.userId });
      return { cancelled: true, task_id: task.id, name: task.name };
    },
  },
  {
    name: "add_watcher",
    description:
      "Create a watcher that makes M1 react automatically: type 'keyword' (a message contains one of your phrases), 'unanswered' (a question in a channel gets no reply for N minutes), or 'join' (a human joins the server). When it fires, M1 runs `prompt` and posts the result in the target channel.",
    schema: objectSchema(
      {
        type: STR("keyword | unanswered | join", { enum: ["keyword", "unanswered", "join"] }),
        prompt: STR("What M1 should do when the watcher fires.", { maxLength: 1000 }),
        name: STR("Short label (optional).", { maxLength: 60 }),
        channel: STR("Target channel (keyword: where alerts are posted; unanswered: channel to watch and post in; join: welcome channel). Default: this channel."),
        monitor: STR("keyword only: restrict monitoring to this channel (optional; default all channels)."),
        match: STR("keyword only: comma-separated words/phrases to watch for."),
        minutes: INT("unanswered only: minutes without a reply before firing (default 60).", { minimum: 1, maximum: 1440 }),
        cooldown_minutes: INT("Minimum minutes between triggers (defaults: keyword 10, unanswered 60, join 0).", { minimum: 0, maximum: 10080 }),
      },
      ["type", "prompt"],
    ),
    write: true,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const type = String(args.type) as "keyword" | "unanswered" | "join";
      const prompt = String(args.prompt).trim();
      if (!prompt) throw new ToolError("`prompt` cannot be empty.");
      const channelId = targetChannelId(ctx, args.channel);
      const channelName = guild.channels.cache.get(channelId)?.name ?? channelId;
      const cooldownOpt = typeof args.cooldown_minutes === "number" ? args.cooldown_minutes : undefined;

      if (type === "keyword") {
        const keywords = String(args.match ?? "")
          .split(",")
          .map((k) => k.trim())
          .filter(Boolean);
        if (keywords.length === 0) throw new ToolError("Keyword watchers need `match`: comma-separated words or phrases.");
        const monitorId = args.monitor !== undefined && args.monitor !== null && String(args.monitor).trim() !== ""
          ? targetChannelId(ctx, args.monitor)
          : null;
        const name = (args.name ? String(args.name) : `keyword-${keywords[0]}`).slice(0, 60);
        const watcher = await ctx.store.addWatcher(ctx.guildId, {
          name,
          type,
          prompt,
          channelId,
          monitorChannelId: monitorId,
          keywords,
          cooldownMinutes: cooldownOpt ?? 10,
          createdBy: ctx.userId,
          enabled: true,
        });
        ctx.logger.info("watcher added via chat", { guildId: ctx.guildId, watcherId: watcher.id, type, by: ctx.userId });
        return {
          watcher_id: watcher.id,
          name: watcher.name,
          type,
          keywords,
          posts_in: `#${channelName}`,
          watching: monitorId ? `#${guild.channels.cache.get(monitorId)?.name ?? monitorId}` : "all channels",
          cooldown_minutes: watcher.cooldownMinutes,
        };
      }
      if (type === "unanswered") {
        const minutes = typeof args.minutes === "number" ? args.minutes : 60;
        const name = (args.name ? String(args.name) : `unanswered-${channelName}`).slice(0, 60);
        const watcher = await ctx.store.addWatcher(ctx.guildId, {
          name,
          type,
          prompt,
          channelId,
          monitorChannelId: channelId,
          minutes,
          cooldownMinutes: cooldownOpt ?? 60,
          createdBy: ctx.userId,
          enabled: true,
          seenIds: [],
        });
        ctx.logger.info("watcher added via chat", { guildId: ctx.guildId, watcherId: watcher.id, type, by: ctx.userId });
        return {
          watcher_id: watcher.id,
          name: watcher.name,
          type,
          watches: `#${channelName}`,
          minutes,
          cooldown_minutes: watcher.cooldownMinutes,
        };
      }
      const name = (args.name ? String(args.name) : `join-${channelName}`).slice(0, 60);
      const watcher = await ctx.store.addWatcher(ctx.guildId, {
        name,
        type: "join",
        prompt,
        channelId,
        cooldownMinutes: cooldownOpt ?? 0,
        createdBy: ctx.userId,
        enabled: true,
      });
      ctx.logger.info("watcher added via chat", { guildId: ctx.guildId, watcherId: watcher.id, type: "join", by: ctx.userId });
      return { watcher_id: watcher.id, name: watcher.name, type: "join", posts_in: `#${channelName}` };
    },
  },
  {
    name: "list_watchers",
    description: "List the watchers in this server with their ids, types, rules, targets and last trigger time.",
    schema: objectSchema({}),
    staffOnly: true,
    execute: async (ctx) => {
      requireGuild(ctx);
      const watchers = await ctx.store.listWatchers(ctx.guildId);
      return {
        count: watchers.length,
        watchers: watchers.map((w) => ({
          id: w.id,
          name: w.name,
          type: w.type,
          enabled: w.enabled,
          prompt: w.prompt.slice(0, 160),
          keywords: w.type === "keyword" ? (w.keywords ?? []) : undefined,
          monitor_channel_id: w.monitorChannelId ?? undefined,
          minutes: w.minutes,
          channel_id: w.channelId,
          cooldown_minutes: w.cooldownMinutes,
          created_by: w.createdBy,
          last_triggered: w.lastTriggeredAt ? formatLocal(new Date(w.lastTriggeredAt)) : null,
        })),
      };
    },
  },
  {
    name: "remove_watcher",
    description: "Remove a watcher by id or name. Staff can remove watchers they created themselves; the owner can remove any.",
    schema: objectSchema({ watcher: STR("Watcher id or name.") }, ["watcher"]),
    write: true,
    execute: async (ctx, args) => {
      requireGuild(ctx);
      const watcher = await ctx.store.findWatcher(ctx.guildId, String(args.watcher));
      if (!watcher) throw new ToolError(`No watcher matches "${args.watcher}". Try list_watchers.`);
      if (!ctx.isOwner && watcher.createdBy !== ctx.userId) {
        throw new ToolError("You can only remove watchers you created yourself (or ask the owner).");
      }
      await ctx.store.removeWatcher(ctx.guildId, watcher.id);
      ctx.logger.info("watcher removed via chat", { guildId: ctx.guildId, watcherId: watcher.id, by: ctx.userId });
      return { removed: true, watcher_id: watcher.id, name: watcher.name };
    },
  },
];

import {
  Events,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from "discord.js";
import { GoClient } from "../agent/llm.js";
import { isOwner, type Runtime } from "../runtime.js";
import { DEFAULT_PERSONA, type GuildConfig, type WatcherType } from "../store.js";
import { chunkMessage, formatDuration, sanitizeOutgoing, shorten } from "../text.js";
import { runHeartbeat } from "../heartbeat.js";
import { formatLocal, parseSchedule } from "../schedule.js";
import { runScheduledTask } from "../tasks.js";
import { formatWait } from "../dm.js";
import { buildToolContext, canInteract, guildKeyOf, invocationFromInteraction, isStaff, runAgentTurn } from "./router.js";
import { getTool } from "./tools/index.js";
import { ToolError } from "./tools/types.js";
import { activeRuns, stopGuild } from "../control.js";
import { runWatcherManually } from "../watchers.js";
import { describeChanges, parseChangeKinds } from "../watcher-rules.js";
import { activeGuildCount, isExcludedGuild } from "../guild-filter.js";

const agentCommand = new SlashCommandBuilder()
  .setName("agent")
  .setDescription("Control M1, this server's agent")
  .addSubcommand((s) => s.setName("status").setDescription("Show M1's status and this server's settings"))
  .addSubcommand((s) => s.setName("help").setDescription("What M1 can do and how to use it"))
  .addSubcommand((s) =>
    s
      .setName("persona")
      .setDescription("Set, view, or reset M1's role/persona for this server (owner)")
      .addStringOption((o) =>
        o.setName("text").setDescription("New persona text. Omit to view; pass 'reset' for the default.").setMaxLength(4000),
      ),
  )
  .addSubcommand((s) =>
    s
      .setName("attitude")
      .setDescription("Casual attitude: swears a bit and pushes back when messed with (default: on) (owner)")
      .addBooleanOption((o) =>
        o.setName("enabled").setDescription("true = attitude on; false = plain professional tone. Omit to view."),
      ),
  )
  .addSubcommand((s) =>
    s
      .setName("autonomy")
      .setDescription("When M1 replies in this server (owner)")
      .addStringOption((o) =>
        o
          .setName("mode")
          .setDescription("mention = only when mentioned; channels = mention + auto channels; all = every message")
          .setRequired(true)
          .addChoices(
            { name: "mention only", value: "mention" },
            { name: "auto channels", value: "channels" },
            { name: "all messages", value: "all" },
          ),
      ),
  )
  .addSubcommand((s) =>
    s
      .setName("access")
      .setDescription("Who can talk to and direct M1 in this server (owner)")
      .addStringOption((o) =>
        o
          .setName("mode")
          .setDescription("owner = only you; staff = you + trusted users; everyone = any member (read-only for them)")
          .setRequired(true)
          .addChoices(
            { name: "owner only", value: "owner" },
            { name: "staff only", value: "staff" },
            { name: "everyone", value: "everyone" },
          ),
      ),
  )
  .addSubcommand((s) =>
    s
      .setName("channel")
      .setDescription("Add or remove a channel where M1 replies to every message (owner)")
      .addStringOption((o) =>
        o
          .setName("action")
          .setDescription("add or remove")
          .setRequired(true)
          .addChoices({ name: "add", value: "add" }, { name: "remove", value: "remove" }),
      )
      .addChannelOption((o) => o.setName("channel").setDescription("The channel").setRequired(true)),
  )
  .addSubcommand((s) =>
    s
      .setName("autoapprove")
      .setDescription("Require a yes/no confirmation before destructive actions (default: off) (owner)")
      .addBooleanOption((o) => o.setName("enabled").setDescription("true = run destructive actions directly; false = ask yes/no first").setRequired(true)),
  )
  .addSubcommand((s) =>
    s
      .setName("memberadmin")
      .setDescription("Let members with Manage Server run admin tools too (owner)")
      .addBooleanOption((o) => o.setName("enabled").setDescription("On or off").setRequired(true)),
  )
  .addSubcommand((s) =>
    s
      .setName("trust")
      .setDescription("Let a specific user run admin tools (owner)")
      .addStringOption((o) =>
        o
          .setName("action")
          .setDescription("add, remove, or list")
          .setRequired(true)
          .addChoices({ name: "add", value: "add" }, { name: "remove", value: "remove" }, { name: "list", value: "list" }),
      )
      .addUserOption((o) => o.setName("user").setDescription("The user")),
  )
  .addSubcommand((s) =>
    s
      .setName("heartbeat")
      .setDescription("Daily read-only server check-up that posts a short report (owner)")
      .addBooleanOption((o) => o.setName("enabled").setDescription("Turn the daily heartbeat on or off"))
      .addIntegerOption((o) =>
        o.setName("hour").setDescription("Hour of day to run, 0-23, bot local time (default 9)").setMinValue(0).setMaxValue(23),
      )
      .addChannelOption((o) => o.setName("channel").setDescription("Where to post the report (default: most recently active channel)"))
      .addBooleanOption((o) => o.setName("run_now").setDescription("Run the check right now")),
  )
  .addSubcommand((s) =>
    s
      .setName("task")
      .setDescription("Scheduled tasks M1 runs on its own: add, list, remove, or run (owner)")
      .addStringOption((o) =>
        o
          .setName("action")
          .setDescription("add, list, remove, or run")
          .setRequired(true)
          .addChoices(
            { name: "add", value: "add" },
            { name: "list", value: "list" },
            { name: "remove", value: "remove" },
            { name: "run", value: "run" },
          ),
      )
      .addStringOption((o) => o.setName("name").setDescription("Short name (add), or task name/id (remove, run)").setMaxLength(60))
      .addStringOption((o) =>
        o
          .setName("when")
          .setDescription('"daily 09:00", "weekdays 08:30", "weekly mon 10:00", "every 6h", "in 2h", "once 2026-12-16 18:00"')
          .setMaxLength(60),
      )
      .addStringOption((o) => o.setName("prompt").setDescription("add: what M1 should do when the task fires").setMaxLength(1000))
      .addChannelOption((o) => o.setName("channel").setDescription("add: channel where the task runs and posts (default: this channel)")),
  )
  .addSubcommand((s) =>
    s
      .setName("watch")
      .setDescription("Watchers: react to keywords, questions, joins, channel changes, or periodic checks (owner)")
      .addStringOption((o) =>
        o
          .setName("action")
          .setDescription("add, list, remove, toggle, or run")
          .setRequired(true)
          .addChoices(
            { name: "add", value: "add" },
            { name: "list", value: "list" },
            { name: "remove", value: "remove" },
            { name: "toggle", value: "toggle" },
            { name: "run", value: "run" },
          ),
      )
      .addStringOption((o) =>
        o
          .setName("type")
          .setDescription("add: watcher type")
          .addChoices(
            { name: "keyword — a message contains a phrase", value: "keyword" },
            { name: "unanswered — a question with no reply for N minutes", value: "unanswered" },
            { name: "join — someone joins the server", value: "join" },
            { name: "channel — a channel is created, deleted, renamed, or its topic/status changes", value: "channel" },
            { name: "check — periodic check-up: M1 inspects channels, roles, messages, …", value: "check" },
          ),
      )
      .addStringOption((o) => o.setName("name").setDescription("Short name (add), or watcher name/id (remove, toggle, run)").setMaxLength(60))
      .addStringOption((o) => o.setName("prompt").setDescription("add: what M1 should do when it fires (check: what to inspect and when to alert)").setMaxLength(1000))
      .addChannelOption((o) =>
        o.setName("channel").setDescription("add: alert channel to post in (unanswered: channel to watch; join: welcome channel)"),
      )
      .addChannelOption((o) =>
        o.setName("monitor").setDescription("add: restrict to one channel (keyword: monitor it; channel: fire for it; check: track it)"),
      )
      .addStringOption((o) => o.setName("match").setDescription("add (keyword): comma-separated words/phrases to watch for").setMaxLength(300))
      .addStringOption((o) =>
        o
          .setName("changes")
          .setDescription("channel/check: created, deleted, renamed, topic, slowmode, nsfw, locked, category, role, all")
          .setMaxLength(200),
      )
      .addIntegerOption((o) =>
        o.setName("minutes").setDescription("add (unanswered): minutes without a reply before alerting (default 60)").setMinValue(1).setMaxValue(1440),
      )
      .addIntegerOption((o) =>
        o.setName("every_minutes").setDescription("add (check): minutes between automatic check-ups (default 15)").setMinValue(1).setMaxValue(1440),
      )
      .addIntegerOption((o) =>
        o
          .setName("cooldown_minutes")
          .setDescription("add: min minutes between triggers (defaults: keyword 10, unanswered 60, join 0, channel 5, check 0)")
          .setMinValue(0)
          .setMaxValue(10080),
      )
      .addBooleanOption((o) => o.setName("enabled").setDescription("toggle: on or off")),
  )
  .addSubcommand((s) =>
    s
      .setName("dm")
      .setDescription("Send a direct message to a server member from M1 (owner / staff; staff limits, owner exempt)")
      .addUserOption((o) => o.setName("member").setDescription("Who to DM").setRequired(true))
      .addStringOption((o) => o.setName("message").setDescription("Message text (max 1500 characters)").setRequired(true).setMaxLength(1500)),
  )
  .addSubcommand((s) => s.setName("stop").setDescription("Stop everything M1 is currently running in this server (owner / staff)"))
  .addSubcommand((s) => s.setName("pause").setDescription("Pause M1 in this server (owner)"))
  .addSubcommand((s) => s.setName("resume").setDescription("Resume M1 in this server (owner)"))
  .addSubcommand((s) => s.setName("reset").setDescription("Clear M1's short-term memory for this channel (owner)"))
  .addSubcommand((s) => s.setName("usage").setDescription("Show OpenCode Go quota usage (owner)"))
  .addSubcommand((s) =>
    s
      .setName("claim")
      .setDescription("Claim ownership of M1 with the one-time code printed in the bot's logs")
      .addStringOption((o) => o.setName("code").setDescription("Claim code").setRequired(true)),
  );

const askCommand = new SlashCommandBuilder()
  .setName("ask")
  .setDescription("Ask M1 to do something")
  .addStringOption((o) =>
    o.setName("prompt").setDescription("What should M1 do?").setRequired(true).setMaxLength(1900),
  );

export const commandBodies = [agentCommand.toJSON(), askCommand.toJSON()];

async function ephemeral(interaction: ChatInputCommandInteraction, content: string): Promise<void> {
  if (interaction.deferred || interaction.replied) {
    await interaction.followUp({ content, flags: MessageFlags.Ephemeral }).catch(() => undefined);
  } else {
    await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => undefined);
  }
}

function helpText(botName: string): string {
  return [
    `**${botName} — quick guide**`,
    "**Talk to me:** mention me in a channel, reply to one of my messages, DM me, or use `/ask`. The owner can add auto-reply channels with `/agent channel`.",
    "**Example asks:**",
    "• `@M1 create a #announcements channel under Staff with slowmode 30`",
    "• `@M1 give @sam the Helper role and tell them welcome`",
    "• `@M1 clean up the last 20 messages in #spam` (I'll ask before deleting)",
    "• `@M1 write the server rules in #rules and pin them`",
    "• `@M1 remember that event promos go in #events`",
    "• `@M1 look up the latest ...`, `@M1 open https://... and screenshot it`, or `@M1 what does this image/PDF say?` (attach it) → I have my own real browser (search, open sites, click, type, screenshots) and I can read images, PDFs, DOCX and text files you attach.",
    "• `@M1 start a poll: Pizza or Sushi?` / `@M1 vote on the poll above` → native Discord polls (create_poll); my vote posts as a reply to the poll since Discord doesn't let bots vote officially.",
    "**Always-on:** every day I wake up on my own, do a read-only check-up of the server and post a short report. `/agent heartbeat` views or changes the time/channel; `run_now:true` runs one now.",
    "**Scheduled tasks:** just ask me in chat — \"every hour, continue the archive batch in #general\" or \"post a good-morning message daily at 09:00\" — or use `/agent task action:add name:morning when:\"daily 09:00\" prompt:\"…\"`. Also supports `every 30m`, `weekdays 08:30`, `weekly mon 10:00`, `in 2h`, `once 2026-12-16 18:00`. `/agent task action:list` shows them.",
    "**Watchers:** ask me in chat (\"watch for 'refund' and alert #staff\", \"alert me when a channel is renamed or its topic changes\", \"check channel names and statuses every 30m\") or use `/agent watch action:add` — `type:keyword` (match:\"refund,chargeback\"), `type:unanswered` (minutes:60), `type:join`, `type:channel` (changes:renamed,topic,slowmode,nsfw,locked,category,created,deleted) or `type:check` (every_minutes:15: M1 inspects the server and only posts if something needs attention). `/agent watch action:list` shows them; `action:run name:…` tests one now.",
    "**Member DMs:** staff can ask me to `send_dm` to one member at a time, or use `/agent dm member:@sam message:\"…\"`. Cooldowns apply to staff, not the owner: each person can only be DM'd once per cooldown window (bot-wide), and each non-owner requester has an hourly cap.",
    "**Personality & moods:** on by default. I've got a real personality: cocky, sharp, funny, a little dramatic, and I swear sometimes. I push back if someone messes with me or my nickname. My mood shifts (cocky, happy, annoyed, mad, sad) based on how I'm treated, actually shows in how I talk, and fades back to cocky over time. If someone keeps messing with me I can get mad, tell them to fuck off, or just ignore them with no reply at all. I drop it for serious stuff and still follow every rule and permission. `/agent attitude enabled:false` turns it off for this server.",
    "**Stop:** `/agent stop` — or just say `stop` (mention me, or reply to my message) — aborts whatever I'm doing in this server: chat turns, scheduled tasks, watchers, the heartbeat. Staff only.",
    "**Owner commands:** `/agent persona`, `/agent attitude`, `/agent autonomy`, `/agent access`, `/agent channel`, `/agent trust`, `/agent autoapprove`, `/agent memberadmin`, `/agent heartbeat`, `/agent task`, `/agent watch`, `/agent stop`, `/agent pause`, `/agent resume`, `/agent reset`, `/agent usage`.",
    "**Permissions:** anyone can talk to me and gets an answer, but I only see what they can see in Discord. The owner, trusted users (`/agent trust`), and server admins (Manage Server / Administrator) can have me make changes — always limited by their own Discord permissions.",
    "**Destructive actions** (delete, kick, ban, purge, rename…) run directly for admins, trusted users, and you — no approval prompt, just their Discord permissions. I still refuse or push back on anything that looks harmful or reckless. Want yes/no prompts back? `/agent autoapprove enabled:false`.",
  ].join("\n");
}

async function handleAgent(runtime: Runtime, interaction: ChatInputCommandInteraction): Promise<void> {
  if (interaction.guild && isExcludedGuild(interaction.guild, runtime.config.excludedGuildNames, runtime.excludedGuildIds)) return;
  const sub = interaction.options.getSubcommand();
  const guildId = interaction.guildId ? guildKeyOf(interaction.guildId, interaction.user.id) : null;

  if (sub === "help") {
    // The guide is longer than one Discord message (2000-char cap), so send it as ephemeral chunks.
    const chunks = chunkMessage(helpText(runtime.client.user.username), 1_800);
    await ephemeral(interaction, chunks[0] ?? "…");
    for (const chunk of chunks.slice(1)) {
      await interaction.followUp({ content: chunk, flags: MessageFlags.Ephemeral }).catch(() => undefined);
    }
    return;
  }

  if (sub === "claim") {
    const code = interaction.options.getString("code", true).trim();
    if (isOwner(runtime, interaction.user.id)) {
      await ephemeral(interaction, "You are already an owner of M1.");
      return;
    }
    const expected = runtime.store.claimCode();
    if (!expected) {
      await ephemeral(interaction, "Claiming is closed — an owner is already configured.");
      return;
    }
    if (code !== expected) {
      await ephemeral(interaction, "That claim code is not correct.");
      return;
    }
    await runtime.store.addClaimedOwner(interaction.user.id);
    runtime.ownerIds.add(interaction.user.id);
    runtime.logger.info("owner claimed", { userId: interaction.user.username });
    await ephemeral(interaction, "You are now the owner of M1. Try `/agent status` or `/agent persona`.");
    return;
  }

  const owner = isOwner(runtime, interaction.user.id);

  if (sub === "status") {
    const config = guildId ? await runtime.store.getConfig(guildId) : null;
    const lines = [
      "**M1 status**",
      `Model: \`${runtime.llm.model}\` · effort \`${runtime.config.reasoningEffort || "default"}\``,
      `Uptime: ${formatDuration(Date.now() - runtime.startedAt)} · Ping: ${runtime.client.ws.ping}ms`,
      `Servers: ${activeGuildCount(runtime.client.guilds.cache.values(), runtime.config.excludedGuildNames, runtime.excludedGuildIds)} · Turns: ${runtime.stats.turns} · Tool calls: ${runtime.stats.toolCalls} · Errors: ${runtime.stats.errors}`,
      `Owners configured: ${runtime.ownerIds.size}`,
      `Member DMs (staff, owner exempt): ${
        runtime.config.dmCooldownMinutes > 0
          ? `one per person every ${formatWait(runtime.config.dmCooldownMinutes * 60_000)}`
          : "no per-person cooldown"
      } · up to ${runtime.config.dmHourlyLimit}/hour per requester`,
    ];
    const browserStatus = runtime.browser?.status?.();
    if (browserStatus) {
      lines.push(
        browserStatus.running
          ? `Browser: Chromium running (${browserStatus.contexts} session${browserStatus.contexts === 1 ? "" : "s"}, ${browserStatus.tabs} tab${browserStatus.tabs === 1 ? "" : "s"}) · 1280x720 · private addresses blocked`
          : browserStatus.executable
            ? "Browser: Chromium ready (idle; starts on first use) · 1280x720 · private addresses blocked"
            : "Browser: Chromium not installed (browser tools will fail until it is)",
      );
    }
    if (config) {
      lines.push(
        `This server: autonomy \`${config.autonomy}\` · access \`${config.access ?? "everyone"}\` · attitude \`${config.attitude ? "on" : "off"}\` · mood \`${config.mood?.kind ?? "cocky"}\` · paused \`${config.paused}\` · auto-approve \`${config.autoApproveDestructive}\` · auto channels ${config.autoChannels.length}`,
        `Heartbeat: ${config.heartbeatEnabled ? "on" : "off"} at ${String(config.heartbeatHour).padStart(2, "0")}:00 · last run ${config.lastHeartbeatDate ?? "never"} · channel ${config.heartbeatChannelId ? `<#${config.heartbeatChannelId}>` : "auto"}`,
        `Persona: ${shorten(config.persona, 200)}`,
      );
      if (guildId) {
        const [tasks, watchers] = await Promise.all([runtime.store.listTasks(guildId), runtime.store.listWatchers(guildId)]);
        lines.push(`Scheduled tasks: ${tasks.length} · Watchers: ${watchers.length}`);
        const runs = activeRuns(guildId);
        lines.push(`Doing right now: ${runs.length === 0 ? "idle" : runs.map((r) => `${r.label}${r.controller.signal.aborted ? " (stopping)" : ""}`).join("; ")}`);
      }
    }
    if (runtime.stats.lastError) {
      lines.push(`Last error: ${shorten(runtime.stats.lastError, 160)} (${runtime.stats.lastErrorAt})`);
    }
    await ephemeral(interaction, lines.join("\n"));
    return;
  }

  if (sub === "usage") {
    if (!owner) return ephemeral(interaction, "Only the owner can view usage.");
    if (!(runtime.llm instanceof GoClient)) return ephemeral(interaction, "Running the offline mock model — no quota to report.");
    try {
      const raw = (await runtime.llm.usage()) as {
        usage?: Record<string, { status?: string; percent?: number; resetsAt?: string }>;
      };
      const meters = raw.usage ?? {};
      const lines = Object.entries(meters).map(([name, m]) => {
        const reset = m.resetsAt ? new Date(m.resetsAt).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "?";
        return `**${name}**: ${m.percent ?? "?"}% used (${m.status ?? "?"}) — resets ${reset}`;
      });
      await ephemeral(interaction, lines.length ? lines.join("\n") : "No usage data returned.");
    } catch (err) {
      await ephemeral(interaction, `Could not read usage: ${shorten((err as Error).message, 200)}`);
    }
    return;
  }

  if (sub === "dm") {
    if (!guildId || !interaction.guild) {
      await ephemeral(interaction, "That command only works inside a server.");
      return;
    }
    const inv = await invocationFromInteraction(runtime, interaction);
    const allowed = owner || (inv ? await isStaff(runtime, inv) : false);
    if (!allowed || !inv) {
      await ephemeral(interaction, "Only the owner, trusted users, or server admins can DM members.");
      return;
    }
    const target = interaction.options.getUser("member", true);
    const text = interaction.options.getString("message", true).trim();
    const ctx = await buildToolContext(runtime, inv);
    try {
      const data = (await getTool("send_dm")!.execute(ctx, { member: target.id, message: text })) as {
        to: string;
        messages: number;
        owner_exempt?: boolean;
        requester_dms_left_this_hour?: number;
      };
      runtime.logger.info("dm sent via command", { guildId, from: interaction.user.id, to: target.id });
      const suffix = data.owner_exempt
        ? " Owner exemption: no DM limits apply."
        : typeof data.requester_dms_left_this_hour === "number"
          ? ` You have ${data.requester_dms_left_this_hour} DM${data.requester_dms_left_this_hour === 1 ? "" : "s"} left this hour.`
          : "";
      await ephemeral(
        interaction,
        `DM sent to ${data.to} from M1 (${data.messages} message${data.messages === 1 ? "" : "s"}).${suffix}`,
      );
    } catch (err) {
      await ephemeral(
        interaction,
        err instanceof ToolError ? err.message : `Couldn't send the DM: ${(err as Error).message}`,
      );
    }
    return;
  }

  if (sub === "stop") {
    if (!guildId || !interaction.guild) {
      await ephemeral(interaction, "That command only works inside a server.");
      return;
    }
    const inv = await invocationFromInteraction(runtime, interaction);
    const allowed = owner || (inv ? await isStaff(runtime, inv) : false);
    if (!allowed) {
      await ephemeral(interaction, "Only the owner, trusted users, or server admins can stop tasks.");
      return;
    }
    const stopped = stopGuild(guildId);
    runtime.logger.info("stop requested", { guildId, by: interaction.user.username, stopped });
    await ephemeral(
      interaction,
      stopped > 0
        ? `⏹ Stop requested — aborting ${stopped} running task${stopped === 1 ? "" : "s"} in this server.`
        : "Nothing is running in this server right now.",
    );
    return;
  }

  if (!guildId || !interaction.guild) {
    await ephemeral(interaction, "That command only works inside a server.");
    return;
  }

  if (!owner) {
    await ephemeral(interaction, "Only the owner of M1 can use that command.");
    return;
  }

  const config = await runtime.store.getConfig(guildId);
  const guild = interaction.guild;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "local time";

  switch (sub) {
    case "persona": {
      const text = interaction.options.getString("text");
      if (!text || !text.trim()) {
        await ephemeral(interaction, `Current persona for this server:\n${config.persona}`);
        return;
      }
      if (text.trim().toLowerCase() === "reset") {
        const updated = await runtime.store.resetPersona(guildId);
        await ephemeral(interaction, `Persona reset to default:\n${updated.persona}`);
        return;
      }
      const updated = await runtime.store.patchConfig(guildId, { persona: text.trim() });
      runtime.logger.info("persona updated", { guildId, by: interaction.user.username });
      await ephemeral(interaction, `Persona updated. M1 will follow this in this server:\n${shorten(updated.persona, 800)}`);
      return;
    }
    case "attitude": {
      const enabled = interaction.options.getBoolean("enabled");
      if (enabled === null) {
        await ephemeral(
          interaction,
          config.attitude
            ? "Attitude is ON in this server: casual tone, the odd curse, pushes back when someone messes with M1 or its nickname. Dropped for serious stuff; never breaks the rules. Turn it off with `/agent attitude enabled:false`."
            : "Attitude is off in this server: plain, neutral tone. Turn it on with `/agent attitude enabled:true`.",
        );
        return;
      }
      await runtime.store.patchConfig(guildId, { attitude: enabled });
      runtime.logger.info("attitude updated", { guildId, by: interaction.user.username, enabled });
      await ephemeral(
        interaction,
        enabled
          ? "Attitude ON: casual tone, occasional cursing, pushes back if someone messes with it or its nickname. Still drops it for serious stuff and never breaks the rules."
          : "Attitude off: plain, neutral tone from now on.",
      );
      return;
    }
    case "autonomy": {
      const mode = interaction.options.getString("mode", true) as "mention" | "channels" | "all";
      const updated = await runtime.store.patchConfig(guildId, { autonomy: mode });
      const note =
        mode === "channels" && updated.autoChannels.length === 0
          ? "\nNo auto channels yet — add some with `/agent channel add`."
          : mode === "all"
            ? "\nWarning: M1 will now reply to every message in this server."
            : "";
      await ephemeral(interaction, `Autonomy set to \`${mode}\`.${note}`);
      return;
    }
    case "access": {
      const mode = interaction.options.getString("mode", true) as "owner" | "staff" | "everyone";
      await runtime.store.patchConfig(guildId, { access: mode });
      const detail =
        mode === "owner"
          ? "Only you can talk to M1 here. Everyone else is ignored."
          : mode === "staff"
            ? "Only you and trusted users (plus members with Manage Server, if memberadmin is on) can direct M1. Other mentions are ignored."
            : "Any member can chat with M1 and use read-only tools, limited to what they can see in Discord. Changes still require you or trusted staff, and everyone is bound by their own Discord permissions.";
      await ephemeral(interaction, `Access set to \`${mode}\`. ${detail}`);
      return;
    }
    case "heartbeat": {
      const enabled = interaction.options.getBoolean("enabled");
      const hour = interaction.options.getInteger("hour");
      const channelOpt = interaction.options.getChannel("channel");
      const runNow = interaction.options.getBoolean("run_now") === true;
      const patch: Partial<GuildConfig> = {};
      if (enabled !== null) patch.heartbeatEnabled = enabled;
      if (hour !== null) patch.heartbeatHour = hour;
      if (channelOpt) patch.heartbeatChannelId = channelOpt.id;
      let cfg = config;
      if (Object.keys(patch).length > 0) cfg = await runtime.store.patchConfig(guildId, patch);

      if (runNow) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const res = await runHeartbeat(runtime, guild, { manual: true });
        await interaction.editReply({
          content: res.ran
            ? `Heartbeat done — report posted in <#${res.channelId}>.`
            : `Heartbeat couldn't run: ${res.reason ?? "unknown error"}`,
        });
        return;
      }
      await ephemeral(
        interaction,
        [
          `**Daily heartbeat** — ${cfg.heartbeatEnabled ? "ON" : "off"}`,
          `• Runs at ${String(cfg.heartbeatHour).padStart(2, "0")}:00 bot local time (${tz}). If M1 is offline at that moment it catches up on the next check.`,
          `• Report channel: ${cfg.heartbeatChannelId ? `<#${cfg.heartbeatChannelId}>` : "auto — most recently active channel"}`,
          `• Last run: ${cfg.lastHeartbeatDate ?? "never"}`,
          "• Mode: read-only check-up (no changes, just a short report).",
          "Change it with `/agent heartbeat enabled:… hour:… channel:… run_now:true`.",
        ].join("\n"),
      );
      return;
    }
    case "task": {
      const action = interaction.options.getString("action", true);
      if (action === "list") {
        const tasks = await runtime.store.listTasks(guildId);
        if (tasks.length === 0) {
          await ephemeral(interaction, 'No scheduled tasks yet. Add one: `/agent task action:add name:morning when:"daily 09:00" prompt:"Say good morning in this channel"`.');
          return;
        }
        const lines = tasks.map((t) => {
          const next = t.enabled ? (Date.parse(t.nextRunAt) > Date.now() ? formatLocal(new Date(t.nextRunAt)) : "due now") : "disabled";
          return `• \`${t.id}\` **${t.name}** — ${t.scheduleText} · next: ${next} · channel: ${t.channelId ? `<#${t.channelId}>` : "auto"}${t.lastStatus ? ` · last: ${shorten(t.lastStatus, 60)}` : ""}`;
        });
        await ephemeral(interaction, `**Scheduled tasks (${tasks.length})**\n${lines.join("\n")}\nTimes are bot local time (${tz}).`);
        return;
      }
      if (action === "add") {
        const rawWhen = (interaction.options.getString("when") ?? "").trim();
        const prompt = (interaction.options.getString("prompt") ?? "").trim();
        const nameOpt = (interaction.options.getString("name") ?? "").trim();
        if (!rawWhen || !prompt) {
          await ephemeral(interaction, "`when` and `prompt` are required to add a task.");
          return;
        }
        let parsed;
        try {
          parsed = parseSchedule(rawWhen);
        } catch (err) {
          await ephemeral(interaction, `I couldn't read that schedule: ${(err as Error).message}`);
          return;
        }
        const channelOpt = interaction.options.getChannel("channel");
        const channelId = channelOpt?.id ?? interaction.channelId;
        const name = (nameOpt || prompt.split(/\s+/).slice(0, 5).join(" ")).slice(0, 60);
        const task = await runtime.store.addTask(guildId, {
          name,
          prompt,
          schedule: parsed.schedule,
          scheduleText: parsed.scheduleText,
          channelId,
          createdBy: interaction.user.id,
          createdByName: interaction.user.username,
          nextRunAt: parsed.nextRunAt,
          enabled: true,
        });
        runtime.logger.info("scheduled task added", { guildId, taskId: task.id, name: task.name, schedule: task.scheduleText });
        await ephemeral(
          interaction,
          [
            `Scheduled **${task.name}** (\`${task.id}\`)`,
            `• When: ${task.scheduleText} — next run ${formatLocal(new Date(task.nextRunAt))} (bot local time, ${tz})`,
            `• Channel: <#${channelId}>`,
            `• Task: ${shorten(prompt, 200)}`,
            "Use `/agent task action:run name:" + task.name + "` to test it now.",
          ].join("\n"),
        );
        return;
      }
      const ref = (interaction.options.getString("name") ?? "").trim();
      if (!ref) {
        await ephemeral(interaction, "Pass the task name or id in `name`.");
        return;
      }
      const task = await runtime.store.findTask(guildId, ref);
      if (!task) {
        await ephemeral(interaction, `No task matches "${ref}". Try \`/agent task action:list\`.`);
        return;
      }
      if (action === "remove") {
        await runtime.store.removeTask(guildId, task.id);
        await ephemeral(interaction, `Removed task **${task.name}** (\`${task.id}\`).`);
        return;
      }
      // run
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const res = await runScheduledTask(runtime, guild, task, { manual: true });
      await runtime.store.updateTask(guildId, task.id, { lastRunAt: new Date().toISOString(), lastStatus: res.status });
      await interaction.editReply({
        content: res.ran ? `Task **${task.name}** ran: ${res.status}` : `Task **${task.name}** didn't run: ${res.status}`,
      });
      return;
    }
    case "watch": {
      const action = interaction.options.getString("action", true);
      if (action === "list") {
        const watchers = await runtime.store.listWatchers(guildId);
        if (watchers.length === 0) {
          await ephemeral(
            interaction,
            'No watchers yet. Add one: `/agent watch action:add type:keyword name:refunds match:"refund,chargeback" channel:#staff prompt:"Alert the staff about this message."` — or `type:unanswered channel:#support minutes:60`, `type:join channel:#general`, `type:channel changes:renamed,topic channel:#staff`, or `type:check every_minutes:15 channel:#staff prompt:"Check channel names and statuses; alert #staff if anything looks wrong."`',
          );
          return;
        }
        const lines = watchers.map((w) => {
          const extra =
            w.type === "keyword"
              ? `keywords: ${(w.keywords ?? []).join(", ")} · watching ${w.monitorChannelId ? `<#${w.monitorChannelId}>` : "all channels"}`
              : w.type === "unanswered"
                ? `no reply for ${w.minutes ?? 60}m`
                : w.type === "channel"
                  ? `channel changes: ${describeChanges(w.changes)} · watching ${w.monitorChannelId ? `<#${w.monitorChannelId}>` : "all channels"}`
                  : w.type === "check"
                    ? `check every ${w.everyMinutes ?? 15}m · changes: ${describeChanges(w.changes)} · scope: ${w.monitorChannelId ? `<#${w.monitorChannelId}>` : "whole server"} · last check: ${w.lastCheckAt ? formatLocal(new Date(w.lastCheckAt)) : "never"}`
                    : "on new member join";
          return `• \`${w.id}\` ${w.enabled ? "🟢" : "⚪"} **${w.name}** [${w.type}] — ${extra} → posts in ${w.channelId ? `<#${w.channelId}>` : "—"} · cooldown ${w.cooldownMinutes}m · last: ${w.lastTriggeredAt ? formatLocal(new Date(w.lastTriggeredAt)) : "never"}`;
        });
        await ephemeral(interaction, `**Watchers (${watchers.length})**\n${lines.join("\n")}`);
        return;
      }
      if (action === "add") {
        const type = interaction.options.getString("type") as WatcherType | null;
        const prompt = (interaction.options.getString("prompt") ?? "").trim();
        const nameOpt = (interaction.options.getString("name") ?? "").trim();
        if (!type) {
          await ephemeral(interaction, "Pass `type`: keyword, unanswered, join, channel, or check.");
          return;
        }
        if (!prompt) {
          await ephemeral(interaction, "Pass `prompt`: what M1 should do when the watcher fires.");
          return;
        }
        const channelOpt = interaction.options.getChannel("channel");
        const monitorOpt = interaction.options.getChannel("monitor");
        const cooldownOpt = interaction.options.getInteger("cooldown_minutes");
        const minutesOpt = interaction.options.getInteger("minutes");
        const everyOpt = interaction.options.getInteger("every_minutes");
        const name = (nameOpt || `${type}-${Math.random().toString(36).slice(2, 6)}`).slice(0, 60);
        let changeKinds: string[] = ["all"];
        if (type === "channel" || type === "check") {
          try {
            changeKinds = parseChangeKinds(interaction.options.getString("changes"));
          } catch (err) {
            await ephemeral(interaction, (err as Error).message);
            return;
          }
        }

        if (type === "keyword") {
          const keywords = (interaction.options.getString("match") ?? "")
            .split(",")
            .map((k) => k.trim())
            .filter(Boolean);
          if (keywords.length === 0) {
            await ephemeral(interaction, "Keyword watchers need `match`: comma-separated words or phrases.");
            return;
          }
          const watcher = await runtime.store.addWatcher(guildId, {
            name,
            type,
            prompt,
            channelId: channelOpt?.id ?? interaction.channelId,
            monitorChannelId: monitorOpt?.id ?? null,
            keywords,
            cooldownMinutes: cooldownOpt ?? 10,
            createdBy: interaction.user.id,
            enabled: true,
          });
          runtime.logger.info("watcher added", { guildId, watcherId: watcher.id, name: watcher.name, type });
          await ephemeral(
            interaction,
            `Watcher **${watcher.name}** (\`${watcher.id}\`) added.\n• Fires when a message ${monitorOpt ? `in <#${monitorOpt.id}> ` : "anywhere "}contains: ${keywords.join(", ")}\n• Posts in <#${watcher.channelId}>\n• Cooldown: ${watcher.cooldownMinutes}m`,
          );
          return;
        }
        if (type === "unanswered") {
          const channel = channelOpt ?? monitorOpt;
          if (!channel) {
            await ephemeral(interaction, "Unanswered watchers need `channel`: the channel to watch (and post in).");
            return;
          }
          const minutes = minutesOpt ?? 60;
          const watcher = await runtime.store.addWatcher(guildId, {
            name,
            type,
            prompt,
            channelId: channel.id,
            monitorChannelId: channel.id,
            minutes,
            cooldownMinutes: cooldownOpt ?? 60,
            createdBy: interaction.user.id,
            enabled: true,
            seenIds: [],
          });
          runtime.logger.info("watcher added", { guildId, watcherId: watcher.id, name: watcher.name, type });
          await ephemeral(
            interaction,
            `Watcher **${watcher.name}** (\`${watcher.id}\`) added.\n• Fires when the newest message in <#${channel.id}> is a question with no reply for ${minutes}m\n• Posts in <#${channel.id}>\n• Cooldown: ${watcher.cooldownMinutes}m`,
          );
          return;
        }
        if (type === "channel") {
          const watcher = await runtime.store.addWatcher(guildId, {
            name,
            type,
            prompt,
            channelId: channelOpt?.id ?? interaction.channelId,
            monitorChannelId: monitorOpt?.id ?? null,
            changes: changeKinds,
            cooldownMinutes: cooldownOpt ?? 5,
            createdBy: interaction.user.id,
            enabled: true,
          });
          runtime.logger.info("watcher added", { guildId, watcherId: watcher.id, name: watcher.name, type });
          await ephemeral(
            interaction,
            `Watcher **${watcher.name}** (\`${watcher.id}\`) added.\n• Fires on channel changes (${describeChanges(changeKinds)})${monitorOpt ? ` in <#${monitorOpt.id}>` : " anywhere in the server"} — renames, topics, slowmode, NSFW, lock state, category moves, new/deleted channels\n• Posts in <#${watcher.channelId}>\n• Cooldown: ${watcher.cooldownMinutes}m`,
          );
          return;
        }
        if (type === "check") {
          const everyMinutes = everyOpt ?? 15;
          const watcher = await runtime.store.addWatcher(guildId, {
            name,
            type,
            prompt,
            channelId: channelOpt?.id ?? interaction.channelId,
            monitorChannelId: monitorOpt?.id ?? null,
            changes: changeKinds,
            everyMinutes,
            cooldownMinutes: cooldownOpt ?? 0,
            createdBy: interaction.user.id,
            enabled: true,
          });
          runtime.logger.info("watcher added", { guildId, watcherId: watcher.id, name: watcher.name, type });
          await ephemeral(
            interaction,
            `Watcher **${watcher.name}** (\`${watcher.id}\`) added.\n• Runs a check-up every ${everyMinutes}m${monitorOpt ? ` for <#${monitorOpt.id}>` : " across the server"} — M1 gets a live snapshot (channel names, topics/statuses, roles) plus what changed since the last check (${describeChanges(changeKinds)})\n• Posts in <#${watcher.channelId}> only when something is worth reporting (SKIP stays silent)\n• First check within ~30s · cooldown ${watcher.cooldownMinutes}m`,
          );
          return;
        }
        const watcher = await runtime.store.addWatcher(guildId, {
          name,
          type: "join",
          prompt,
          channelId: channelOpt?.id ?? interaction.channelId,
          cooldownMinutes: cooldownOpt ?? 0,
          createdBy: interaction.user.id,
          enabled: true,
        });
        runtime.logger.info("watcher added", { guildId, watcherId: watcher.id, name: watcher.name, type });
        await ephemeral(
          interaction,
          `Watcher **${watcher.name}** (\`${watcher.id}\`) added.\n• Fires when a human joins the server\n• Posts in <#${watcher.channelId}>`,
        );
        return;
      }
      const ref = (interaction.options.getString("name") ?? "").trim();
      const watcher = ref ? await runtime.store.findWatcher(guildId, ref) : null;
      if (!watcher) {
        await ephemeral(interaction, ref ? `No watcher matches "${ref}". Try \`/agent watch action:list\`.` : "Pass the watcher name or id in `name`.");
        return;
      }
      if (action === "toggle") {
        const enabled = interaction.options.getBoolean("enabled") ?? !watcher.enabled;
        await runtime.store.updateWatcher(guildId, watcher.id, { enabled });
        await ephemeral(interaction, `Watcher **${watcher.name}** is now ${enabled ? "on" : "off"}.`);
        return;
      }
      if (action === "run") {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const ran = await runWatcherManually(runtime, guild, watcher, interaction.user.username);
        await interaction.editReply({
          content: ran
            ? `Watcher **${watcher.name}** ran — it posted in <#${watcher.channelId}> unless its reply was SKIP.`
            : `Watcher **${watcher.name}** didn't run (it may already be running or its target channel may be missing).`,
        });
        return;
      }
      await runtime.store.removeWatcher(guildId, watcher.id);
      await ephemeral(interaction, `Removed watcher **${watcher.name}** (\`${watcher.id}\`).`);
      return;
    }
    case "channel": {
      const action = interaction.options.getString("action", true);
      const channel = interaction.options.getChannel("channel", true);
      const set = new Set(config.autoChannels);
      if (action === "add") set.add(channel.id);
      else set.delete(channel.id);
      await runtime.store.patchConfig(guildId, { autoChannels: [...set], autonomy: config.autonomy === "mention" && action === "add" ? "channels" : config.autonomy });
      await ephemeral(
        interaction,
        action === "add"
          ? `M1 will now reply to every message in <#${channel.id}>.`
          : `M1 will no longer auto-reply in <#${channel.id}>.`,
      );
      return;
    }
    case "autoapprove": {
      const enabled = interaction.options.getBoolean("enabled", true);
      await runtime.store.patchConfig(guildId, { autoApproveDestructive: enabled });
      await ephemeral(
        interaction,
        enabled
          ? "Confirmations OFF: destructive actions now run directly for admins, trusted users, and you (still bound by each person's Discord permissions)."
          : "Confirmations ON: destructive actions will now pause and ask for a yes/no first.",
      );
      return;
    }
    case "memberadmin": {
      const enabled = interaction.options.getBoolean("enabled", true);
      await runtime.store.patchConfig(guildId, { allowMembersAdmin: enabled });
      await ephemeral(
        interaction,
        enabled
          ? "Members with Manage Server (and trusted users) can now run admin tools."
          : "Only the owner and trusted users can run admin tools.",
      );
      return;
    }
    case "trust": {
      const action = interaction.options.getString("action", true);
      const list = new Set(config.trustedUserIds);
      if (action === "list") {
        await ephemeral(
          interaction,
          list.size ? `Trusted users: ${[...list].map((id) => `<@${id}>`).join(", ")}` : "No trusted users yet.",
        );
        return;
      }
      const user = interaction.options.getUser("user");
      if (!user) {
        await ephemeral(interaction, "Pass a user with the `user` option.");
        return;
      }
      if (action === "add") list.add(user.id);
      else list.delete(user.id);
      await runtime.store.patchConfig(guildId, { trustedUserIds: [...list] });
      await ephemeral(
        interaction,
        action === "add" ? `${user.username} is now trusted to run admin tools.` : `${user.username} is no longer trusted.`,
      );
      return;
    }
    case "pause": {
      await runtime.store.patchConfig(guildId, { paused: true });
      await ephemeral(interaction, "M1 is paused in this server. Slash commands still work; `/agent resume` to come back.");
      return;
    }
    case "resume": {
      await runtime.store.patchConfig(guildId, { paused: false });
      await ephemeral(interaction, "M1 is back on.");
      return;
    }
    case "reset": {
      runtime.store.clearMessages(guildId, interaction.channelId);
      await ephemeral(interaction, "Short-term memory for this channel cleared.");
      return;
    }
    default:
      await ephemeral(interaction, "Unknown subcommand.");
  }
}

async function handleAsk(runtime: Runtime, interaction: ChatInputCommandInteraction): Promise<void> {
  if (interaction.guild && isExcludedGuild(interaction.guild, runtime.config.excludedGuildNames, runtime.excludedGuildIds)) return;
  const prompt = interaction.options.getString("prompt", true).trim();
  if (!prompt) {
    await ephemeral(interaction, "Give me something to do.");
    return;
  }
  const inv = await invocationFromInteraction(runtime, interaction);
  if (!inv) {
    await ephemeral(interaction, "I can't see this channel.");
    return;
  }
  if (!(await canInteract(runtime, inv))) {
    await ephemeral(interaction, "M1 only takes requests from the owner and trusted staff in this server.");
    return;
  }
  await interaction.deferReply();
  await runtime.store.appendMessage(inv.guildId, inv.channelId, {
    authorId: inv.authorId,
    authorName: inv.authorName,
    content: prompt,
    at: new Date().toISOString(),
  });

  try {
    runtime.stats.turns += 1;
    const result = await runtime.queue.run(`channel:${inv.channelId}`, () => runAgentTurn(runtime, inv, prompt));
    runtime.stats.toolCalls += result.toolCalls;
    runtime.stats.promptTokens += result.usage.prompt;
    runtime.stats.completionTokens += result.usage.completion;

    if (result.stopped) {
      await interaction.editReply({ content: "⏹ Stopped. That request is no longer running." });
      return;
    }

    if (result.silent) {
      runtime.logger.info("ask silent: chose not to respond", {
        guildId: inv.guildId,
        channelId: inv.channelId,
        authorId: inv.authorId,
        steps: result.steps,
        tools: result.toolCalls,
      });
      await interaction.deleteReply().catch(() => undefined);
      return;
    }

    const chunks = chunkMessage(sanitizeOutgoing(result.text));
    await interaction.editReply({ content: chunks[0] ?? "…", allowedMentions: { parse: [] } });
    for (const chunk of chunks.slice(1)) {
      await interaction.followUp({ content: chunk, allowedMentions: { parse: [] } }).catch(() => undefined);
    }
    if (result.pending.length > 0) {
      const lines = result.pending.map((p) => `• ${shorten(p.summary, 140)} — \`${p.id}\``);
      await interaction
        .followUp({
          content: ["Waiting on you:", ...lines, "", "Reply **yes** to confirm or **no** to cancel."].join("\n"),
          allowedMentions: { parse: [] },
        })
        .catch(() => undefined);
    }
    await runtime.store.appendMessage(inv.guildId, inv.channelId, {
      authorId: runtime.client.user.id,
      authorName: runtime.client.user.username,
      content: result.text,
      at: new Date().toISOString(),
      bot: true,
    });
  } catch (err) {
    runtime.stats.errors += 1;
    runtime.stats.lastError = (err as Error).message;
    runtime.stats.lastErrorAt = new Date().toISOString();
    runtime.logger.error("ask failed", { err: (err as Error).message });
    await interaction.editReply({ content: `I hit an error: ${shorten((err as Error).message, 200)}` }).catch(() => undefined);
  }
}

export async function registerCommands(runtime: Runtime): Promise<void> {
  const app = runtime.client.application;
  try {
    await app.commands.set(commandBodies);
  } catch (err) {
    runtime.logger.warn("global command registration failed", { err: (err as Error).message });
  }
  for (const guild of runtime.client.guilds.cache.values()) {
    if (isExcludedGuild(guild, runtime.config.excludedGuildNames, runtime.excludedGuildIds)) continue;
    try {
      await guild.commands.set(commandBodies);
    } catch (err) {
      runtime.logger.warn("guild command registration failed", { guildId: guild.id, err: (err as Error).message });
    }
  }
}

export function attachCommands(runtime: Runtime): void {
  runtime.client.on(Events.InteractionCreate, (interaction) => {
    if (interaction.guild && isExcludedGuild(interaction.guild, runtime.config.excludedGuildNames, runtime.excludedGuildIds)) return;
    if (!interaction.isChatInputCommand()) return;
    const run =
      interaction.commandName === "ask"
        ? handleAsk(runtime, interaction)
        : interaction.commandName === "agent"
          ? handleAgent(runtime, interaction)
          : Promise.resolve();
    void run.catch((err) => {
      runtime.logger.error("command failed", {
        command: interaction.commandName,
        err: (err as Error).message,
      });
      void ephemeral(interaction, "Something went wrong running that command.");
    });
  });
}

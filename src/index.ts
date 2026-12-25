import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { Client, Events, GatewayIntentBits, Partials } from "discord.js";
import { GoClient, MockLlm } from "./agent/llm.js";
import type { Llm } from "./agent/types.js";
import { BrowserManager } from "./browser/manager.js";
import { loadConfig, type AppConfig } from "./config.js";
import { DmThrottle } from "./dm.js";
import { isExcludedGuild, leaveExcludedGuilds, watchExcludedGuilds } from "./guild-filter.js";
import { attachCommands, registerCommands } from "./discord/commands.js";
import { attachRouter } from "./discord/router.js";
import { startHealthServer, type HealthHandle } from "./health.js";
import { createLogger } from "./logger.js";
import { startPresence } from "./presence.js";
import { KeyedQueue } from "./queue.js";
import { startScheduler } from "./scheduler.js";
import type { Runtime } from "./runtime.js";
import { Store } from "./store.js";
import { attachWatcherEvents } from "./watchers.js";

const VERSION = "1.0.0";

async function main(): Promise<void> {
  let config: AppConfig;
  try {
    config = loadConfig();
  } catch (err) {
    console.error(`Configuration error: ${(err as Error).message}`);
    process.exit(1);
  }

  const logger = createLogger(config.logLevel);
  logger.info("starting M1", {
    version: VERSION,
    model: config.mockLlm ? "mock/offline" : config.model,
    effort: config.reasoningEffort || "default",
    dataDir: config.dataDir,
  });
  const store = new Store(config.dataDir, logger);
  await store.init();
  for (const guildId of config.excludedGuildIds) {
    await store.excludeGuild(guildId).catch(() => undefined);
  }
  const excludedGuildIds = new Set<string>(store.excludedGuildIds());
  const exclusionPolicy = {
    names: config.excludedGuildNames,
    ids: excludedGuildIds,
    persistId: (guildId: string) => store.excludeGuild(guildId),
    logger,
  };
  const dmThrottle = new DmThrottle(
    resolve(config.dataDir, "dm-log.json"),
    { cooldownMs: config.dmCooldownMinutes * 60_000, hourlyLimit: config.dmHourlyLimit },
    logger,
  );
  dmThrottle.init();
  const browser = new BrowserManager({
    logger,
    dataDir: config.dataDir,
    executablePath: config.browserExecutable,
  });

  const llm: Llm = config.mockLlm
    ? new MockLlm()
    : new GoClient({
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
        model: config.model,
        reasoningEffort: config.reasoningEffort,
        logger,
      });

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.GuildVoiceStates,
    ],
    partials: [Partials.Channel, Partials.Message, Partials.GuildMember, Partials.User],
  });

  client.on(Events.Error, (err) => logger.error("discord client error", { err: err.message }));
  client.on(Events.Warn, (msg) => logger.warn("discord warning", { msg }));
  client.on(Events.ShardDisconnect, (event) => logger.warn("shard disconnected", { code: (event as { code?: number }).code }));
  client.on(Events.ShardReconnecting, () => logger.info("shard reconnecting"));
  client.on(Events.ShardResume, () => logger.info("shard resumed"));
  watchExcludedGuilds(client, exclusionPolicy);

  let resolveReady: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });

  client.once(Events.ClientReady, (c) => {
    void (async () => {
      await leaveExcludedGuilds(c, exclusionPolicy);
      const ownerIds = new Set([...config.ownerIds, ...store.claimedOwnerIds()]);
      if (ownerIds.size > 0 && store.claimCode()) {
        // Owners are configured; make sure no stale one-time claim code remains valid.
        await store.setClaimCode(undefined);
      }
      if (ownerIds.size === 0) {
        let code = store.claimCode();
        if (!code) {
          code = randomBytes(4).toString("hex").toUpperCase();
          await store.setClaimCode(code);
        }
        logger.warn("No owner configured. In Discord run: /agent claim code:<code>", { claimCode: code });
      }

      const runtime: Runtime = {
        client: c,
        config,
        store,
        llm,
        logger,
        queue: new KeyedQueue(4, 200),
        dmThrottle,
        browser,
        excludedGuildIds,
        startedAt: Date.now(),
        ownerIds,
        stats: { turns: 0, toolCalls: 0, errors: 0, promptTokens: 0, completionTokens: 0 },
      };

      attachRouter(runtime);
      attachCommands(runtime);
      attachWatcherEvents(runtime);
      await registerCommands(runtime);

      // Dynamic status: "Watching over N servers" while idle, or what M1 is doing right now.
      startPresence(runtime);

      let health: HealthHandle | null = null;
      try {
        health = await startHealthServer(runtime);
        logger.info("health endpoint listening", { url: `http://${config.healthHost}:${config.healthPort}/health` });
      } catch (err) {
        logger.warn("health server failed to start (continuing without it)", { err: (err as Error).message });
      }

      startScheduler(runtime);

      logger.info("M1 is online", {
        bot: c.user.tag,
        id: c.user.id,
        guilds: c.guilds.cache
          .filter((g) => !isExcludedGuild(g, config.excludedGuildNames, excludedGuildIds))
          .map((g) => `${g.name} (${g.id})`),
        model: llm.model,
        effort: config.reasoningEffort || "default",
        mock: config.mockLlm,
        owners: ownerIds.size,
      });

      let stopping = false;
      const shutdown = async (signal: string) => {
        if (stopping) return;
        stopping = true;
        logger.info("shutting down", { signal });
        try {
          store.flush();
          dmThrottle.flush();
          health?.server.close();
          await browser.closeAll();
          await c.destroy();
        } catch {
          /* best effort */
        }
        process.exit(0);
      };
      process.once("SIGINT", () => void shutdown("SIGINT"));
      process.once("SIGTERM", () => void shutdown("SIGTERM"));

      resolveReady?.();
    })().catch((err) => {
      logger.error("ready handler failed", { err: (err as Error).message, stack: (err as Error).stack });
      process.exit(1);
    });
  });

  process.on("unhandledRejection", (reason) => {
    logger.error("unhandled rejection", { reason: reason instanceof Error ? reason.message : String(reason) });
  });
  let exiting = false;
  process.on("uncaughtException", (err) => {
    logger.error("uncaught exception; exiting so systemd restarts me cleanly", { err: err.message, stack: err.stack });
    if (exiting) return;
    exiting = true;
    try {
      store.flush();
      dmThrottle.flush();
    } catch {
      /* ignore */
    }
    void browser.closeAll().catch(() => undefined);
    process.exit(1);
  });

  try {
    logger.info("connecting to Discord gateway");
    await client.login(config.discordToken);
    await ready;
  } catch (err) {
    const message = (err as Error).message ?? String(err);
    if (/disallowed intent/i.test(message)) {
      logger.error(
        "Discord rejected the privileged intents. Enable Message Content Intent and Server Members Intent in the Developer Portal (Bot -> Privileged Gateway Intents).",
        { err: message },
      );
    } else if (/token/i.test(message)) {
      logger.error("Discord rejected the bot token. Reset it in the Developer Portal and update .env.", { err: message });
    } else {
      logger.error("failed to start", { err: message });
    }
    process.exit(1);
  }

  logger.info("startup complete", { version: VERSION });
}

void main();

import { createServer, type Server } from "node:http";
import { activeGuildCount } from "./guild-filter.js";
import type { Runtime } from "./runtime.js";

export interface HealthHandle {
  server: Server;
  close: () => Promise<void>;
}

/** Tiny JSON health endpoint for uptime checks, systemd watchdogs, or a LAN dashboard. */
export function startHealthServer(runtime: Runtime): Promise<HealthHandle> {
  const { healthHost: host, healthPort: port, version } = runtime.config as { healthHost: string; healthPort: number; version?: string };
  const server = createServer((req, res) => {
    if (req.method === "GET" && (req.url === "/health" || req.url === "/")) {
      const payload = {
        ok: true,
        bot: runtime.client.user.tag,
        id: runtime.client.user.id,
        version: version ?? "1.0.0",
        model: runtime.llm.model,
        mock: runtime.config.mockLlm,
        uptime_ms: Date.now() - runtime.startedAt,
        guilds: activeGuildCount(runtime.client.guilds.cache.values(), runtime.config?.excludedGuildNames, runtime.excludedGuildIds),
        ws_ping_ms: runtime.client.ws.ping,
        browser: runtime.browser?.status?.() ?? null,
        stats: runtime.stats,
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      resolve({
        server,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

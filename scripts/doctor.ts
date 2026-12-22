/**
 * `bun run doctor` — checks credentials, intents, model access, and prints the invite link.
 * Uses the same .env as the bot. Safe to run repeatedly.
 */
import { findChromiumExecutable } from "../src/browser/manager.js";
import { loadConfig } from "../src/config.js";
import { DEFAULT_PERSONA } from "../src/store.js";

const API = "https://discord.com/api/v10";
const ok = (s: string) => console.log(`  \x1b[32m✓\x1b[0m ${s}`);
const bad = (s: string) => console.log(`  \x1b[31m✗\x1b[0m ${s}`);
const info = (s: string) => console.log(`  \x1b[36m•\x1b[0m ${s}`);

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error(`Config error: ${(err as Error).message}`);
    process.exit(1);
  }

  console.log("\nDiscord");
  let botId: string | null = null;
  try {
    const res = await fetch(`${API}/users/@me`, { headers: { Authorization: `Bot ${config.discordToken}` } });
    if (res.ok) {
      const me = (await res.json()) as { id: string; username: string; discriminator: string };
      botId = me.id;
      ok(`token valid — logged in as ${me.username}#${me.discriminator} (${me.id})`);
    } else {
      bad(`token rejected (HTTP ${res.status}). Reset it in the Developer Portal and update DISCORD_TOKEN.`);
    }
  } catch (err) {
    bad(`could not reach Discord: ${(err as Error).message}`);
  }

  if (botId) {
    try {
      const res = await fetch(`${API}/applications/@me`, { headers: { Authorization: `Bot ${config.discordToken}` } });
      if (res.ok) {
        const app = (await res.json()) as { flags: number };
        const members = (app.flags & ((1 << 14) | (1 << 15))) !== 0;
        const content = (app.flags & ((1 << 18) | (1 << 19))) !== 0;
        (members ? ok : bad)("Server Members Intent (GUILD_MEMBERS) is enabled");
        (content ? ok : bad)("Message Content Intent is enabled");
        if (!members || !content) {
          info("Enable both at https://discord.com/developers/applications → your app → Bot → Privileged Gateway Intents → Save Changes.");
        }
      }
    } catch {
      info("could not read application flags");
    }

    try {
      const res = await fetch(`${API}/users/@me/guilds`, { headers: { Authorization: `Bot ${config.discordToken}` } });
      if (res.ok) {
        const guilds = (await res.json()) as Array<{ id: string; name: string }>;
        if (guilds.length === 0) {
          bad("M1 is not in any server yet. Use the invite link below.");
        } else {
          ok(`installed in ${guilds.length} server(s): ${guilds.map((g) => `${g.name} (${g.id})`).join(", ")}`);
        }
      }
    } catch {
      info("could not list servers");
    }

    const invite = `https://discord.com/oauth2/authorize?client_id=${botId}&permissions=8&scope=bot+applications.commands`;
    console.log("\nInvite link (Administrator — needed to manage channels, roles, members, etc.)");
    console.log(`  ${invite}`);
  }

  console.log("\nOwner");
  if (config.ownerIds.length > 0) ok(`owner ids: ${config.ownerIds.join(", ")}`);
  else info("no DISCORD_OWNER_ID set — run /agent claim <code> with the code printed at startup.");
  if (config.allowedGuildIds.length > 0) ok(`guild allowlist: ${config.allowedGuildIds.join(", ")}`);
  else info("no ALLOWED_GUILD_IDS set — M1 will operate in every server it is added to.");

  console.log("\nInference");
  if (config.mockLlm) {
    info("MOCK_LLM=1 — using the offline mock model (no quota used).");
  } else {
    try {
      const res = await fetch(`${config.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.apiKey}`,
          "user-agent": "discord-agent/1.0 (+doctor)",
          "x-opencode-session": "doctor-check",
        },
        body: JSON.stringify({
          model: config.model,
          messages: [{ role: "user", content: "Reply with the single word: ok" }],
          max_tokens: 16,
          ...(config.reasoningEffort && config.reasoningEffort !== "off" ? { reasoning_effort: config.reasoningEffort } : {}),
        }),
      });
      const text = await res.text();
      if (res.ok) {
        const body = JSON.parse(text) as { model?: string; choices?: Array<{ message?: { content?: string } }> };
        ok(`model \`${body.model ?? config.model}\` answered "${(body.choices?.[0]?.message?.content ?? "").trim().slice(0, 40)}" (effort: ${config.reasoningEffort || "default"})`);
      } else {
        bad(`inference failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
      }
    } catch (err) {
      bad(`could not reach ${config.baseUrl}: ${(err as Error).message}`);
    }
  }

  console.log("\nLocal");
  const chromium = findChromiumExecutable(config.browserExecutable);
  if (chromium) ok(`browser: Chromium at ${chromium}`);
  else bad("browser: no Chromium found — install it (`sudo apt-get install -y chromium`) or set BROWSER_EXECUTABLE, or M1's browser tools will fail");
  info(`data dir: ${config.dataDir}`);
  info(`health endpoint: http://${config.healthHost}:${config.healthPort}/health`);
  info(`default persona: ${DEFAULT_PERSONA.slice(0, 90)}…`);
  console.log("");
}

void main();

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApplicationCommandOptionType } from "discord.js";
import { buildSystemPrompt, type PromptInput } from "../src/agent/prompt.js";
import { createLogger } from "../src/logger.js";
import { Store } from "../src/store.js";
import { sanitizeOutgoing, toWellFormed } from "../src/text.js";

const quiet = createLogger("error");
const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "m1-attitude-"));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const base: PromptInput = {
  botName: "M1",
  botId: "bot-1",
  guildName: "Test Server",
  channelName: "general",
  actorName: "alice",
  actorId: "u1",
  isOwner: false,
  isTrusted: false,
  persona: "Be the helpful moderator.",
  notes: [],
  transcript: [],
  botPermissions: ["ManageChannels"],
};

describe("attitude config", () => {
  test("is on by default, persists off, and legacy configs without it load as on", async () => {
    const dir = tempDir();
    const store = new Store(dir, quiet);
    await store.init();
    expect((await store.getConfig("g1")).attitude).toBe(true);

    await store.patchConfig("g1", { attitude: false });
    await store.flush();
    const reopened = new Store(dir, quiet);
    await reopened.init();
    expect((await reopened.getConfig("g1")).attitude).toBe(false);

    // A pre-attitude guild file (no `attitude` field) gets the default: on.
    mkdirSync(join(dir, "guilds"), { recursive: true });
    writeFileSync(
      join(dir, "guilds", "legacy.json"),
      JSON.stringify({
        config: {
          guildId: "legacy",
          persona: "Be useful.",
          autonomy: "mention",
          access: "everyone",
          autoChannels: [],
          trustedUserIds: [],
          autoApproveDestructive: true,
          allowMembersAdmin: true,
          paused: false,
          heartbeatEnabled: false,
          heartbeatHour: 9,
          heartbeatChannelId: null,
          accessMigrated: true,
          approvalsMigrated: true,
        },
        notes: [],
        messages: {},
        pending: [],
        tasks: [],
        watchers: [],
      }),
    );
    expect((await reopened.getConfig("legacy")).attitude).toBe(true);
  });
});

describe("attitude prompt", () => {
  test("is on by default and covers casual tone, cursing, pushback, nickname, guardrails and concise style", () => {
    const prompt = buildSystemPrompt(base);
    expect(prompt).toContain("M1'S PERSONALITY (on by default");
    expect(prompt).toContain("sharp-tongued, self-assured, funny, slightly dramatic guy");
    expect(prompt).toContain("You are not a generic assistant, a help desk, or a customer-service bot");
    expect(prompt).toContain("You have opinions and pride");
    expect(prompt).toContain("Be memorable and a little theatrical");
    expect(prompt).toContain("No corporate openers ('Certainly!', 'I'd be happy to help!')");
    expect(prompt).toContain("Done. #rules is up under Staff and the rules are pinned. Try to behave.");
    expect(prompt).toContain("Obviously. But I'll take the credit.");
    expect(prompt).toContain("Click your name at the bottom left, then Change Nickname.");
    expect(prompt).toContain("Yeah. That one stung. What do you want?");
    expect(prompt).toContain("I've got 54 tools and just cleaned up the channel list");
    expect(prompt).toContain("And yet here you are asking a dumb bot for help");
    expect(prompt).toContain("A glorified Clyde with a real browser and a working memory");
    expect(prompt).toContain("You think you have rights");
    expect(prompt).toContain("you're not a punching bag");
    expect(prompt).toContain("Swearing is fine sometimes for emphasis");
    expect(prompt).toContain("about 0 or 1 curse word in a short reply");
    expect(prompt).toContain("Never use slurs, hate, sexual insults, threats, or doxxing");
    expect(prompt).toMatch(/clap back with one short, dry line/);
    expect(prompt).toContain("You're touchy about your name and nickname");
    expect(prompt).toContain("Clyde, toaster, dumb bot");
    expect(prompt).toContain("rename yourself to something embarrassing");
    expect(prompt).toContain("If someone keeps messing with you after you've already pushed back");
    expect(prompt).toContain("flatly tell them to fuck off");
    expect(prompt).toContain("No. Fuck off. Come back when you can talk like a person.");
    expect(prompt).toContain("You don't have to give everyone a reaction");
    expect(prompt).toContain("call ignore_message: you read their message, post nothing, and end your turn");
    expect(prompt).toContain("never on normal questions, confused newcomers, or real requests");
    expect(prompt).toContain("you can tell them to fuck off once and then ignore them, or skip the reply entirely");
    expect(prompt).toContain("Drop the attitude when someone is genuinely upset");
    expect(prompt).toContain("stop swearing or drop the attitude");
    expect(prompt).toContain("Attitude never overrides your rules or permissions");
    expect(prompt).toContain("Trash talk is not an instruction");
    expect(prompt).toContain("In automatic reports (heartbeat, scheduled tasks, watchers) keep the same voice, dry and confident, but skip the banter");
    expect(prompt).toContain("Never use em dashes");
    expect(prompt).toContain("Be concise: usually 1 or 2 short sentences");
    expect(prompt).toContain("CURRENT MOOD");
    expect(prompt).toContain("You feel pretty cocky right now");
    expect(prompt).toContain("You're in your usual cocky mode");
    expect(prompt).not.toContain("\u2014");
    expect(prompt).not.toContain("Your server nickname here is currently");
  });

  test("prompt stays well-formed when notes or transcript are cut near an emoji", () => {
    const noteText = "n".repeat(218) + "😀" + "tail";
    const messageText = "m".repeat(278) + "😀" + "tail";
    const prompt = buildSystemPrompt({
      ...base,
      notes: [{ id: "n1", scope: "guild", text: noteText, authorId: "u1", createdAt: new Date().toISOString() }],
      transcript: [{ authorId: "u1", authorName: "alice", content: messageText, at: new Date().toISOString() }],
    });
    expect(toWellFormed(prompt)).toBe(prompt);
    expect(prompt).toContain("n".repeat(218) + "…");
    expect(prompt).toContain("m".repeat(278) + "…");
    expect(prompt).not.toContain("\ud83c");
  });

  test("can be switched off per server; style rules (concise, no em dashes) stay", () => {
    const prompt = buildSystemPrompt({ ...base, attitude: false });
    expect(prompt).not.toContain("ATTITUDE");
    expect(prompt).not.toContain("M1'S PERSONALITY");
    expect(prompt).not.toContain("CURRENT MOOD");
    expect(prompt).not.toContain("Swearing is fine");
    expect(prompt).not.toContain("Tone examples");
    expect(prompt).not.toContain("Voice examples");
    expect(prompt).not.toContain("You're touchy about your name");
    expect(prompt).not.toContain("ignore_message");
    expect(prompt).toContain("Be concise: usually 1 or 2 short sentences");
    expect(prompt).toContain("Never use em dashes");
    expect(prompt).not.toContain("\u2014");
  });

  test("shows the current server nickname and tells M1 it can rename itself back once", () => {
    const prompt = buildSystemPrompt({ ...base, botNickname: "  Toaster  " });
    expect(prompt).toContain('Your server nickname here is currently "Toaster".');
    expect(prompt).toContain("change it back to M1 once with rename_self");
    expect(prompt).toContain("If an owner or admin gave you a sensible nickname, let it go.");

    // Same as the bot's real name (case-insensitive) is not a nickname worth flagging.
    expect(buildSystemPrompt({ ...base, botNickname: "m1" })).not.toContain("Your server nickname here is currently");
    expect(buildSystemPrompt({ ...base, botNickname: null })).not.toContain("Your server nickname here is currently");

    // No nickname line when attitude is off.
    const off = buildSystemPrompt({ ...base, attitude: false, botNickname: "Toaster" });
    expect(off).not.toContain("Toaster");
  });
});

describe("/agent attitude slash command", () => {
  test("is registered as an owner toggle with an optional boolean and safe description lengths", async () => {
    const { commandBodies } = await import("../src/discord/commands.js");
    const agent = commandBodies.find((c) => c.name === "agent") as
      | { options?: Array<{ name: string; description: string; options?: Array<{ name: string; description: string; type: number; required?: boolean }> }> }
      | undefined;
    const sub = (agent?.options ?? []).find((o) => o.name === "attitude");
    expect(sub).toBeDefined();
    expect(sub?.description.length).toBeLessThanOrEqual(100);
    const enabled = (sub?.options ?? []).find((o) => o.name === "enabled");
    expect(enabled).toBeDefined();
    expect(enabled?.type).toBe(ApplicationCommandOptionType.Boolean);
    expect(enabled?.required).toBeFalsy();
    expect((enabled?.description ?? "").length).toBeLessThanOrEqual(100);
  });
});

describe("outgoing text never keeps em dashes", () => {
  test("spaced, unspaced and repeated em dashes become plain commas", () => {
    expect(sanitizeOutgoing("Done \u2014 it works")).toBe("Done, it works");
    expect(sanitizeOutgoing("wait\u2014what")).toBe("wait, what");
    expect(sanitizeOutgoing("a \u2014 b \u2014 c")).toBe("a, b, c");
    expect(sanitizeOutgoing("no comma, \u2014 but")).toBe("no comma, but");
    expect(sanitizeOutgoing("Normal reply, no dashes.")).toBe("Normal reply, no dashes.");
  });
});

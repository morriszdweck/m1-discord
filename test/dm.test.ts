import { describe, expect, test } from "bun:test";
import { runTool } from "../src/agent/loop.js";
import { buildSystemPrompt } from "../src/agent/prompt.js";
import { toolSpecs } from "../src/discord/tools/index.js";
import type { ToolContext } from "../src/discord/tools/types.js";
import { defaultGuildConfig } from "../src/store.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

function fakeGuild(target: any) {
  const members = new Map<string, any>([[target.id, target]]);
  return {
    ownerId: "guild-owner",
    members: {
      cache: members,
      fetch: async (id: string) => {
        const m = members.get(id);
        if (!m) throw new Error("Unknown Member");
        return m;
      },
    },
  };
}

function makeCtx(target: any, over: { isOwner?: boolean; isTrusted?: boolean; userId?: string } = {}): ToolContext {
  return {
    client: { user: { id: "bot-1" } },
    guild: fakeGuild(target),
    guildId: "g1",
    channel: { id: "c1" },
    channelId: "c1",
    member: { id: over.userId ?? "staff-1", permissions: { has: () => false } },
    userId: over.userId ?? "staff-1",
    userName: "alice",
    isOwner: over.isOwner ?? false,
    isTrusted: over.isTrusted ?? true,
    config: defaultGuildConfig("g1"),
    store: {} as never,
    logger: quiet as never,
    requestId: "r-test",
    addPending: async () => {
      throw new Error("not expected");
    },
  } as unknown as ToolContext;
}

function fakeTarget(id = "111111111111111111") {
  const sent: Array<{ content: string; allowedMentions: unknown }> = [];
  return {
    id,
    sent,
    user: { id, username: "sam", bot: false },
    send: async (opts: { content: string; allowedMentions: unknown }) => {
      sent.push(opts);
      return { id: `msg-${sent.length}` };
    },
  };
}

describe("send_dm tool", () => {
  test("is exposed to staff runs, includes the prompt note, and is hidden from read-only runs", () => {
    expect(toolSpecs(false).map((t) => t.function.name)).toContain("send_dm");
    expect(toolSpecs(true).map((t) => t.function.name)).not.toContain("send_dm");
    const prompt = buildSystemPrompt({
      botName: "M1",
      botId: "bot-1",
      guildName: "Test",
      channelName: "general",
      actorName: "alice",
      actorId: "staff-1",
      isOwner: false,
      isTrusted: true,
      persona: "",
      notes: [],
      transcript: [],
      botPermissions: [],
    });
    expect(prompt).toContain("send_dm");
    expect(prompt).toContain("There is no DM cooldown or hourly cap");
    expect(prompt).toContain("never spam, mass-DM, or DM people who did not ask");
  });

  test("staff can DM a member repeatedly and different staff can DM the same person, with no limits", async () => {
    const target = fakeTarget();
    const first = makeCtx(target, { userId: "staff-1" });
    const second = makeCtx(target, { userId: "staff-2" });

    const res = (await runTool(first, "send_dm", { member: target.id, message: "  hi sam  " })).result;
    expect(res.ok).toBe(true);
    expect(target.sent).toEqual([{ content: "hi sam", allowedMentions: { parse: [] } }]);
    expect(res.data).toMatchObject({ sent: true, to: "sam", to_id: target.id, messages: 1, message_id: "msg-1" });
    expect(res.data).not.toHaveProperty("requester_dms_left_this_hour");
    expect(res.data).not.toHaveProperty("cooldown_minutes");

    // Same requester, same person, immediately again: allowed.
    const again = (await runTool(first, "send_dm", { member: target.id, message: "hello again" })).result;
    expect(again.ok).toBe(true);
    expect(target.sent).toHaveLength(2);

    // A different staff member can also DM the same person right away.
    const fromSecond = (await runTool(second, "send_dm", { member: target.id, message: "third message" })).result;
    expect(fromSecond.ok).toBe(true);
    expect(target.sent.map((s) => s.content)).toEqual(["hi sam", "hello again", "third message"]);
  });

  test("regular members cannot use it, and bots / yourself / empty messages are refused", async () => {
    const target = fakeTarget();
    const regular = makeCtx(target, { isTrusted: false, isOwner: false });
    const denied = (await runTool(regular, "send_dm", { member: target.id, message: "hi" })).result;
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.toLowerCase()).toContain("only");
    expect(target.sent).toHaveLength(0);

    const staff = makeCtx(target, { userId: "staff-9" });

    // Self-DM guard: the staff member resolves to themselves as the target.
    const selfTarget = fakeTarget("999999999999999999");
    const selfCtx = makeCtx(selfTarget, { userId: "999999999999999999" });
    const self = (await runTool(selfCtx, "send_dm", { member: selfTarget.id, message: "hi" })).result;
    expect(self.ok).toBe(false);
    if (!self.ok) expect(self.error).toContain("right here");

    const botTarget = { id: "222222222222222222", user: { id: "222222222222222222", username: "otherbot", bot: true }, send: async () => ({ id: "x" }) };
    const botCtx = makeCtx(botTarget, { userId: "staff-9" });
    const bot = (await runTool(botCtx, "send_dm", { member: botTarget.id, message: "hi" })).result;
    expect(bot.ok).toBe(false);
    if (!bot.ok) expect(bot.error).toContain("can't DM bots");

    const empty = (await runTool(staff, "send_dm", { member: target.id, message: "   " })).result;
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error).toContain("cannot be empty");
  });

  test("a closed-DM error is reported clearly", async () => {
    const closed = {
      id: "333333333333333333",
      user: { id: "333333333333333333", username: "private", bot: false },
      send: async () => {
        throw new Error("Cannot send messages to this user");
      },
    };
    const ctx = makeCtx(closed);
    const res = (await runTool(ctx, "send_dm", { member: closed.id, message: "hi" })).result;
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("DMs from server members turned off");
  });
});

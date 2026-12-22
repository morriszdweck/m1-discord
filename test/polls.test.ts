import { describe, expect, test } from "bun:test";
import { PermissionFlagsBits } from "discord.js";
import { runTool } from "../src/agent/loop.js";
import { toolSpecs } from "../src/discord/tools/index.js";
import type { ToolContext } from "../src/discord/tools/types.js";
import {
  parsePollMessageRef,
  pollOptions,
  pollSummary,
  requestedAnswers,
  resolvePollChoices,
  validatePollAnswers,
  validatePollQuestion,
} from "../src/polls.js";
import { defaultGuildConfig } from "../src/store.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const CHANNEL_ID = "1583000000000000010";
const BOT_ID = "1583000000000000001";
const POLL_MSG_ID = "1583000000000000002";
const REPLY_MSG_ID = "1583000000000000003";
const NEW_POLL_MSG_ID = "1583000000000000004";

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("poll validation helpers", () => {
  test("validatePollQuestion trims, collapses whitespace and enforces limits", () => {
    expect(validatePollQuestion("  Best   topping?  ")).toBe("Best topping?");
    expect(validatePollQuestion("x".repeat(300))).toBe("x".repeat(300));
    expect(() => validatePollQuestion("   ")).toThrow("The poll needs a question.");
    expect(() => validatePollQuestion("x".repeat(301))).toThrow("at most 300 characters");
  });

  test("validatePollAnswers trims, drops blanks, dedupes case-insensitively, enforces 2-10 x 55", () => {
    expect(validatePollAnswers(["  Pizza ", "Sushi", "pizza", "", "  "])).toEqual(["Pizza", "Sushi"]);
    expect(validatePollAnswers(["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"])).toHaveLength(10);
    expect(() => validatePollAnswers(["Only one"])).toThrow("at least two answers");
    expect(() => validatePollAnswers(["Solo", "solo", "SOLO"])).toThrow("at least two different answers");
    expect(() => validatePollAnswers(["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K"])).toThrow("at most 10 answers");
    expect(() => validatePollAnswers(["ok", "y".repeat(56)])).toThrow("at most 55 characters");
    expect(() => validatePollAnswers([])).toThrow("at least two answers");
    expect(() => validatePollAnswers(undefined)).toThrow("at least two answers");
  });

  test("parsePollMessageRef accepts ids and message links, rejects junk", () => {
    expect(parsePollMessageRef(` ${POLL_MSG_ID} `)).toBe(POLL_MSG_ID);
    expect(parsePollMessageRef(`https://discord.com/channels/111111111111111111/${CHANNEL_ID}/${POLL_MSG_ID}`)).toBe(
      POLL_MSG_ID,
    );
    expect(() => parsePollMessageRef("not-a-message")).toThrow("isn't a message id or a message link");
    expect(() => parsePollMessageRef("123")).toThrow("isn't a message id or a message link");
  });

  test("requestedAnswers combines answer and answers, ignoring blanks", () => {
    expect(requestedAnswers(" Pizza ", undefined)).toEqual(["Pizza"]);
    expect(requestedAnswers(undefined, ["Pizza", " ", "Sushi"])).toEqual(["Pizza", "Sushi"]);
    expect(requestedAnswers("Pizza", ["Sushi"])).toEqual(["Pizza", "Sushi"]);
    expect(requestedAnswers("", [])).toEqual([]);
    expect(requestedAnswers(42, undefined)).toEqual([]);
  });
});

const pollFixture = () => ({
  question: { text: "Pizza or Sushi?" },
  answers: new Map<number, any>([
    [1, { id: 1, text: "Pizza", voteCount: 3, emoji: { name: "🍕" } }],
    [2, { id: 2, text: "Sushi", voteCount: 2, emoji: null }],
    [3, { id: 3, text: "Tacos", voteCount: 0, emoji: null }],
  ]),
  allowMultiselect: false,
  expiresAt: new Date(Date.now() + 3_600_000),
  resultsFinalized: false,
});

describe("pollOptions / pollSummary", () => {
  test("pollOptions orders answers, maps emoji forms and defaults votes", () => {
    const options = pollOptions({
      answers: [
        { id: 2, text: " Sushi " },
        { id: 1, text: "Pizza", voteCount: 4, emoji: { name: "🍕" } },
        { id: 3, text: "Custom", voteCount: 1, emoji: { id: "999", name: "party", animated: true } },
        { id: 4, text: "Via toString", emoji: { toString: () => "⭐" } },
      ],
    });
    expect(options).toEqual([
      { index: 1, id: 1, text: "Pizza", emoji: "🍕", votes: 4 },
      { index: 2, id: 2, text: "Sushi", emoji: null, votes: 0 },
      { index: 3, id: 3, text: "Custom", emoji: "<a:party:999>", votes: 1 },
      { index: 4, id: 4, text: "Via toString", emoji: "⭐", votes: 0 },
    ]);
    expect(pollOptions({ answers: undefined })).toEqual([]);
    expect(pollOptions({ answers: [{ id: 1, text: null }] })).toEqual([{ index: 1, id: 1, text: "", emoji: null, votes: 0 }]);
  });

  test("pollSummary totals votes and detects ended polls", () => {
    const poll = pollFixture();
    const expires = poll.expiresAt.getTime();
    const before = pollSummary(poll, expires - 60_000);
    expect(before).toEqual({
      question: "Pizza or Sushi?",
      answers: [
        { n: 1, text: "Pizza", emoji: "🍕", votes: 3 },
        { n: 2, text: "Sushi", votes: 2 },
        { n: 3, text: "Tacos", votes: 0 },
      ],
      total_votes: 5,
      multiselect: false,
      ends_at: poll.expiresAt.toISOString(),
      ended: false,
    });
    expect(pollSummary(poll, expires).ended).toBe(true);
    expect(pollSummary(poll, expires - 1).ended).toBe(false);
    expect(pollSummary({ ...poll, expiresAt: null, resultsFinalized: true }).ended).toBe(true);
    expect(pollSummary({ ...poll, allowMultiselect: true }).multiselect).toBe(true);
    expect(pollSummary({ question: null, answers: [] })).toMatchObject({ question: "", answers: [], total_votes: 0, ends_at: null });
    // Timestamp fallback when only expiresTimestamp is present.
    expect(pollSummary({ ...poll, expiresAt: null, expiresTimestamp: expires }).ends_at).toBe(poll.expiresAt.toISOString());
  });
});

describe("resolvePollChoices", () => {
  const options = pollOptions(pollFixture());

  test("matches by 1-based number, answer id, exact text and unique partial text", () => {
    expect(resolvePollChoices(options, ["2"], false).map((o) => o.text)).toEqual(["Sushi"]);
    expect(resolvePollChoices(options, ["1"], false).map((o) => o.text)).toEqual(["Pizza"]);
    expect(resolvePollChoices(options, ["pizza"], false).map((o) => o.text)).toEqual(["Pizza"]);
    expect(resolvePollChoices(options, ["tac"], false).map((o) => o.text)).toEqual(["Tacos"]);
    expect(resolvePollChoices(options, ["2", "1"], true).map((o) => o.text)).toEqual(["Sushi", "Pizza"]);
    // The same answer given twice (number + text) counts once.
    expect(resolvePollChoices(options, ["1", "Pizza"], false).map((o) => o.text)).toEqual(["Pizza"]);
  });

  test("enforces single vs multi-select and reports bad or missing choices", () => {
    expect(() => resolvePollChoices(options, ["1", "2"], false)).toThrow("only allows one answer");
    expect(() => resolvePollChoices(options, ["Burger"], false)).toThrow(
      '"Burger" isn\'t one of the poll\'s answers. Options: 1) Pizza, 2) Sushi, 3) Tacos.',
    );
    expect(() => resolvePollChoices(options, [], false)).toThrow("Pick an answer: 1) Pizza, 2) Sushi, 3) Tacos.");
    expect(() => resolvePollChoices([], ["1"], false)).toThrow("no answers to vote for");
    const withAmbiguous = pollOptions({
      answers: [
        { id: 1, text: "Pizza" },
        { id: 2, text: "Pizza Party" },
        { id: 3, text: "Sushi" },
      ],
    });
    expect(() => resolvePollChoices(withAmbiguous, ["Pi"], false)).toThrow(/matches several answers \(Pizza, Pizza Party\)/);
    expect(resolvePollChoices(withAmbiguous, ["Pizza"], false)[0]?.text).toBe("Pizza"); // exact beats partial
  });
});

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

function makePollCtx(opts: { actorCanSend?: boolean; botCanSend?: boolean } = {}) {
  const sentPayloads: any[] = [];
  const replies: any[] = [];
  const reactions: string[] = [];
  const pollMessage: any = {
    id: POLL_MSG_ID,
    author: { id: BOT_ID, username: "M1", bot: true },
    content: "",
    createdAt: new Date("2026-12-20T20:05:00Z"),
    createdTimestamp: Date.parse("2026-12-20T20:05:00Z"),
    attachments: { size: 0 },
    pinned: false,
    poll: pollFixture(),
    reply: async (options: unknown) => {
      replies.push(options);
      return { id: REPLY_MSG_ID };
    },
    react: async (emoji: string) => {
      reactions.push(emoji);
    },
  };
  const normalMessage: any = {
    id: "1583000000000000005",
    author: { id: "user-1", username: "bob", bot: false },
    content: "hello there",
    createdAt: new Date("2026-12-20T20:00:00Z"),
    createdTimestamp: Date.parse("2026-12-20T20:00:00Z"),
    attachments: { size: 0 },
    pinned: false,
    poll: null,
  };
  const channel: any = {
    id: CHANNEL_ID,
    name: "general",
    isTextBased: () => true,
    permissionsFor: (member: any) => ({
      has: (bit: bigint) => {
        if (member?.id === "staff-1") return bit === PermissionFlagsBits.SendMessages ? (opts.actorCanSend ?? true) : true;
        return bit === PermissionFlagsBits.SendMessages ? (opts.botCanSend ?? true) : true;
      },
    }),
    send: async (payload: unknown) => {
      sentPayloads.push(payload);
      return { id: NEW_POLL_MSG_ID, poll: { expiresAt: new Date(Date.now() + 24 * 3_600_000) } };
    },
    messages: {
      fetch: async (arg: unknown) => {
        if (typeof arg === "string") {
          if (arg === POLL_MSG_ID) return pollMessage;
          if (arg === normalMessage.id) return normalMessage;
          throw new Error("Unknown Message");
        }
        return new Map<string, any>([
          [normalMessage.id, normalMessage],
          [POLL_MSG_ID, pollMessage],
        ]);
      },
    },
  };
  const guild: any = {
    id: "g1",
    name: "Test Server",
    ownerId: "guild-owner-1",
    channels: { cache: new Map([[CHANNEL_ID, channel]]) },
    roles: { cache: new Map() },
    members: { me: { id: BOT_ID, permissions: { has: () => true } }, cache: new Map() },
  };
  const ctx = {
    client: { user: { id: BOT_ID, username: "M1" } },
    guild,
    guildId: "g1",
    channel,
    channelId: CHANNEL_ID,
    member: { id: "staff-1", permissions: { has: () => false } },
    userId: "staff-1",
    userName: "alice",
    isOwner: false,
    isTrusted: true,
    config: defaultGuildConfig("g1"),
    store: {} as never,
    dmThrottle: {} as never,
    logger: quiet as never,
    requestId: "r-test",
    addPending: async () => {
      throw new Error("not expected");
    },
  } as unknown as ToolContext;
  return { ctx, pollMessage, sentPayloads, replies, reactions };
}

describe("create_poll tool", () => {
  test("is a staff write tool (hidden from read-only runs)", () => {
    expect(toolSpecs(false).map((t) => t.function.name)).toContain("create_poll");
    expect(toolSpecs(true).map((t) => t.function.name)).not.toContain("create_poll");
  });

  test("posts a native poll with normalized question/answers and options", async () => {
    const { ctx, sentPayloads } = makePollCtx();
    const res = (
      await runTool(ctx, "create_poll", {
        question: "  Best   topping? ",
        answers: ["Pizza", "Sushi", "  pizza "],
        duration_hours: 12,
        allow_multiselect: true,
      })
    ).result;
    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({
      posted: true,
      message_id: NEW_POLL_MSG_ID,
      channel_id: CHANNEL_ID,
      channel: "general",
      question: "Best topping?",
      answers: ["Pizza", "Sushi"],
      duration_hours: 12,
      allow_multiselect: true,
    });
    expect(sentPayloads[0]).toMatchObject({
      poll: {
        question: { text: "Best topping?" },
        answers: [{ text: "Pizza" }, { text: "Sushi" }],
        duration: 12,
        allowMultiselect: true,
      },
      allowedMentions: { parse: [] },
    });
  });

  test("defaults to 24 hours and single-select", async () => {
    const { ctx, sentPayloads } = makePollCtx();
    const res = (await runTool(ctx, "create_poll", { question: "Q?", answers: ["A", "B"] })).result;
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data).toMatchObject({ duration_hours: 24, allow_multiselect: false });
    expect(sentPayloads[0].poll).toMatchObject({ duration: 24, allowMultiselect: false });
  });

  test("rejects invalid questions and answers without posting", async () => {
    const { ctx, sentPayloads } = makePollCtx();
    const cases: Array<[Record<string, unknown>, RegExp | string]> = [
      [{ question: "Q?", answers: ["Only one"] }, "at least two answers"],
      [{ question: "Q?", answers: ["Same", "same"] }, "at least two different answers"],
      [{ question: "Q?", answers: Array.from({ length: 11 }, (_, i) => `A${i}`) }, "at most 10 answers"],
      [{ question: "Q?", answers: ["ok", "z".repeat(56)] }, "at most 55 characters"],
      [{ question: "   ", answers: ["A", "B"] }, "needs a question"],
      [{ question: "x".repeat(301), answers: ["A", "B"] }, /Invalid arguments/],
      [{ question: "Q?" }, /Invalid arguments/],
    ];
    for (const [args, expected] of cases) {
      const res = (await runTool(ctx, "create_poll", args)).result;
      expect(res.ok).toBe(false);
      if (!res.ok) {
        if (typeof expected === "string") expect(res.error).toContain(expected);
        else expect(res.error).toMatch(expected);
      }
    }
    expect(sentPayloads).toHaveLength(0);
  });

  test("enforces staff status and Send Messages for actor and bot", async () => {
    const regular = makePollCtx();
    (regular.ctx as any).isTrusted = false;
    const blocked = (await runTool(regular.ctx, "create_poll", { question: "Q?", answers: ["A", "B"] })).result;
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toMatch(/Only the owner, trusted users, or server admins/);

    const actorNoPerm = makePollCtx({ actorCanSend: false });
    const actorErr = (await runTool(actorNoPerm.ctx, "create_poll", { question: "Q?", answers: ["A", "B"] })).result;
    expect(actorErr.ok).toBe(false);
    if (!actorErr.ok) expect(actorErr.error).toBe("You need the SendMessages permission to post polls there.");

    const botNoPerm = makePollCtx({ botCanSend: false });
    const botErr = (await runTool(botNoPerm.ctx, "create_poll", { question: "Q?", answers: ["A", "B"] })).result;
    expect(botErr.ok).toBe(false);
    if (!botErr.ok) expect(botErr.error).toBe("I need the SendMessages permission to post polls.");
    expect(regular.sentPayloads).toHaveLength(0);
    expect(actorNoPerm.sentPayloads).toHaveLength(0);
    expect(botNoPerm.sentPayloads).toHaveLength(0);
  });
});

describe("vote_poll tool", () => {
  test("votes by number, replies to the poll message and reacts with its emoji", async () => {
    const { ctx, replies, reactions } = makePollCtx();
    const res = (await runTool(ctx, "vote_poll", { message_id: POLL_MSG_ID, answer: "1" })).result;
    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({
      voted: true,
      poll_message_id: POLL_MSG_ID,
      reply_message_id: REPLY_MSG_ID,
      channel: "general",
      question: "Pizza or Sushi?",
      choices: ["Pizza"],
      reactions: ["🍕"],
    });
    if (res.ok) expect((res.data as any).note).toContain("doesn't let bots cast official poll votes");
    expect(replies).toEqual([{ content: "🗳️ My vote: **Pizza**", allowedMentions: { parse: [], repliedUser: false } }]);
    expect(reactions).toEqual(["🍕"]);
  });

  test("votes by text (case-insensitive) or message link, without reacting when no emoji", async () => {
    const byText = makePollCtx();
    const textRes = (await runTool(byText.ctx, "vote_poll", { message_id: POLL_MSG_ID, answer: "sushi" })).result;
    expect(textRes.ok).toBe(true);
    if (textRes.ok) expect(textRes.data).toMatchObject({ choices: ["Sushi"], reactions: [] });
    expect(byText.replies[0]?.content).toBe("🗳️ My vote: **Sushi**");

    const byLink = makePollCtx();
    const link = `https://discord.com/channels/111111111111111111/${CHANNEL_ID}/${POLL_MSG_ID}`;
    const linkRes = (await runTool(byLink.ctx, "vote_poll", { message_id: link, answer: "Tacos" })).result;
    expect(linkRes.ok).toBe(true);
    expect(byLink.replies[0]?.content).toBe("🗳️ My vote: **Tacos**");
  });

  test("multi-select polls accept several answers; single-select polls reject them", async () => {
    const multi = makePollCtx();
    multi.pollMessage.poll.allowMultiselect = true;
    const multiRes = (
      await runTool(multi.ctx, "vote_poll", { message_id: POLL_MSG_ID, answers: ["Pizza", "3"] })
    ).result;
    expect(multiRes.ok).toBe(true);
    expect(multiRes.data).toMatchObject({ choices: ["Pizza", "Tacos"], reactions: ["🍕"] });
    expect(multi.replies[0]?.content).toBe("🗳️ My votes: **Pizza**, **Tacos**");

    const single = makePollCtx();
    const singleRes = (await runTool(single.ctx, "vote_poll", { message_id: POLL_MSG_ID, answers: ["Pizza", "Sushi"] })).result;
    expect(singleRes.ok).toBe(false);
    if (!singleRes.ok) expect(singleRes.error).toContain("only allows one answer");
    expect(single.replies).toHaveLength(0);
  });

  test("explains missing or unknown answers, ended polls, non-polls and bad ids", async () => {
    const base = makePollCtx();
    const noChoice = (await runTool(base.ctx, "vote_poll", { message_id: POLL_MSG_ID })).result;
    expect(noChoice.ok).toBe(false);
    if (!noChoice.ok) expect(noChoice.error).toBe("Pick an answer: 1) Pizza, 2) Sushi, 3) Tacos.");

    const wrong = (await runTool(base.ctx, "vote_poll", { message_id: POLL_MSG_ID, answer: "Burger" })).result;
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) {
      expect(wrong.error).toContain('"Burger" isn\'t one of the poll\'s answers.');
      expect(wrong.error).toContain("1) Pizza, 2) Sushi, 3) Tacos");
    }

    const expired = makePollCtx();
    expired.pollMessage.poll.expiresAt = new Date(Date.now() - 60_000);
    const ended = (await runTool(expired.ctx, "vote_poll", { message_id: POLL_MSG_ID, answer: "1" })).result;
    expect(ended.ok).toBe(false);
    if (!ended.ok) expect(ended.error).toContain("already ended");

    const finalized = makePollCtx();
    finalized.pollMessage.poll.resultsFinalized = true;
    const fin = (await runTool(finalized.ctx, "vote_poll", { message_id: POLL_MSG_ID, answer: "1" })).result;
    expect(fin.ok).toBe(false);
    if (!fin.ok) expect(fin.error).toContain("already ended");

    const notPoll = (await runTool(base.ctx, "vote_poll", { message_id: "1583000000000000005", answer: "1" })).result;
    expect(notPoll.ok).toBe(false);
    if (!notPoll.ok) expect(notPoll.error).toContain("isn't a poll");

    const unknownMsg = (await runTool(base.ctx, "vote_poll", { message_id: "1583000000000000999", answer: "1" })).result;
    expect(unknownMsg.ok).toBe(false);
    if (!unknownMsg.ok) expect(unknownMsg.error).toContain("No message with id 1583000000000000999 in #general");

    const badRef = (await runTool(base.ctx, "vote_poll", { message_id: "nope", answer: "1" })).result;
    expect(badRef.ok).toBe(false);
    if (!badRef.ok) expect(badRef.error).toContain("isn't a message id or a message link");
    expect(base.replies).toHaveLength(0);
  });

  test("is staff-only, read-only blocked, permission-checked, and reports reply failures", async () => {
    const ro = makePollCtx();
    const roRes = (await runTool(ro.ctx, "vote_poll", { message_id: POLL_MSG_ID, answer: "1" }, { readOnly: true })).result;
    expect(roRes.ok).toBe(false);
    if (!roRes.ok) expect(roRes.error).toMatch(/read-only check-up/);

    const regular = makePollCtx();
    (regular.ctx as any).isTrusted = false;
    const regRes = (await runTool(regular.ctx, "vote_poll", { message_id: POLL_MSG_ID, answer: "1" })).result;
    expect(regRes.ok).toBe(false);
    if (!regRes.ok) expect(regRes.error).toMatch(/Only the owner, trusted users, or server admins/);

    const actorNoPerm = makePollCtx({ actorCanSend: false });
    const actorRes = (await runTool(actorNoPerm.ctx, "vote_poll", { message_id: POLL_MSG_ID, answer: "1" })).result;
    expect(actorRes.ok).toBe(false);
    if (!actorRes.ok) expect(actorRes.error).toBe("You need the SendMessages permission to vote on polls there.");

    const botNoPerm = makePollCtx({ botCanSend: false });
    const botRes = (await runTool(botNoPerm.ctx, "vote_poll", { message_id: POLL_MSG_ID, answer: "1" })).result;
    expect(botRes.ok).toBe(false);
    if (!botRes.ok) expect(botRes.error).toBe("I need the SendMessages permission to vote on polls.");

    const failing = makePollCtx();
    failing.pollMessage.reply = async () => {
      throw new Error("Missing Permissions");
    };
    const failRes = (await runTool(failing.ctx, "vote_poll", { message_id: POLL_MSG_ID, answer: "1" })).result;
    expect(failRes.ok).toBe(false);
    if (!failRes.ok) expect(failRes.error).toBe("I couldn't post my vote: Missing Permissions");
  });
});

describe("read_messages poll details", () => {
  test("poll messages include a compact poll summary next to normal messages", async () => {
    const { ctx, pollMessage } = makePollCtx();
    const expectedEndsAt = pollMessage.poll.expiresAt.toISOString();
    const res = (await runTool(ctx, "read_messages", { limit: 10 })).result;
    expect(res.ok).toBe(true);
    const data = res.data as any;
    expect(data.messages).toHaveLength(2);
    const [normal, withPoll] = data.messages;
    expect(normal).not.toHaveProperty("poll");
    expect(normal.content).toBe("hello there");
    expect(withPoll.poll).toEqual({
      question: "Pizza or Sushi?",
      answers: [
        { n: 1, text: "Pizza", emoji: "🍕", votes: 3 },
        { n: 2, text: "Sushi", votes: 2 },
        { n: 3, text: "Tacos", votes: 0 },
      ],
      total_votes: 5,
      multiselect: false,
      ends_at: expectedEndsAt,
      ended: false,
    });
  });
});

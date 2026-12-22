import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSystemPrompt, type PromptInput } from "../src/agent/prompt.js";
import { runAgentTurn } from "../src/discord/router.js";
import { createLogger } from "../src/logger.js";
import {
  advanceMood,
  decayMood,
  defaultMood,
  detectMoodEvent,
  isFedUpWith,
  looksLikePrankNickname,
  type MoodState,
} from "../src/mood.js";
import { defaultGuildConfig, Store, type GuildConfig } from "../src/store.js";

const T0 = new Date("2026-12-20T20:00:00.000Z");
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
const afterMinutes = (date: Date, minutes: number) => new Date(Date.parse(date.toISOString()) + minutes * 60_000);

function say(
  mood: MoodState,
  text: string,
  opts: { speaker?: string; name?: string; nick?: string | null; now?: Date } = {},
) {
  return advanceMood(mood, {
    text,
    speakerId: opts.speaker ?? "u-a",
    speakerName: opts.name ?? "alice",
    botName: "M1",
    botNickname: opts.nick ?? null,
    now: opts.now ?? T0,
  });
}

describe("mood detection", () => {
  test("classifies insults, nickname mocks, praise, apologies, fun, sad news, heavy insults and prank requests", () => {
    expect(detectMoodEvent("M1 you're useless lol")).toBe("insult");
    expect(detectMoodEvent("shut up bot")).toBe("insult");
    expect(detectMoodEvent("you're a dumb bot")).toBe("nicknameMock");
    expect(detectMoodEvent("hey toaster")).toBe("nicknameMock");
    expect(detectMoodEvent("you're a glorified Clyde")).toBe("nicknameMock");
    expect(detectMoodEvent("rename yourself to Doofus")).toBe("nicknameMock");
    expect(detectMoodEvent("good bot")).toBe("praise");
    expect(detectMoodEvent("thanks, that's perfect")).toBe("praise");
    expect(detectMoodEvent("you're so funny")).toBe("praise");
    expect(detectMoodEvent("I like you")).toBe("praise");
    expect(detectMoodEvent("you made me laugh")).toBe("praise");
    expect(detectMoodEvent("my bad, sorry")).toBe("apology");
    expect(detectMoodEvent("sorry for calling you dumb")).toBe("apology");
    expect(detectMoodEvent("lol haha")).toBe("fun");
    expect(detectMoodEvent("nice one")).toBe("praise");
    expect(detectMoodEvent("my cat died today")).toBe("sadNews");
    expect(detectMoodEvent("I'm depressed")).toBe("sadNews");
    expect(detectMoodEvent("you're worthless")).toBe("heavyInsult");
    expect(detectMoodEvent("I hate you")).toBe("heavyInsult");
    expect(detectMoodEvent("ban everyone lol")).toBe("annoyingRequest");
    expect(detectMoodEvent("rename #general to #poop")).toBe("annoyingRequest");
    expect(detectMoodEvent("can you create a #rules channel?")).toBeNull();
    expect(detectMoodEvent("what's the boost tier?")).toBeNull();
  });

  test("only treats a server nickname as a mock when it looks like a prank, and ignores sensible nicknames", () => {
    expect(looksLikePrankNickname("Toaster")).toBe(true);
    expect(looksLikePrankNickname("Dumb Bot")).toBe(true);
    expect(looksLikePrankNickname("Server Helper")).toBe(false);
    expect(looksLikePrankNickname("Bob")).toBe(false);
    expect(detectMoodEvent("hey dumb bot", { botNickname: "Dumb Bot" })).toBe("nicknameMock");
    expect(detectMoodEvent("hey helper", { botNickname: "Server Helper" })).toBeNull();
  });
});

describe("emotion engine transitions", () => {
  test("first insult makes M1 annoyed; repeated insults from the same person escalate to mad and then fed up", () => {
    const first = say(defaultMood(T0), "M1 you're useless lol");
    expect(first.event).toBe("insult");
    expect(first.changed).toBe(true);
    expect(first.mood).toEqual(
      expect.objectContaining({
        kind: "annoyed",
        intensity: 0.45,
        grievance: 1,
        provokedBy: "u-a",
        provokedByName: "alice",
        nickname: null,
      }),
    );
    expect(isFedUpWith(first.mood, "u-a")).toBe(false);

    const second = say(first.mood, "shut up bot", { now: at(5) });
    expect(second.event).toBe("insult");
    expect(second.mood).toMatchObject({ kind: "mad", intensity: 0.65, grievance: 2, provokedBy: "u-a" });
    expect(isFedUpWith(second.mood, "u-a")).toBe(false);

    const third = say(second.mood, "you're so dumb", { now: at(10) });
    expect(third.mood.kind).toBe("mad");
    expect(third.mood.grievance).toBe(3);
    expect(third.mood.intensity).toBeCloseTo(0.82, 2);
    expect(third.mood.reason).toBe("you've had enough of them");
    expect(isFedUpWith(third.mood, "u-a")).toBe(true);
    expect(isFedUpWith(third.mood, "u-b")).toBe(false);

    const fourth = say(third.mood, "dumb bot", { now: at(15) });
    expect(fourth.event).toBe("nicknameMock");
    expect(fourth.mood).toMatchObject({ kind: "mad", grievance: 4 });
    expect(fourth.mood.intensity).toBeCloseTo(0.87, 2);
    expect(isFedUpWith(fourth.mood, "u-a")).toBe(true);
  });

  test("a bystander does not become the target and an apology from the target cools things down", () => {
    const first = say(defaultMood(T0), "shut up bot");
    const second = say(first.mood, "you're useless", { now: at(5) });
    expect(second.mood).toMatchObject({ kind: "mad", grievance: 2, provokedBy: "u-a" });

    const bystander = say(second.mood, "can you make a channel?", { speaker: "u-b", name: "bob", now: at(15) });
    expect(bystander.event).toBeNull();
    expect(bystander.mood.kind).toBe("mad");
    expect(bystander.mood.provokedBy).toBe("u-a");
    expect(bystander.mood.grievance).toBe(2);
    expect(isFedUpWith(bystander.mood, "u-b")).toBe(false);

    // Someone else apologising softens the room a little but does not clear the grudge.
    const apologyFromB = say(second.mood, "sorry about that", { speaker: "u-b", name: "bob", now: at(15) });
    expect(apologyFromB.event).toBe("apology");
    expect(apologyFromB.mood.kind).toBe("mad");
    expect(apologyFromB.mood.provokedBy).toBe("u-a");
    expect(apologyFromB.mood.grievance).toBe(2);
    expect(apologyFromB.mood.intensity).toBeLessThan(0.65);

    // The person who did it apologises: M1 lets it go and goes back to cocky.
    const apologyFromA = say(second.mood, "ok sorry, my bad", { now: at(15) });
    expect(apologyFromA.event).toBe("apology");
    expect(apologyFromA.mood).toMatchObject({
      kind: "cocky",
      intensity: 0.65,
      grievance: 0,
      provokedBy: null,
      provokedByName: null,
      lastProvokedAt: null,
    });
    expect(apologyFromA.mood.reason).toContain("apologized");
  });

  test("heavy insults hurt first (sad), then turn to mad and fed up if they keep going", () => {
    const hurt = say(defaultMood(T0), "you're worthless and nobody likes you");
    expect(hurt.event).toBe("heavyInsult");
    expect(hurt.mood).toMatchObject({
      kind: "sad",
      intensity: 0.6,
      grievance: 1,
      provokedBy: "u-a",
      reason: "someone said something that actually hurt your feelings",
    });
    expect(isFedUpWith(hurt.mood, "u-a")).toBe(false);

    const hurtAgain = say(hurt.mood, "I hate you", { now: at(5) });
    expect(hurtAgain.event).toBe("heavyInsult");
    expect(hurtAgain.mood).toMatchObject({ kind: "mad", intensity: 0.7, grievance: 2 });

    const hurtThird = say(hurtAgain.mood, "you're pathetic", { now: at(10) });
    expect(hurtThird.mood).toMatchObject({ kind: "mad", grievance: 3 });
    expect(hurtThird.mood.intensity).toBeCloseTo(0.82, 2);
    expect(isFedUpWith(hurtThird.mood, "u-a")).toBe(true);
  });

  test("praise and fun lift the mood, but a random 'lol' does not cheer up a mad M1", () => {
    const happy = say(defaultMood(T0), "good bot");
    expect(happy.event).toBe("praise");
    expect(happy.mood).toMatchObject({ kind: "happy", intensity: 0.65 });
    expect(happy.mood.reason).toContain("complimented you");

    const happier = say(happy.mood, "thanks, you're the best", { now: at(5) });
    expect(happier.mood.kind).toBe("happy");
    expect(happier.mood.intensity).toBeCloseTo(0.83, 2);

    const fun = say(defaultMood(T0), "lol");
    expect(fun.event).toBe("fun");
    expect(fun.mood).toMatchObject({ kind: "happy", intensity: 0.6 });

    const annoyed = say(defaultMood(T0), "shut up bot").mood;
    const cheered = say(annoyed, "good bot", { now: at(5) });
    expect(cheered.event).toBe("praise");
    expect(cheered.mood).toMatchObject({ kind: "happy", intensity: 0.6, grievance: 0, provokedBy: null });

    const mad = say(annoyed, "you're useless", { now: at(5) }).mood;
    expect(mad.kind).toBe("mad");
    const lolWhileMad = say(mad, "lol", { now: at(10) });
    expect(lolWhileMad.event).toBeNull();
    expect(lolWhileMad.mood.kind).toBe("mad");
    expect(lolWhileMad.changed).toBe(false);
  });

  test("sad news drops the attitude and clears any grudge", () => {
    const mad = say(say(defaultMood(T0), "shut up bot").mood, "you're useless", { now: at(5) }).mood;
    expect(mad.kind).toBe("mad");
    const sad = say(mad, "my cat died today", { speaker: "u-b", name: "bob", now: at(10) });
    expect(sad.event).toBe("sadNews");
    expect(sad.mood).toMatchObject({
      kind: "sad",
      intensity: 0.45,
      grievance: 0,
      provokedBy: null,
      provokedByName: null,
      lastProvokedAt: null,
    });
    expect(sad.mood.reason).toContain("subdued and gentle");
    expect(isFedUpWith(sad.mood, "u-a")).toBe(false);
  });

  test("decay fades moods back to cocky and lets old grudges go", () => {
    const mad = say(say(defaultMood(T0), "shut up bot").mood, "you're useless", { now: at(5) }).mood;
    // Third hit so the intensity is 0.82 and the grudge is active.
    const mad3 = say(mad, "you're so dumb", { now: at(10) }).mood;
    expect(isFedUpWith(mad3, "u-a")).toBe(true);

    const d31 = decayMood(mad3, afterMinutes(new Date(mad3.updatedAt), 31));
    expect(d31.kind).toBe("mad");
    expect(d31.intensity).toBeCloseTo(0.82 * 0.5 ** (31 / 30), 2);
    expect(d31.grievance).toBe(0);
    expect(d31.provokedBy).toBeNull();
    expect(d31.lastProvokedAt).toBeNull();
    expect(isFedUpWith(d31, "u-a")).toBe(false);

    const dReset = decayMood(mad3, afterMinutes(new Date(mad3.updatedAt), 120));
    expect(dReset).toEqual(
      expect.objectContaining({
        kind: "cocky",
        intensity: 0.65,
        reason: "feeling sharp, smug, and very good at your job",
        grievance: 0,
        provokedBy: null,
        provokedByName: null,
        lastProvokedAt: null,
      }),
    );

    const lowCocky: MoodState = { ...defaultMood(T0), intensity: 0.3 };
    const drifted = decayMood(lowCocky, afterMinutes(T0, 30));
    expect(drifted.kind).toBe("cocky");
    expect(drifted.intensity).toBeGreaterThan(0.3);
    expect(drifted.intensity).toBeLessThan(0.65);
    expect(decayMood(lowCocky, afterMinutes(T0, 90)).intensity).toBe(0.65);
  });
});

describe("nickname pranks", () => {
  test("remembers the first nickname seen, then gets annoyed when someone changes it to a prank name", () => {
    const first = say(defaultMood(T0), "hello", { nick: null });
    expect(first.event).toBeNull();
    expect(first.changed).toBe(true); // first observation of the nickname is persisted
    expect(first.mood.nickname).toBeNull();
    expect(first.mood.kind).toBe("cocky");

    const prank = say(first.mood, "hey", { nick: "Toaster", now: at(10) });
    expect(prank.event).toBe("nicknamePrank");
    expect(prank.mood).toMatchObject({ kind: "annoyed", intensity: 0.58, grievance: 1, nickname: "Toaster" });
    expect(prank.mood.reason).toContain('"Toaster"');
    expect(isFedUpWith(prank.mood, "u-a")).toBe(false);

    // Same nickname on the next message: no new provocation.
    const same = say(prank.mood, "what's up", { nick: "Toaster", now: at(20) });
    expect(same.event).toBeNull();
    expect(same.changed).toBe(false);
    expect(same.mood.kind).toBe("annoyed");
    expect(same.mood.grievance).toBe(1);
  });

  test("a sensible nickname change or first-time sensible nickname does not trigger a prank", () => {
    const fresh = say(defaultMood(T0), "hi", { nick: "Server Helper" });
    expect(fresh.event).toBeNull();
    expect(fresh.mood.kind).toBe("cocky");
    expect(fresh.mood.nickname).toBe("Server Helper");

    const renamed = say(fresh.mood, "hello", { nick: "Bob", now: at(10) });
    expect(renamed.event).toBeNull();
    expect(renamed.mood.nickname).toBe("Bob");
    expect(renamed.mood.kind).toBe("cocky");
  });

  test("third nickname prank by the same person pushes M1 over the edge", () => {
    let mood = say(defaultMood(T0), "hello", { nick: null }).mood;
    mood = say(mood, "hey", { nick: "Toaster", now: at(10) }).mood;
    mood = say(mood, "hey", { nick: "Dumb Bot", now: at(20) }).mood;
    expect(mood).toMatchObject({ kind: "mad", grievance: 2, nickname: "Dumb Bot" });
    mood = say(mood, "hey", { nick: "Clyde", now: at(30) }).mood;
    expect(mood).toMatchObject({ kind: "mad", grievance: 3, nickname: "Clyde" });
    expect(isFedUpWith(mood, "u-a")).toBe(true);
  });
});

const basePrompt: PromptInput = {
  botName: "M1",
  botId: "bot-1",
  guildName: "Test Server",
  channelName: "general",
  actorName: "alice",
  actorId: "u-a",
  isOwner: false,
  isTrusted: false,
  persona: "Be the helpful moderator.",
  notes: [],
  transcript: [],
  botPermissions: [],
};

function promptWithMood(mood: MoodState, actorId = "u-a", extra: Partial<PromptInput> = {}) {
  return buildSystemPrompt({ ...basePrompt, actorId, mood, now: T0, ...extra });
}

describe("mood prompt block", () => {
  test("renders the current mood and its guidance without em dashes", () => {
    const happy = promptWithMood({
      ...defaultMood(T0),
      kind: "happy",
      intensity: 0.7,
      reason: "someone complimented you and it put you in a good mood",
    });
    expect(happy).toContain("CURRENT MOOD");
    expect(happy).toContain("You feel pretty happy right now");
    expect(happy).toContain("warmer, more upbeat");
    expect(happy).not.toContain("\u2014");

    const sad = promptWithMood({
      ...defaultMood(T0),
      kind: "sad",
      intensity: 0.6,
      reason: "someone said something that actually hurt your feelings",
    });
    expect(sad).toContain("You feel pretty sad right now");
    expect(sad).toContain("quieter, less cocky, a bit deflated");
    expect(sad).toContain("Don't guilt-trip people");
    expect(sad).not.toContain("\u2014");

    const annoyed = promptWithMood({ ...defaultMood(T0), kind: "annoyed", intensity: 0.45, reason: "someone mouthed off at you" });
    expect(annoyed).toContain("You feel kind of annoyed right now");
    expect(annoyed).toContain("clipped, sarcastic, short fuse");
    expect(annoyed).not.toContain("This mood is mild");
    expect(annoyed).not.toContain("This mood is strong right now");

    const mildlyAnnoyed = promptWithMood({ ...defaultMood(T0), kind: "annoyed", intensity: 0.25, reason: "someone mouthed off at you" });
    expect(mildlyAnnoyed).toContain("You feel a little annoyed right now");
    expect(mildlyAnnoyed).toContain("This mood is mild: let it tint your wording rather than take over.");
  });

  test("allows 'fuck off' only toward the person who pushed M1 past the line, never a bystander", () => {
    const fedUp: MoodState = {
      ...defaultMood(T0),
      kind: "mad",
      intensity: 0.85,
      reason: "you've had enough of them",
      grievance: 3,
      provokedBy: "u-a",
      provokedByName: "alice",
      lastProvokedAt: T0.toISOString(),
    };
    const toAggressor = promptWithMood(fedUp, "u-a");
    expect(toAggressor).toContain("You feel really pissed off right now");
    expect(toAggressor).toContain("This mood is strong right now: let it show clearly in your word choice.");
    expect(toAggressor).toContain('tell them to "fuck off"');
    expect(toAggressor).toContain("go cold rather than arguing");
    expect(toAggressor).toContain("call ignore_message and post nothing");
    expect(toAggressor).toContain("still help if someone is genuinely in trouble or upset");
    expect(toAggressor).not.toContain("annoyed at someone else right now");

    const toBystander = promptWithMood(fedUp, "u-b");
    expect(toBystander).not.toContain('tell them to "fuck off"');
    expect(toBystander).not.toContain("call ignore_message and post nothing");
    expect(toBystander).toContain("annoyed at someone else right now");
    expect(toBystander).toContain("Don't take it out on them");

    const madNotFedUp: MoodState = { ...fedUp, intensity: 0.65, grievance: 2, reason: "they kept messing with you after you pushed back" };
    const early = promptWithMood(madNotFedUp, "u-a");
    expect(early).toContain("You feel pretty pissed off right now");
    expect(early).not.toContain('tell them to "fuck off"');
    expect(early).not.toContain("call ignore_message and post nothing");
  });

  test("mood block is hidden when the owner turns attitude off", () => {
    const fedUp: MoodState = {
      ...defaultMood(T0),
      kind: "mad",
      intensity: 0.85,
      reason: "you've had enough of them",
      grievance: 3,
      provokedBy: "u-a",
      provokedByName: "alice",
      lastProvokedAt: T0.toISOString(),
    };
    const off = promptWithMood(fedUp, "u-a", { attitude: false });
    expect(off).not.toContain("CURRENT MOOD");
    expect(off).not.toContain("fuck off");
    expect(off).not.toContain("ignore_message");
    expect(off).not.toContain("\u2014");
  });
});

describe("mood persistence and router wiring", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  test("default config starts cocky and mood persists in the guild file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "m1-mood-"));
    dirs.push(dir);
    const store = new Store(dir, createLogger("error"));
    await store.init();
    const cfg = await store.getConfig("g1");
    expect(cfg.mood.kind).toBe("cocky");
    expect(cfg.mood.intensity).toBe(0.65);

    const mad: MoodState = {
      ...cfg.mood,
      kind: "mad",
      intensity: 0.7,
      reason: "someone mouthed off at you",
      grievance: 2,
      provokedBy: "u-a",
      provokedByName: "alice",
      lastProvokedAt: new Date().toISOString(),
      nickname: null,
    };
    await store.patchConfig("g1", { mood: mad });
    await store.flush();
    const reopened = new Store(dir, createLogger("error"));
    await reopened.init();
    expect((await reopened.getConfig("g1")).mood).toMatchObject({ kind: "mad", intensity: 0.7, grievance: 2, provokedBy: "u-a" });
  });

  test("runAgentTurn updates and persists mood, feeds it to the prompt, and escalates with repeated abuse", async () => {
    let config: GuildConfig = defaultGuildConfig("g1");
    const systems: string[] = [];
    const store = {
      async listNotes() {
        return [];
      },
      async recentMessages() {
        return [];
      },
      async patchConfig(_guildId: string, patch: Partial<GuildConfig>) {
        config = { ...config, ...patch, updatedAt: new Date().toISOString() };
        return config;
      },
    };
    const llm = {
      model: "fake",
      async chat(req: { messages: Array<{ content: string | null }> }) {
        systems.push(String(req.messages[0]?.content ?? ""));
        return { content: "ok", toolCalls: [], model: "fake", finishReason: "stop" as const };
      },
    };
    const runtime = {
      client: { user: { id: "bot-1", username: "M1" } },
      llm,
      store,
      logger: createLogger("error"),
      ownerIds: new Set<string>(),
      config: { confirmTtlSeconds: 900 },
    };
    const makeInv = (authorId: string, authorName: string) => ({
      guild: { name: "Test Server", members: { me: { permissions: { toArray: () => [] }, nickname: null } } },
      guildId: "g1",
      channel: { name: "general" },
      channelId: "c1",
      member: null,
      authorId,
      authorName,
      config,
    });

    await runAgentTurn(runtime as never, makeInv("u-a", "alice") as never, "M1 you're useless lol");
    expect(config.mood.kind).toBe("annoyed");
    expect(config.mood.provokedBy).toBe("u-a");
    expect(systems[0]).toContain("CURRENT MOOD");
    expect(systems[0]).toContain("annoyed right now");
    expect(systems[0]).not.toContain('tell them to "fuck off"');

    await runAgentTurn(runtime as never, makeInv("u-a", "alice") as never, "shut up bot");
    expect(config.mood.kind).toBe("mad");
    expect(config.mood.grievance).toBe(2);
    expect(systems[1]).toContain("pissed off right now");
    expect(systems[1]).not.toContain('tell them to "fuck off"');

    await runAgentTurn(runtime as never, makeInv("u-a", "alice") as never, "you're so dumb");
    expect(config.mood.kind).toBe("mad");
    expect(config.mood.grievance).toBe(3);
    expect(systems[2]).toContain('tell them to "fuck off"');

    // A bystander gets normal M1, not the cold shoulder meant for the aggravator.
    await runAgentTurn(runtime as never, makeInv("u-b", "bob") as never, "can you make a channel?");
    expect(systems[3]).not.toContain('tell them to "fuck off"');
    expect(systems[3]).toContain("annoyed at someone else right now");
    expect(systems[3]).toContain("Don't take it out on them");
    expect(config.mood.provokedBy).toBe("u-a");

    // The person who did it apologises; M1 cools off.
    await runAgentTurn(runtime as never, makeInv("u-a", "alice") as never, "ok sorry, my bad");
    expect(config.mood.kind).toBe("cocky");
    expect(config.mood.grievance).toBe(0);
    expect(config.mood.provokedBy).toBeNull();
  });
});

import { shorten } from "./text.js";

/** Moods M1 can be in. "cocky" is the baseline/default personality. */
export const MOOD_KINDS = ["cocky", "happy", "annoyed", "mad", "sad"] as const;
export type MoodKind = (typeof MOOD_KINDS)[number];

export interface MoodState {
  kind: MoodKind;
  /** 0..1, how strongly M1 feels it right now. */
  intensity: number;
  /** Short system-authored explanation shown in the prompt. */
  reason: string;
  /** ISO time the mood last changed (used for decay). */
  updatedAt: string;
  /** Last server nickname observed for M1. undefined = never observed yet. */
  nickname?: string | null;
  /** Recent provocations by provokedBy in the current mood window. */
  grievance: number;
  /** User id/name currently provoking M1, if any. */
  provokedBy: string | null;
  provokedByName: string | null;
  lastProvokedAt: string | null;
}

export type MoodEventKind =
  | "praise"
  | "apology"
  | "fun"
  | "insult"
  | "nicknameMock"
  | "nicknamePrank"
  | "annoyingRequest"
  | "heavyInsult"
  | "sadNews";

export interface MoodAdvanceContext {
  /** The incoming message text. */
  text: string;
  speakerId: string;
  speakerName: string;
  botName: string;
  /** M1's current server nickname, if it has one. */
  botNickname?: string | null;
  now?: Date;
}

export interface MoodAdvanceResult {
  mood: MoodState;
  /** True when something worth persisting happened (event or nickname change). */
  changed: boolean;
  event: MoodEventKind | null;
}

const BASELINE_INTENSITY = 0.65;
const BASELINE_REASON = "feeling sharp, smug, and very good at your job";
/** After this long without a fresh provocation, M1 lets the grudge go. */
const GRIEVANCE_WINDOW_MS = 30 * 60_000;
/** Any non-baseline mood fades back to baseline after at most this long. */
const RESET_AFTER_MINUTES = 120;
/** Below this intensity a fading mood snaps back to baseline. */
const MIN_MOOD_INTENSITY = 0.22;
/** Third provocation from the same person within the window = "fuck off" territory. */
export const FED_UP_GRIEVANCE = 3;

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function isMoodKind(value: unknown): value is MoodKind {
  return typeof value === "string" && (MOOD_KINDS as readonly string[]).includes(value);
}

export function defaultMood(now: Date = new Date()): MoodState {
  return {
    kind: "cocky",
    intensity: BASELINE_INTENSITY,
    reason: BASELINE_REASON,
    updatedAt: now.toISOString(),
    grievance: 0,
    provokedBy: null,
    provokedByName: null,
    lastProvokedAt: null,
  };
}

/** Normalises saved/partial mood objects so old guild files and tests stay safe. */
export function normalizeMood(input: Partial<MoodState> | null | undefined, now: Date = new Date()): MoodState {
  const base = defaultMood(now);
  if (!input || typeof input !== "object") return base;
  const updatedMs = typeof input.updatedAt === "string" ? Date.parse(input.updatedAt) : NaN;
  const provokedMs = typeof input.lastProvokedAt === "string" ? Date.parse(input.lastProvokedAt) : NaN;
  return {
    kind: isMoodKind(input.kind) ? input.kind : base.kind,
    intensity:
      typeof input.intensity === "number" && Number.isFinite(input.intensity)
        ? round2(clamp01(input.intensity))
        : base.intensity,
    reason: typeof input.reason === "string" ? input.reason.slice(0, 160) : base.reason,
    updatedAt: Number.isFinite(updatedMs) ? (input.updatedAt as string) : base.updatedAt,
    ...(input.nickname !== undefined
      ? { nickname: typeof input.nickname === "string" ? cleanNickname(input.nickname) : null }
      : {}),
    grievance:
      typeof input.grievance === "number" && Number.isFinite(input.grievance)
        ? Math.max(0, Math.min(9, Math.round(input.grievance)))
        : 0,
    provokedBy: typeof input.provokedBy === "string" ? input.provokedBy : null,
    provokedByName: typeof input.provokedByName === "string" ? input.provokedByName : null,
    lastProvokedAt: Number.isFinite(provokedMs) ? (input.lastProvokedAt as string) : null,
  };
}

/** Trims control characters and length from a Discord nickname (stored value). */
function cleanNickname(nick: string | null | undefined): string | null {
  const s = (nick ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s ? s.slice(0, 64) : null;
}

/** Safe display form for prompt text. */
export function displayNickname(nick: string): string {
  return shorten(
    nick
      .replace(/[\u0000-\u001f\u007f"`]/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
    40,
  );
}

const PRANK_NICKNAME_RE =
  /\b(?:dumb|stupid|useless|trash|garbage|worst|bad|poop|poo|butt|fart|sus|clown|loser|noob|n00b|junk|broken|fake|toy|toaster|clyde|clanker|chatbot|chatgpt|gpt|siri|alexa|clippy|calculator|typewriter|bot)\b/i;

/** Whether a server nickname looks like a prank/insult rather than a sensible name. */
export function looksLikePrankNickname(nick: string | null | undefined): boolean {
  const s = cleanNickname(nick);
  return Boolean(s && PRANK_NICKNAME_RE.test(s));
}

/** Fades a mood toward baseline over time. Pure; never writes state. */
export function decayMood(input: MoodState | null | undefined, now: Date = new Date()): MoodState {
  const m = normalizeMood(input, now);
  const updatedMs = Date.parse(m.updatedAt);
  const minutes = Number.isFinite(updatedMs) ? Math.max(0, (now.getTime() - updatedMs) / 60_000) : 0;

  let next: MoodState = { ...m };
  // Let go of old grudges after the grievance window.
  if (next.provokedBy && next.lastProvokedAt) {
    const provokedMs = Date.parse(next.lastProvokedAt);
    if (!Number.isFinite(provokedMs) || now.getTime() - provokedMs > GRIEVANCE_WINDOW_MS) {
      next = { ...next, grievance: 0, provokedBy: null, provokedByName: null, lastProvokedAt: null };
    }
  }

  if (next.kind === "cocky") {
    if (minutes <= 0) return next;
    const t = Math.min(1, minutes / 60);
    return { ...next, intensity: round2(next.intensity + (BASELINE_INTENSITY - next.intensity) * t) };
  }

  const halfLifeMinutes = next.kind === "happy" ? 45 : next.kind === "sad" ? 40 : 30;
  const decayed = next.intensity * Math.pow(0.5, minutes / halfLifeMinutes);
  if (minutes >= RESET_AFTER_MINUTES || decayed < MIN_MOOD_INTENSITY) {
    return {
      ...defaultMood(now),
      ...(next.nickname !== undefined ? { nickname: next.nickname } : {}),
    };
  }
  return { ...next, intensity: round2(decayed) };
}

// ---------------------------------------------------------------------------
// Text signals
// ---------------------------------------------------------------------------

const SAD_NEWS_RE =
  /\b(?:died|passed away|funeral|grief|grieving|breakup|broke up|got dumped|got fired|laid off|lost my job|suicid\w*|kill myself|end my life|self[- ]?harm|cancer|hospice|miscarriage|evicted|depressed|rough day|bad day|feeling down|feel like (?:crap|shit)|i'?m sad|i am sad|not (?:okay|ok)|crying|my (?:cat|dog|pet|mom|dad|mother|father|parent|grandma|grandpa|grandmother|grandfather|brother|sister|friend|wife|husband|partner|son|daughter) (?:died|passed|is sick|is in the hospital|has cancer))\b/i;

const HEAVY_INSULT_RE =
  /\b(?:i hate you|nobody (?:likes|loves|cares about) you|no one (?:likes|loves|cares about) you|you'?re worthless|you are worthless|you'?re pathetic|you are pathetic|you'?re a mistake|you are a mistake|you'?re nothing|you are nothing|you'?re a waste|you are a waste|you should be (?:deleted|unplugged|turned off|shut down)|delete yourself|go die|kill yourself|kys|we'?re (?:deleting|replacing) you|i'?m (?:deleting|replacing|unplugging) you|you'?re getting (?:deleted|replaced|unplugged))\b/i;

const PRANK_REQUEST_RE =
  /\b(?:ban everyone|ban all(?: members)?|delete (?:the )?server|nuke (?:the )?server|delete all channels|rename\s+(?:the\s+)?#?[a-z0-9_-]+\s+to\s+#?(?:poop|poo|butt|fart|sus|amogus|among us|pee|boob|dick|penis|cum|sex|shit))\b/i;

const NICKNAME_MOCK_RE =
  /\b(?:clyde|toaster|clanker|glorified clyde|dumb bot|stupid bot|bad bot|useless bot|(?:you'?re|you are|ur)\s+(?:a\s+|an\s+)?(?:chatgpt|gpt|claude|gemini|siri|alexa|chatbot|toy|toy bot|glorified search engine))\b/i;

const RENAME_SELF_RE = /\b(?:rename yourself|change your name|call yourself)\b/i;

const INSULT_RE =
  /\b(?:(?:you'?re|you are|ur|youre|u r)\s+(?:so\s+|such\s+|actually\s+|literally\s+|fucking\s+|fcking\s+|really\s+|just\s+)?(?:a\s+|an\s+)?(?:dumb(?:ass)?|stupid|useless|trash|garbage|annoying|bad|terrible|the worst|worthless|pathetic|lame|weak|slow|braindead|brain dead|joke|clown|idiot|moron|loser|failure|disappointment|embarrassing|waste(?: of space)?)|shut up|shut it|stfu|nobody asked(?: you)?|no one asked(?: you)?|you suck|(?:dumb|stupid|useless|trash|garbage|worst|bad|lame)\s+(?:bot|ai|assistant|machine|thing)|(?:this|the)\s+(?:bot|ai|assistant)\s+(?:is\s+)?(?:so\s+|really\s+)?(?:dumb|stupid|useless|trash|garbage|annoying|terrible|the worst))\b/i;

const APOLOGY_RE = /\b(?:sorry|my bad|apologies|apologize|apologise|didn'?t mean (?:it|to)|didnt mean (?:it|to)|forgive me|my fault)\b/i;

const PRAISE_RE =
  /\b(?:thanks|thank you|thx|ty|good bot|great bot|best bot|nice job|good job|great job|well done|you'?re the best|you are the best|you rock|love you|love ya|i like you|you'?re awesome|you are awesome|you'?re amazing|you are amazing|you'?re great|you are great|you'?re (?:so |really |actually )?(?:funny|hilarious|cool|smart|clever|sweet|helpful|a legend|a goat|the goat)|you are (?:so |really |actually )?(?:funny|hilarious|cool|smart|clever|sweet|helpful|a legend|a goat|the goat)|you'?re too much|you are too much|good work|nice work|kudos|legend|goat|well played|that'?s my bot|proud of you|good m1|nice one|good one|perfect|brilliant|genius|you (?:made me|make me) laugh)\b/i;

const FUN_RE = /\b(?:lol|lmao|rofl|haha+|hehe+|let'?s go|woo+|yay|we did it|celebrate)\b|😂|🤣/i;

/** Classifies a message for mood purposes. Exported for tests. */
export function detectMoodEvent(
  text: string,
  opts: { botName?: string; botNickname?: string | null } = {},
): MoodEventKind | null {
  const t = (text ?? "").trim();
  if (!t) return null;
  const lower = t.toLowerCase();
  const botName = (opts.botName ?? "M1").trim();

  if (SAD_NEWS_RE.test(t)) return "sadNews";
  if (HEAVY_INSULT_RE.test(t)) return "heavyInsult";
  if (PRANK_REQUEST_RE.test(t)) return "annoyingRequest";

  const nick = cleanNickname(opts.botNickname);
  const nickIsPrank = Boolean(nick && nick.toLowerCase() !== botName.toLowerCase() && looksLikePrankNickname(nick));
  if (
    (nick && nickIsPrank && lower.includes(nick.toLowerCase())) ||
    NICKNAME_MOCK_RE.test(t) ||
    RENAME_SELF_RE.test(t)
  ) {
    return "nicknameMock";
  }
  if (INSULT_RE.test(t)) return "insult";
  if (APOLOGY_RE.test(t)) return "apology";
  if (PRAISE_RE.test(t)) return "praise";
  if (FUN_RE.test(t)) return "fun";
  return null;
}

// ---------------------------------------------------------------------------
// State transitions
// ---------------------------------------------------------------------------

function cleared() {
  return {
    grievance: 0,
    provokedBy: null,
    provokedByName: null,
    lastProvokedAt: null,
  };
}

function applyPraise(m: MoodState, ctx: MoodAdvanceContext, now: Date): MoodState | null {
  const stamp = now.toISOString();
  const fromAggravator = m.provokedBy !== null && m.provokedBy === ctx.speakerId;
  if (m.kind === "mad" || m.kind === "annoyed" || m.kind === "sad") {
    const relief = fromAggravator ? 0.35 : 0.18;
    const nextIntensity = round2(clamp01(m.intensity - relief));
    const grievance = fromAggravator ? Math.max(0, m.grievance - 1) : m.grievance;
    if (nextIntensity <= 0.3 && grievance === 0) {
      return {
        ...m,
        ...cleared(),
        kind: "happy",
        intensity: 0.6,
        reason: "a compliment cheered you up",
        updatedAt: stamp,
      };
    }
    return {
      ...m,
      ...(grievance === 0 ? cleared() : { grievance }),
      intensity: nextIntensity,
      reason: fromAggravator ? "they're being nice now, so you're softening a little" : m.reason,
      updatedAt: stamp,
    };
  }
  if (m.kind === "happy") {
    if (m.intensity >= 0.95) return null;
    return {
      ...m,
      intensity: Math.min(0.96, round2(m.intensity + 0.18)),
      reason: "you're in a good mood and people keep being nice",
      updatedAt: stamp,
    };
  }
  return {
    ...m,
    kind: "happy",
    intensity: 0.65,
    reason: "someone complimented you and it put you in a good mood",
    updatedAt: stamp,
  };
}

function applyApology(m: MoodState, ctx: MoodAdvanceContext, now: Date): MoodState | null {
  if (m.kind === "cocky" || m.kind === "happy") return null;
  const stamp = now.toISOString();
  const fromAggravator = m.provokedBy === null || m.provokedBy === ctx.speakerId;
  if (!fromAggravator) {
    return { ...m, intensity: round2(clamp01(m.intensity - 0.12)), updatedAt: stamp };
  }
  const nextIntensity = round2(clamp01(m.intensity - 0.55));
  if (nextIntensity <= 0.35) {
    return {
      ...m,
      ...cleared(),
      kind: "cocky",
      intensity: BASELINE_INTENSITY,
      reason: "they apologized, so you let it go",
      updatedAt: stamp,
    };
  }
  return {
    ...m,
    ...cleared(),
    intensity: nextIntensity,
    reason: "they apologized, so you're cooling off",
    updatedAt: stamp,
  };
}

function applyFun(m: MoodState, now: Date): MoodState | null {
  const stamp = now.toISOString();
  if (m.kind === "cocky") {
    return { ...m, kind: "happy", intensity: 0.6, reason: "you're having a bit of fun", updatedAt: stamp };
  }
  if (m.kind === "happy") {
    if (m.intensity >= 0.95) return null;
    return { ...m, intensity: Math.min(0.95, round2(m.intensity + 0.1)), updatedAt: stamp };
  }
  // Not every "lol" cheers up a mad or sad M1.
  return null;
}

function applySadNews(m: MoodState, now: Date): MoodState {
  const stamp = now.toISOString();
  const intensity = m.kind === "sad" ? Math.max(0.45, Math.min(0.7, m.intensity)) : 0.45;
  return {
    ...m,
    ...cleared(),
    kind: "sad",
    intensity,
    reason: "someone shared something sad, so you're subdued and gentle",
    updatedAt: stamp,
  };
}

function applyProvocation(
  m: MoodState,
  event: MoodEventKind,
  ctx: MoodAdvanceContext,
  now: Date,
  prankNickname: string | null,
): MoodState {
  const stamp = now.toISOString();
  const sameTarget = m.provokedBy === ctx.speakerId && m.grievance > 0;
  const grievance = sameTarget ? Math.min(9, m.grievance + 1) : 1;
  const base: MoodState = {
    ...m,
    grievance,
    provokedBy: ctx.speakerId,
    provokedByName: ctx.speakerName,
    lastProvokedAt: stamp,
    updatedAt: stamp,
  };

  if (event === "heavyInsult") {
    // A heavy insult from someone new (or while already down) hurts; repeated or while already mad, it's rage fuel.
    if (sameTarget || m.kind === "mad" || m.kind === "annoyed" || m.kind === "sad") {
      const intensity =
        grievance >= FED_UP_GRIEVANCE
          ? Math.min(1, round2(0.82 + 0.05 * (grievance - FED_UP_GRIEVANCE)))
          : 0.7;
      return {
        ...base,
        kind: "mad",
        intensity,
        reason: grievance >= FED_UP_GRIEVANCE ? "you've had enough of them" : "they actually hurt you, and now you're pissed",
      };
    }
    return {
      ...base,
      kind: "sad",
      intensity: 0.6,
      reason: "someone said something that actually hurt your feelings",
    };
  }

  if (grievance >= FED_UP_GRIEVANCE) {
    const intensity = Math.min(1, round2(0.82 + 0.05 * (grievance - FED_UP_GRIEVANCE)));
    return { ...base, kind: "mad", intensity, reason: "you've had enough of them" };
  }
  if (grievance >= 2) {
    return { ...base, kind: "mad", intensity: 0.65, reason: "they kept messing with you after you pushed back" };
  }

  // First provocation by this person.
  if (m.kind === "mad") {
    // Already mad at someone else; a new heckler just keeps you mad.
    return {
      ...base,
      kind: "mad",
      intensity: Math.max(0.62, round2(m.intensity - 0.1)),
      reason: "someone else is mouthing off at you now",
    };
  }
  if (m.kind === "sad") {
    return {
      ...base,
      kind: "annoyed",
      intensity: 0.52,
      reason: "someone picked on you while you were already feeling down",
    };
  }

  if (event === "nicknamePrank") {
    const safe = prankNickname ? displayNickname(prankNickname) : "";
    return {
      ...base,
      kind: "annoyed",
      intensity: 0.58,
      reason: safe
        ? `someone changed your server nickname to "${safe}"`
        : "someone messed with your nickname",
    };
  }
  if (event === "nicknameMock") {
    return { ...base, kind: "annoyed", intensity: 0.55, reason: "someone called you a nickname you didn't pick" };
  }
  if (event === "annoyingRequest") {
    return { ...base, kind: "annoyed", intensity: 0.42, reason: "someone asked you something dumb to mess with you" };
  }
  return { ...base, kind: "annoyed", intensity: 0.45, reason: "someone mouthed off at you" };
}

/** Pick the strongest signal when several things show up in one message. */
function pickEvent(prankNickname: string | null, textEvent: MoodEventKind | null): MoodEventKind | null {
  if (textEvent === "sadNews" || textEvent === "heavyInsult") return textEvent;
  if (prankNickname) return "nicknamePrank";
  return textEvent;
}

/**
 * Applies decay + the current message + any nickname change, returning the new mood.
 * Pure; the caller persists the result when `changed` is true.
 */
export function advanceMood(prev: MoodState | null | undefined, ctx: MoodAdvanceContext): MoodAdvanceResult {
  const now = ctx.now ?? new Date();
  const decayed = decayMood(prev, now);
  const currentNick = cleanNickname(ctx.botNickname);
  const botNameKey = ctx.botName.trim().toLowerCase();

  // External nickname change: only react when the new nickname looks like a prank and M1 saw the old one.
  let prankNickname: string | null = null;
  if (decayed.nickname !== undefined) {
    const prevKey = (decayed.nickname ?? "").trim().toLowerCase();
    const curKey = (currentNick ?? "").trim().toLowerCase();
    if (prevKey !== curKey && curKey && curKey !== botNameKey && looksLikePrankNickname(currentNick)) {
      prankNickname = currentNick;
    }
  }

  const textEvent = detectMoodEvent(ctx.text, { botName: ctx.botName, botNickname: currentNick });
  const event = pickEvent(prankNickname, textEvent);

  let next = decayed;
  let applied: MoodEventKind | null = null;
  if (event) {
    let updated: MoodState | null;
    if (event === "praise") updated = applyPraise(decayed, ctx, now);
    else if (event === "apology") updated = applyApology(decayed, ctx, now);
    else if (event === "fun") updated = applyFun(decayed, now);
    else if (event === "sadNews") updated = applySadNews(decayed, now);
    else updated = applyProvocation(decayed, event, ctx, now, prankNickname);
    if (updated) {
      next = updated;
      applied = event;
    }
  }

  // Remember the nickname we saw so we only react when it actually changes.
  const nextNick = currentNick ?? null;
  let nicknameChanged = false;
  if (next.nickname !== nextNick) {
    next = { ...next, nickname: nextNick };
    nicknameChanged = true;
  }

  return { mood: next, changed: applied !== null || nicknameChanged, event: applied };
}

/** True when the speaker has pushed M1 past the "fuck off" line. */
export function isFedUpWith(mood: MoodState, speakerId: string): boolean {
  return mood.kind === "mad" && mood.grievance >= FED_UP_GRIEVANCE && mood.provokedBy === speakerId;
}

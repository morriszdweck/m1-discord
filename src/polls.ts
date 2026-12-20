/**
 * Poll helpers: validation for creating native Discord polls, compact poll summaries for
 * read_messages, and answer matching for vote_poll.
 */

export interface PollOption {
  /** 1-based position in the poll (how people refer to answers: "1", "2", …). */
  index: number;
  /** Discord's answer id (usually the same as the 1-based position). */
  id: number;
  text: string;
  /** Unicode emoji or custom emoji mention, when the answer has one. */
  emoji: string | null;
  votes: number;
}

export interface PollAnswerLike {
  id?: number;
  text?: string | null;
  voteCount?: number;
  emoji?: unknown;
  _emoji?: unknown;
}

export interface PollLike {
  question?: { text?: string | null } | null;
  answers?: unknown;
  allowMultiselect?: boolean | null;
  expiresAt?: Date | null;
  expiresTimestamp?: number | null;
  resultsFinalized?: boolean;
}

export interface PollSummary {
  question: string;
  answers: Array<{ n: number; text: string; emoji?: string; votes: number }>;
  total_votes: number;
  multiselect: boolean;
  ends_at: string | null;
  ended: boolean;
}

function emojiText(answer: PollAnswerLike): string | null {
  const raw = answer.emoji ?? answer._emoji ?? null;
  if (!raw) return null;
  if (typeof raw === "string") return raw.trim() || null;
  const e = raw as { id?: string | null; name?: string | null; animated?: boolean; toString?: () => string };
  if (typeof e.toString === "function") {
    const str = String(e);
    if (str && str !== "[object Object]") return str;
  }
  if (e.id && e.name) return `<${e.animated ? "a" : ""}:${e.name}:${e.id}>`;
  return typeof e.name === "string" && e.name ? e.name : null;
}

function answerList(poll: PollLike): PollAnswerLike[] {
  const answers = poll.answers as { values?: () => Iterable<PollAnswerLike> } | PollAnswerLike[] | null | undefined;
  if (!answers) return [];
  if (Array.isArray(answers)) return answers.slice();
  if (typeof answers.values === "function") return [...answers.values()];
  return [];
}

/** Normalize a poll (discord.js Poll or test double) into an ordered answer list. */
export function pollOptions(poll: PollLike): PollOption[] {
  return answerList(poll)
    .slice()
    .sort((a, b) => Number(a.id ?? 0) - Number(b.id ?? 0))
    .map((answer, i) => ({
      index: i + 1,
      id: Number.isFinite(Number(answer.id)) ? Number(answer.id) : i + 1,
      text: String(answer.text ?? "").trim(),
      emoji: emojiText(answer),
      votes: typeof answer.voteCount === "number" ? answer.voteCount : 0,
    }));
}

/** Compact summary attached to poll messages in read_messages output. */
export function pollSummary(poll: PollLike, now: number = Date.now()): PollSummary {
  const options = pollOptions(poll);
  const endsAt =
    poll.expiresAt instanceof Date
      ? poll.expiresAt
      : typeof poll.expiresTimestamp === "number"
        ? new Date(poll.expiresTimestamp)
        : null;
  const ended = poll.resultsFinalized === true || (endsAt !== null && endsAt.getTime() <= now);
  const answers = options.map((o) => ({
    n: o.index,
    text: o.text,
    ...(o.emoji ? { emoji: o.emoji } : {}),
    votes: o.votes,
  }));
  return {
    question: String(poll.question?.text ?? "").trim(),
    answers,
    total_votes: answers.reduce((sum, a) => sum + a.votes, 0),
    multiselect: poll.allowMultiselect === true,
    ends_at: endsAt ? endsAt.toISOString() : null,
    ended,
  };
}

/** Validate a poll question (1–300 characters). */
export function validatePollQuestion(raw: unknown): string {
  const question = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!question) throw new Error("The poll needs a question.");
  if (question.length > 300) throw new Error("Poll questions can be at most 300 characters.");
  return question;
}

/** Validate poll answers: 2–10 unique non-empty options, each 1–55 characters. */
export function validatePollAnswers(raw: unknown): string[] {
  const list = Array.isArray(raw)
    ? raw.map((v) => String(v ?? "").replace(/\s+/g, " ").trim()).filter((v) => v.length > 0)
    : [];
  if (list.length < 2) throw new Error("A poll needs at least two answers.");
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const answer of list) {
    if (answer.length > 55) {
      throw new Error(`Answer "${answer.slice(0, 30)}…" is too long — poll answers can be at most 55 characters.`);
    }
    const key = answer.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(answer);
  }
  if (unique.length < 2) throw new Error("A poll needs at least two different answers.");
  if (unique.length > 10) throw new Error("A poll can have at most 10 answers.");
  return unique;
}

/** Accept a message id or a Discord message link and return the message id. */
export function parsePollMessageRef(raw: string): string {
  const text = raw.trim();
  if (/^\d{15,25}$/.test(text)) return text;
  const match = /\/channels\/\d{15,25}\/\d{15,25}\/(\d{15,25})/.exec(text);
  if (match?.[1]) return match[1];
  throw new Error(`"${raw}" isn't a message id or a message link.`);
}

/** Collect requested answers from the `answer` and `answers` tool arguments. */
export function requestedAnswers(answer: unknown, answers: unknown): string[] {
  const out: string[] = [];
  if (typeof answer === "string" && answer.trim()) out.push(answer.trim());
  if (Array.isArray(answers)) {
    for (const a of answers) if (typeof a === "string" && a.trim()) out.push(a.trim());
  } else if (typeof answers === "string" && answers.trim()) {
    out.push(answers.trim());
  }
  return out;
}

function menu(options: PollOption[]): string {
  return options.map((o) => `${o.index}) ${o.text}`).join(", ");
}

function findOption(options: PollOption[], token: string): PollOption | null {
  if (/^\d+$/.test(token)) {
    const num = Number.parseInt(token, 10);
    const byIndex = options.find((o) => o.index === num) ?? options.find((o) => o.id === num);
    if (byIndex) return byIndex;
  }
  const lower = token.toLowerCase();
  const exact = options.find((o) => o.text.toLowerCase() === lower);
  if (exact) return exact;
  const partial = options.filter((o) => {
    const text = o.text.toLowerCase();
    return text.length > 0 && (text.includes(lower) || lower.includes(text));
  });
  if (partial.length === 1) return partial[0] ?? null;
  if (partial.length > 1) {
    throw new Error(`"${token}" matches several answers (${partial.map((o) => o.text).join(", ")}) — be more specific.`);
  }
  return null;
}

/** Match requested answer texts/numbers to poll options; enforces single vs multi-select. */
export function resolvePollChoices(options: PollOption[], requested: string[], allowMultiselect: boolean): PollOption[] {
  if (options.length === 0) throw new Error("That poll has no answers to vote for.");
  if (requested.length === 0) throw new Error(`Pick an answer: ${menu(options)}.`);
  const picked: PollOption[] = [];
  for (const token of requested) {
    const found = findOption(options, token);
    if (!found) throw new Error(`"${token}" isn't one of the poll's answers. Options: ${menu(options)}.`);
    if (!picked.includes(found)) picked.push(found);
  }
  if (picked.length === 0) throw new Error(`Pick an answer: ${menu(options)}.`);
  if (picked.length > 1 && !allowMultiselect) {
    throw new Error("That poll only allows one answer — pick a single option.");
  }
  return picked;
}

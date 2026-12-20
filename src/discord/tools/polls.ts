import { PermissionFlagsBits } from "discord.js";
import { BOOL, INT, STR, STR_ARR, objectSchema } from "../../agent/schema.js";
import {
  parsePollMessageRef,
  pollOptions,
  requestedAnswers,
  resolvePollChoices,
  validatePollAnswers,
  validatePollQuestion,
  type PollOption,
} from "../../polls.js";
import { canActorView, ensureActorPermissions, ensureBotPermissions, requireGuild } from "../guards.js";
import { fetchMessage, textChannel } from "./messages.js";
import { ToolError, type ToolDef } from "./types.js";

function errorText(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.length > 220 ? `${msg.slice(0, 219)}…` : msg;
}

export const pollTools: ToolDef[] = [
  {
    name: "create_poll",
    description:
      "Start a native Discord poll in a channel: question plus 2–10 answer options, open for duration_hours (default 24, max 768 = 32 days), optionally multi-select. Members vote with Discord's own poll UI. Staff-only; needs Send Messages in the channel.",
    schema: objectSchema(
      {
        question: STR("Poll question (1–300 characters).", { maxLength: 300 }),
        answers: STR_ARR("2–10 answer options (each 1–55 characters)."),
        duration_hours: INT("How long the poll stays open, 1–768 hours (default 24).", { minimum: 1, maximum: 768 }),
        allow_multiselect: BOOL("Let members vote for more than one answer (default false)."),
        channel: STR("Channel name or id. Defaults to the current channel."),
      },
      ["question", "answers"],
    ),
    write: true,
    execute: async (ctx, args) => {
      const channel = textChannel(ctx, args.channel ? String(args.channel) : undefined);
      ensureBotPermissions(
        requireGuild(ctx),
        channel,
        [PermissionFlagsBits.SendMessages, PermissionFlagsBits.ViewChannel],
        "post polls",
      );
      ensureActorPermissions(ctx, channel, [PermissionFlagsBits.SendMessages], "post polls there");

      let question: string;
      let answers: string[];
      try {
        question = validatePollQuestion(args.question);
        answers = validatePollAnswers(args.answers);
      } catch (err) {
        throw new ToolError(errorText(err));
      }
      const hours = typeof args.duration_hours === "number" ? Math.max(1, Math.min(768, Math.floor(args.duration_hours))) : 24;
      const multi = args.allow_multiselect === true;

      let sent: { id: string; poll?: { expiresAt?: Date | null } | null };
      try {
        sent = await channel.send({
          poll: {
            question: { text: question },
            answers: answers.map((text) => ({ text })),
            duration: hours,
            allowMultiselect: multi,
          },
          allowedMentions: { parse: [] },
        });
      } catch (err) {
        throw new ToolError(`Discord wouldn't let me post the poll: ${errorText(err)}`);
      }
      const expires = sent.poll?.expiresAt ?? new Date(Date.now() + hours * 3_600_000);
      return {
        posted: true,
        message_id: sent.id,
        channel_id: channel.id,
        channel: channel.name ?? "DM",
        question,
        answers,
        duration_hours: hours,
        allow_multiselect: multi,
        expires_at: expires.toISOString(),
      };
    },
  },
  {
    name: "vote_poll",
    description:
      "Vote on an existing Discord poll as M1: reads the poll message, picks your answer(s) by text or 1-based number, and replies to the poll message with M1's vote (plus the answer's emoji reaction when it has one). Discord doesn't let bots cast official poll votes, so the vote is a visible reply. Staff-only; poll must still be open. Get the poll's message_id from read_messages (poll messages include a `poll` summary).",
    schema: objectSchema(
      {
        message_id: STR("Message id (or message link) of the poll."),
        answer: STR("Answer text or 1-based number to vote for. Omit when passing `answers`."),
        answers: STR_ARR("Several answers for a multi-select poll (texts or 1-based numbers)."),
        channel: STR("Channel name or id where the poll is. Defaults to the current channel."),
      },
      ["message_id"],
    ),
    write: true,
    execute: async (ctx, args) => {
      const channel = textChannel(ctx, args.channel ? String(args.channel) : undefined);
      const guild = requireGuild(ctx);
      if (!canActorView(ctx, channel)) throw new ToolError(`You don't have access to #${channel.name}.`);
      ensureBotPermissions(
        guild,
        channel,
        [PermissionFlagsBits.SendMessages, PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory],
        "vote on polls",
      );
      ensureActorPermissions(ctx, channel, [PermissionFlagsBits.SendMessages], "vote on polls there");

      let messageId: string;
      try {
        messageId = parsePollMessageRef(String(args.message_id));
      } catch (err) {
        throw new ToolError(errorText(err));
      }
      const pollMessage = await fetchMessage(channel, messageId);
      const poll = pollMessage.poll;
      if (!poll) throw new ToolError("That message isn't a poll. Point me at the poll message's id (read_messages shows polls).");
      const expiresAt = poll.expiresAt instanceof Date ? poll.expiresAt : null;
      if (poll.resultsFinalized || (expiresAt !== null && expiresAt.getTime() <= Date.now())) {
        throw new ToolError("That poll has already ended — I can't vote in it anymore.");
      }

      let choices: PollOption[];
      try {
        const options = pollOptions(poll);
        choices = resolvePollChoices(options, requestedAnswers(args.answer, args.answers), poll.allowMultiselect === true);
      } catch (err) {
        throw new ToolError(errorText(err));
      }

      const label = choices.length > 1 ? "My votes" : "My vote";
      const content = `🗳️ ${label}: ${choices.map((c) => `**${c.text}**`).join(", ")}`;
      let reply: { id: string };
      try {
        reply = await pollMessage.reply({ content, allowedMentions: { parse: [], repliedUser: false } });
      } catch (err) {
        throw new ToolError(`I couldn't post my vote: ${errorText(err)}`);
      }

      const reacted: string[] = [];
      for (const choice of choices) {
        if (!choice.emoji) continue;
        try {
          await pollMessage.react(choice.emoji);
          reacted.push(choice.emoji);
        } catch {
          /* reaction is best-effort (custom emoji may not be usable here) */
        }
      }

      return {
        voted: true,
        poll_message_id: pollMessage.id,
        reply_message_id: reply.id,
        channel: channel.name ?? "DM",
        question: String(poll.question?.text ?? "").trim(),
        choices: choices.map((c) => c.text),
        reactions: reacted,
        note:
          "Discord doesn't let bots cast official poll votes, so my vote is posted as a reply to the poll message" +
          (reacted.length > 0 ? " plus an emoji reaction on the poll." : "."),
      };
    },
  },
];

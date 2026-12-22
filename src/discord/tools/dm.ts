import { objectSchema, STR } from "../../agent/schema.js";
import { chunkMessage, sanitizeOutgoing } from "../../text.js";
import { requireGuild } from "../guards.js";
import { resolveMember } from "../resolve.js";
import { ToolError, type ToolDef } from "./types.js";

export const dmTools: ToolDef[] = [
  {
    name: "send_dm",
    description:
      "Send a direct message to a server member from M1's own account. Staff only. Non-owner staff have a per-person cooldown (bot-wide) and an hourly requester cap; the owner is exempt from all DM limits. Never use for spam, mass messaging or harassment.",
    schema: objectSchema(
      {
        member: STR("Member name, id, or @mention."),
        message: STR("Message text to send (max 1500 characters; longer text is split into up to 2 messages).", {
          maxLength: 1500,
        }),
      },
      ["member", "message"],
    ),
    write: true,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const message = String(args.message).trim();
      if (!message) throw new ToolError("Message cannot be empty.");

      const target = await resolveMember(guild, String(args.member));
      if (target.user.bot) throw new ToolError("I can't DM bots.");
      if (target.id === ctx.client.user.id) throw new ToolError("I can't DM myself.");
      if (target.id === ctx.userId) throw new ToolError("I can't DM you — you're right here.");

      const ownerExempt = ctx.isOwner;
      if (!ownerExempt) {
        const verdict = ctx.dmThrottle.check(ctx.userId, target.id);
        if (!verdict.ok) throw new ToolError(verdict.reason);
      }

      const chunks = chunkMessage(sanitizeOutgoing(message), 1_500).slice(0, 2);
      let lastId = "";
      try {
        for (const content of chunks) {
          const sent = await target.send({ content, allowedMentions: { parse: [] } });
          lastId = sent.id;
        }
      } catch (err) {
        throw new ToolError(
          `I couldn't DM ${target.user.username} — they may have DMs from server members turned off (${(err as Error).message.slice(0, 100)}).`,
        );
      }
      // Owner sends bypass the limits and are not recorded, so they never put a target on
      // cooldown for staff or count toward anyone's hourly cap.
      if (!ownerExempt) ctx.dmThrottle.record(ctx.userId, target.id);
      ctx.logger.info("dm sent", {
        guildId: ctx.guildId,
        from: ctx.userId,
        to: target.id,
        messages: chunks.length,
        owner_exempt: ownerExempt,
      });
      const result = {
        sent: true,
        to: target.user.username,
        to_id: target.id,
        messages: chunks.length,
        message_id: lastId,
      };
      if (ownerExempt) return { ...result, owner_exempt: true, dm_limits: "exempt (owner)" };
      return {
        ...result,
        requester_dms_left_this_hour: ctx.dmThrottle.remainingForRequester(ctx.userId),
        cooldown_minutes: Math.round(ctx.dmThrottle.cooldownMs / 60_000),
      };
    },
  },
];

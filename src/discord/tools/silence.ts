import { STR, objectSchema } from "../../agent/schema.js";
import type { ToolDef } from "./types.js";

export const silenceTools: ToolDef[] = [
  {
    name: "ignore_message",
    description:
      "Choose not to reply to the current message. Ends your turn silently: no message is posted in the channel. Use it when someone keeps pestering or abusing you and you've decided they don't deserve a reaction (for example once you're fed up). Never use it for a first jab or a one-off joke, normal questions, staff requests, or someone who is confused or needs help. You can call it instead of arguing, or after you've already told them off.",
    schema: objectSchema(
      {
        reason: STR("Optional short private note on why you're ignoring this one (not posted).", { maxLength: 120 }),
      },
      [],
    ),
    silent: true,
    execute: async (ctx, args) => {
      const reason = typeof args.reason === "string" ? args.reason.trim().slice(0, 120) : "";
      return {
        ignored: true,
        silent: true,
        user: ctx.userName,
        user_id: ctx.userId,
        ...(reason ? { reason } : {}),
        note: "No reply will be posted. End the turn here.",
      };
    },
  },
];

import { STR, objectSchema } from "../../agent/schema.js";
import { requireGuild } from "../guards.js";
import { resolveUserId } from "../resolve.js";
import { ToolError, type ToolDef } from "./types.js";

export const noteTools: ToolDef[] = [
  {
    name: "remember",
    description:
      "Save a durable note so you remember it later: server conventions, decisions, member preferences, ongoing work.",
    schema: objectSchema(
      {
        text: STR("What to remember. Be specific and self-contained.", { maxLength: 2000 }),
        scope: STR("guild (server-wide), channel (this channel), or user (one member).", {
          enum: ["guild", "channel", "user"],
        }),
        key: STR("Short label to find it later, e.g. 'mod-policy' (optional)."),
        user_id: STR("Required when scope=user: member id or mention."),
      },
      ["text"],
    ),
    write: true,
    execute: async (ctx, args) => {
      requireGuild(ctx);
      const scope = (args.scope ? String(args.scope) : "guild") as "guild" | "channel" | "user";
      if (scope === "user" && !args.user_id) throw new ToolError("scope=user needs user_id.");
      const note = await ctx.store.addNote(ctx.guildId, {
        scope,
        channelId: scope === "channel" ? ctx.channelId : undefined,
        userId: scope === "user" ? resolveUserId(String(args.user_id)) : undefined,
        key: args.key ? String(args.key) : undefined,
        text: String(args.text),
        authorId: ctx.userId,
      });
      return { saved: true, id: note.id, scope, key: note.key ?? null };
    },
  },
  {
    name: "recall",
    description: "Search your saved notes for this server. Omit the query to list recent notes.",
    schema: objectSchema({
      query: STR("Text or key to search for (optional)."),
    }),
    staffOnly: true,
    execute: async (ctx, args) => {
      requireGuild(ctx);
      const all = await ctx.store.listNotes(ctx.guildId);
      const query = typeof args.query === "string" ? args.query.toLowerCase().trim() : "";
      const matches = (query
        ? all.filter(
            (n) =>
              n.text.toLowerCase().includes(query) ||
              (n.key ?? "").toLowerCase().includes(query),
          )
        : all
      ).slice(0, 25);
      return {
        count: matches.length,
        notes: matches.map((n) => ({
          id: n.id,
          scope: n.scope,
          key: n.key ?? null,
          text: n.text,
          created_at: n.createdAt,
        })),
      };
    },
  },
  {
    name: "forget",
    description: "Delete one of your saved notes by id.",
    schema: objectSchema({ note_id: STR("Note id from recall.") }, ["note_id"]),
    write: true,
    execute: async (ctx, args) => {
      requireGuild(ctx);
      const ok = await ctx.store.forgetNote(ctx.guildId, String(args.note_id));
      if (!ok) throw new ToolError(`No note with id ${args.note_id}.`);
      return { forgotten: String(args.note_id) };
    },
  },
];

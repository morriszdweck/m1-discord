import { ChannelType, PermissionFlagsBits, type Message } from "discord.js";
import { BOOL, INT, STR, objectSchema } from "../../agent/schema.js";
import { canActorView, ensureActorPermissions, ensureBotPermissions, requireGuild } from "../guards.js";
import { resolveChannel } from "../resolve.js";
import { chunkMessage, shorten } from "../../text.js";
import { pollSummary } from "../../polls.js";
import { ToolError, type ToolContext, type ToolDef } from "./types.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
export function textChannel(ctx: ToolContext, ref?: string): any {
  if (!ref && !ctx.guild) {
    if (!ctx.channel.isTextBased()) throw new ToolError("This channel cannot hold messages.");
    return ctx.channel as any;
  }
  const guild = requireGuild(ctx);
  const channel = resolveChannel(guild, ref ?? ctx.channelId);
  if (!channel.isTextBased()) throw new ToolError(`#${channel.name} is not a text channel.`);
  return channel as any;
}

export async function fetchMessage(channel: any, id: string): Promise<Message> {
  try {
    return await channel.messages.fetch(id);
  } catch {
    throw new ToolError(`No message with id ${id} in #${channel.name ?? "this channel"}.`);
  }
}

export const messageTools: ToolDef[] = [
  {
    name: "read_messages",
    description: "Read recent messages from a channel (newest last). Useful before replying or summarising.",
    schema: objectSchema(
      {
        channel: STR("Channel name or id. Defaults to the current channel."),
        limit: INT("How many messages, 1-50 (default 15).", { minimum: 1, maximum: 50 }),
        before_id: STR("Only messages before this message id (optional)."),
      },
      [],
    ),
    execute: async (ctx, args) => {
      const channel = textChannel(ctx, args.channel ? String(args.channel) : undefined);
      if (ctx.guild) {
        if (!canActorView(ctx, channel)) throw new ToolError(`You don't have access to #${channel.name}.`);
        ensureActorPermissions(ctx, channel, [PermissionFlagsBits.ReadMessageHistory], "read message history there");
      }
      const fetched = await channel.messages.fetch({
        limit: Number(args.limit ?? 15),
        before: args.before_id ? String(args.before_id) : undefined,
      });
      const messages = [...fetched.values()]
        .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
        .map((m: Message) => ({
          id: m.id,
          author: m.author.username,
          author_id: m.author.id,
          bot: m.author.bot,
          content: shorten(m.content, 700),
          created_at: m.createdAt.toISOString(),
          attachments: m.attachments.size,
          pinned: m.pinned,
          ...(m.poll ? { poll: pollSummary(m.poll) } : {}),
        }));
      return { channel: channel.name ?? "DM", count: messages.length, messages };
    },
  },
  {
    name: "send_message",
    description: "Send a message to a channel. Long text is split across up to five messages.",
    schema: objectSchema(
      {
        channel: STR("Channel name or id. Defaults to the current channel."),
        content: STR("Message text (Discord markdown)."),
        reply_to_id: STR("Message id to reply to (optional)."),
      },
      ["content"],
    ),
    write: true,
    execute: async (ctx, args) => {
      const channel = textChannel(ctx, args.channel ? String(args.channel) : undefined);
      ensureBotPermissions(requireGuild(ctx), channel, [PermissionFlagsBits.SendMessages, PermissionFlagsBits.ViewChannel], "send messages");
      ensureActorPermissions(ctx, channel, [PermissionFlagsBits.SendMessages], "send messages there");
      const chunks = chunkMessage(String(args.content));
      if (chunks.length === 0) throw new ToolError("Nothing to send.");
      const sent: string[] = [];
      for (const [index, chunk] of chunks.entries()) {
        const message =
          index === 0 && args.reply_to_id
            ? await fetchMessage(channel, String(args.reply_to_id)).then((m) =>
                m.reply({ content: chunk, allowedMentions: { parse: [], repliedUser: false } }),
              )
            : await channel.send({ content: chunk, allowedMentions: { parse: [] } });
        sent.push(message.id);
      }
      return { sent: sent.length, message_ids: sent, channel: channel.name ?? "DM" };
    },
  },
  {
    name: "edit_message",
    description: "Edit one of my own messages.",
    schema: objectSchema(
      { message_id: STR("Message id."), content: STR("New text."), channel: STR("Channel name or id (optional).") },
      ["message_id", "content"],
    ),
    write: true,
    execute: async (ctx, args) => {
      const channel = textChannel(ctx, args.channel ? String(args.channel) : undefined);
      ensureActorPermissions(ctx, channel, [PermissionFlagsBits.SendMessages], "edit messages there");
      const message = await fetchMessage(channel, String(args.message_id));
      if (message.author.id !== ctx.client.user.id) throw new ToolError("I can only edit my own messages.");
      const content = String(args.content);
      if (content.length > 2_000) throw new ToolError("Discord messages are limited to 2000 characters.");
      await message.edit({ content, allowedMentions: { parse: [] } });
      return { edited: message.id };
    },
  },
  {
    name: "delete_message",
    description: "Delete one message. Destructive: requires confirmation.",
    schema: objectSchema(
      { message_id: STR("Message id."), channel: STR("Channel name or id (optional).") },
      ["message_id"],
    ),
    write: true,
    destructive: true,
    execute: async (ctx, args) => {
      const channel = textChannel(ctx, args.channel ? String(args.channel) : undefined);
      const message = await fetchMessage(channel, String(args.message_id));
      if (message.author.id !== ctx.client.user.id) {
        ensureBotPermissions(requireGuild(ctx), channel, [PermissionFlagsBits.ManageMessages], "delete other people's messages");
        ensureActorPermissions(ctx, channel, [PermissionFlagsBits.ManageMessages], "delete other people's messages");
      }
      await message.delete();
      return { deleted: message.id, author: message.author.username };
    },
  },
  {
    name: "pin_message",
    description: "Pin a message in a channel.",
    schema: objectSchema(
      { message_id: STR("Message id."), channel: STR("Channel name or id (optional).") },
      ["message_id"],
    ),
    write: true,
    requires: PermissionFlagsBits.ManageMessages,
    execute: async (ctx, args) => {
      const channel = textChannel(ctx, args.channel ? String(args.channel) : undefined);
      ensureBotPermissions(requireGuild(ctx), channel, [PermissionFlagsBits.ManageMessages], "pin messages");
      ensureActorPermissions(ctx, channel, [PermissionFlagsBits.ManageMessages], "pin messages");
      const message = await fetchMessage(channel, String(args.message_id));
      await message.pin(`Pinned by ${ctx.userName} via M1`);
      return { pinned: message.id };
    },
  },
  {
    name: "unpin_message",
    description: "Unpin a message.",
    schema: objectSchema(
      { message_id: STR("Message id."), channel: STR("Channel name or id (optional).") },
      ["message_id"],
    ),
    write: true,
    requires: PermissionFlagsBits.ManageMessages,
    execute: async (ctx, args) => {
      const channel = textChannel(ctx, args.channel ? String(args.channel) : undefined);
      ensureBotPermissions(requireGuild(ctx), channel, [PermissionFlagsBits.ManageMessages], "unpin messages");
      ensureActorPermissions(ctx, channel, [PermissionFlagsBits.ManageMessages], "unpin messages");
      const message = await fetchMessage(channel, String(args.message_id));
      await message.unpin(`Unpinned by ${ctx.userName} via M1`);
      return { unpinned: message.id };
    },
  },
  {
    name: "purge_messages",
    description: "Bulk-delete recent messages in a channel. Destructive: requires confirmation.",
    schema: objectSchema(
      {
        channel: STR("Channel name or id. Defaults to the current channel."),
        count: INT("How many recent messages to delete, 1-100.", { minimum: 1, maximum: 100 }),
      },
      ["count"],
    ),
    write: true,
    destructive: true,
    requires: PermissionFlagsBits.ManageMessages,
    execute: async (ctx, args) => {
      const channel = textChannel(ctx, args.channel ? String(args.channel) : undefined);
      ensureBotPermissions(requireGuild(ctx), channel, [PermissionFlagsBits.ManageMessages], "delete messages");
      ensureActorPermissions(ctx, channel, [PermissionFlagsBits.ManageMessages], "delete messages");
      const deleted = await channel.bulkDelete(Number(args.count), true);
      return { deleted: deleted.size, channel: channel.name };
    },
  },
  {
    name: "create_thread",
    description: "Start a public thread, either from a message or as a standalone thread in a text channel.",
    schema: objectSchema(
      {
        channel: STR("Channel name or id. Defaults to the current channel."),
        name: STR("Thread name."),
        message_id: STR("Create the thread from this message (optional)."),
        auto_archive_minutes: INT("Auto-archive after 60, 1440, 4320, or 10080 minutes.", {
          enum: [60, 1440, 4320, 10080],
        }),
      },
      ["name"],
    ),
    write: true,
    execute: async (ctx, args) => {
      const channel = textChannel(ctx, args.channel ? String(args.channel) : undefined);
      ensureBotPermissions(requireGuild(ctx), channel, [PermissionFlagsBits.CreatePublicThreads, PermissionFlagsBits.SendMessagesInThreads], "create threads");
      ensureActorPermissions(ctx, channel, [PermissionFlagsBits.CreatePublicThreads], "create threads");
      const autoArchiveDuration = (Number(args.auto_archive_minutes ?? 1440) as 60 | 1440 | 4320 | 10080);
      if (args.message_id) {
        const message = await fetchMessage(channel, String(args.message_id));
        const thread = await message.startThread({ name: String(args.name), autoArchiveDuration });
        return { thread_id: thread.id, name: thread.name, url: thread.url };
      }
      if (channel.type === ChannelType.GuildForum) {
        throw new ToolError("Forum posts need a starter message; create them in Discord directly.");
      }
      const thread = await channel.threads.create({
        name: String(args.name),
        autoArchiveDuration,
        type: ChannelType.PublicThread,
        reason: `Created by ${ctx.userName} via M1`,
      });
      return { thread_id: thread.id, name: thread.name, url: thread.url };
    },
  },
  {
    name: "archive_thread",
    description: "Archive or unarchive a thread.",
    schema: objectSchema(
      { thread: STR("Thread name or id."), archived: BOOL("true to archive, false to reopen.") },
      ["thread", "archived"],
    ),
    write: true,
    requires: PermissionFlagsBits.ManageThreads,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const channel = resolveChannel(guild, String(args.thread));
      if (!channel.isThread()) throw new ToolError(`"${channel.name}" is not a thread.`);
      ensureBotPermissions(guild, channel, [PermissionFlagsBits.ManageThreads], "manage threads");
      ensureActorPermissions(ctx, channel, [PermissionFlagsBits.ManageThreads], "manage threads");
      await channel.setArchived(Boolean(args.archived), `Requested by ${ctx.userName} via M1`);
      return { thread: channel.name, archived: Boolean(args.archived) };
    },
  },
  {
    name: "add_reaction",
    description: "React to a message with an emoji.",
    schema: objectSchema(
      { message_id: STR("Message id."), emoji: STR("A unicode emoji or custom emoji mention."), channel: STR("Channel name or id (optional).") },
      ["message_id", "emoji"],
    ),
    write: true,
    execute: async (ctx, args) => {
      const channel = textChannel(ctx, args.channel ? String(args.channel) : undefined);
      ensureBotPermissions(requireGuild(ctx), channel, [PermissionFlagsBits.AddReactions], "add reactions");
      ensureActorPermissions(ctx, channel, [PermissionFlagsBits.AddReactions], "add reactions");
      const message = await fetchMessage(channel, String(args.message_id));
      await message.react(String(args.emoji));
      return { reacted: message.id, emoji: String(args.emoji) };
    },
  },
];

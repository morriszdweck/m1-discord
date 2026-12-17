import { describe, expect, test } from "bun:test";
import {
  LiveStatus,
  WORKING_TEXT,
  describeToolActivity,
  formatProgress,
  interactionStatus,
  startMessageStatus,
} from "../src/status.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tool = (name: string, args: Record<string, unknown> = {}) => ({ kind: "tool" as const, step: 1, tool: name, args });

describe("describeToolActivity", () => {
  test("turns tool names + args into short human phrases", () => {
    expect(describeToolActivity("read_messages", { channel: "#general", limit: 15 })).toBe("reading messages in #general");
    expect(describeToolActivity("edit_channel", { channel: "#rules" })).toBe("editing channel #rules");
    expect(describeToolActivity("send_message", { channel: "#general", content: "hi" })).toBe("sending a message in #general");
    expect(describeToolActivity("purge_messages", { channel: "#spam", count: 20 })).toBe("cleaning up messages in #spam");
    expect(describeToolActivity("add_role_to_member", { member: "@sam", role: "Helper" })).toBe("giving Helper to @sam");
    expect(describeToolActivity("schedule_task", { name: "morning", when: "daily 09:00" })).toBe('scheduling task "morning"');
    expect(describeToolActivity("add_watcher", { name: "channel-check", type: "check" })).toBe('adding watcher "channel-check"');
    expect(describeToolActivity("send_dm", { member: "@sam" })).toBe("sending a DM to @sam");
    expect(describeToolActivity("list_channels", {})).toBe("listing channels");
    expect(describeToolActivity("read_messages", {})).toBe("reading recent messages");
    expect(describeToolActivity("some_new_tool", {})).toBe("using `some_new_tool`");
  });

  test("long argument values are shortened", () => {
    const long = describeToolActivity("get_channel", { channel: "x".repeat(100) });
    expect(long.length).toBeLessThan(80);
    expect(long.endsWith("…")).toBe(true);
  });

  test("every known tool maps to a phrase without the raw tool name", async () => {
    const { allTools } = await import("../src/discord/tools/index.js");
    for (const def of allTools) {
      const text = describeToolActivity(def.name, {});
      expect(text.length).toBeGreaterThan(3);
      expect(text).not.toContain("using `");
    }
  });
});

describe("formatProgress", () => {
  test("thinking on the first step is just *working…*; later steps and tools add detail", () => {
    expect(formatProgress({ kind: "thinking", step: 1 })).toBe("*working…*");
    expect(formatProgress({ kind: "thinking", step: 2 })).toBe("*working…* — thinking…");
    expect(formatProgress(tool("list_channels"))).toBe("*working…* — listing channels");
    expect(formatProgress(tool("get_channel", { channel: "#rules" }))).toBe("*working…* — checking channel #rules");
  });
});

function fakeIO() {
  const edits: string[] = [];
  let removes = 0;
  let failEdits = false;
  return {
    edits,
    get removes() {
      return removes;
    },
    set failEdits(v: boolean) {
      failEdits = v;
    },
    io: {
      edit: async (text: string) => {
        if (failEdits) throw new Error("boom");
        edits.push(text);
      },
      remove: async () => {
        removes += 1;
      },
    },
  };
}

describe("LiveStatus", () => {
  test("skips no-op updates and shows the first real activity immediately", async () => {
    const f = fakeIO();
    const status = new LiveStatus(f.io, WORKING_TEXT, 1_000, () => 50_000);
    status.update({ kind: "thinking", step: 1 }); // identical to the initial "*working…*" text → no edit
    expect(f.edits).toEqual([]);
    status.update(tool("list_channels"));
    await status.detach();
    expect(f.edits).toEqual(["*working…* — listing channels"]);
  });

  test("throttles bursts and coalesces them into one edit with the latest activity", async () => {
    const f = fakeIO();
    const status = new LiveStatus(f.io, WORKING_TEXT, 80);
    status.update(tool("list_channels")); // first change goes out immediately
    await sleep(5);
    expect(f.edits).toEqual(["*working…* — listing channels"]);
    status.update(tool("read_messages", { channel: "#general" }));
    status.update(tool("get_channel", { channel: "#rules" }));
    await sleep(10);
    expect(f.edits).toHaveLength(1); // still throttled: only the first edit is out
    await sleep(150);
    expect(f.edits).toEqual(["*working…* — listing channels", "*working…* — checking channel #rules"]);
    // Repeating the same activity is a no-op.
    status.update(tool("get_channel", { channel: "#rules" }));
    await sleep(120);
    expect(f.edits).toHaveLength(2);
    await status.detach();
  });

  test("finish() deletes the status message and ignores later updates", async () => {
    const f = fakeIO();
    const status = new LiveStatus(f.io, WORKING_TEXT, 1_000, () => 50_000);
    status.update(tool("list_roles"));
    await status.finish();
    expect(f.edits).toEqual(["*working…* — listing roles"]);
    expect(f.removes).toBe(1);
    status.update(tool("list_channels"));
    await sleep(20);
    expect(f.edits).toEqual(["*working…* — listing roles"]);
    await status.finish();
  });

  test("edit failures are swallowed so the turn never breaks", async () => {
    const f = fakeIO();
    f.failEdits = true;
    const status = new LiveStatus(f.io, WORKING_TEXT, 1_000, () => 50_000);
    status.update(tool("list_roles"));
    await status.finish();
    expect(f.edits).toEqual([]);
    expect(f.removes).toBe(1);
  });

  test("noop() never edits or deletes", async () => {
    const status = LiveStatus.noop();
    status.update(tool("list_channels"));
    await status.finish();
  });
});

describe("status message helpers", () => {
  test("startMessageStatus replies *working…*, edits it as tools run, and deletes it on finish", async () => {
    const edits: unknown[] = [];
    let deletes = 0;
    const replies: unknown[] = [];
    const sent = {
      edit: async (opts: unknown) => {
        edits.push(opts);
        return sent;
      },
      delete: async () => {
        deletes += 1;
      },
    };
    const message = {
      reply: async (opts: unknown) => {
        replies.push(opts);
        return sent;
      },
    };
    const status = await startMessageStatus(message as never);
    expect(replies).toEqual([{ content: "*working…*", allowedMentions: { parse: [], repliedUser: false } }]);
    status.update(tool("list_roles"));
    await status.finish();
    expect(edits).toEqual([{ content: "*working…* — listing roles", allowedMentions: { parse: [] } }]);
    expect(deletes).toBe(1);
  });

  test("falls back to a plain channel message when replying fails, then to a no-op", async () => {
    const sends: unknown[] = [];
    const sent = { edit: async () => undefined, delete: async () => undefined };
    const channel = {
      send: async (opts: unknown) => {
        sends.push(opts);
        return sent;
      },
    };
    const message = {
      reply: async () => {
        throw new Error("cannot reply");
      },
      channel,
    };
    const status = await startMessageStatus(message as never);
    expect(sends).toEqual([{ content: "*working…*", allowedMentions: { parse: [] } }]);
    await status.finish();

    const failing = {
      reply: async () => {
        throw new Error("no reply");
      },
      channel: {
        send: async () => {
          throw new Error("no send");
        },
      },
    };
    const noop = await startMessageStatus(failing as never);
    noop.update(tool("list_channels"));
    await noop.finish();
  });

  test("interactionStatus edits the deferred reply in place and never deletes it", async () => {
    const edits: Array<{ content?: string }> = [];
    const interaction = {
      editReply: async (opts: { content?: string }) => {
        edits.push(opts);
      },
    };
    const status = interactionStatus(interaction as never);
    status.update(tool("list_channels"));
    await status.detach();
    expect(edits).toEqual([{ content: "*working…* — listing channels", allowedMentions: { parse: [] } }]);
  });
});

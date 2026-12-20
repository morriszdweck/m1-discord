import { describe, expect, test } from "bun:test";
import {
  chunkMessage,
  describeAction,
  formatDuration,
  sanitizeOutgoing,
  shorten,
  toWellFormed,
  truncate,
} from "../src/text.js";
import { redact } from "../src/logger.js";

describe("chunkMessage", () => {
  test("returns a single chunk for short text", () => {
    expect(chunkMessage("hello")).toEqual(["hello"]);
  });

  test("returns nothing for blank text", () => {
    expect(chunkMessage("   ")).toEqual([]);
  });

  test("splits long text into chunks under the limit", () => {
    const text = Array.from({ length: 200 }, (_, i) => `line ${i} with some words`).join("\n");
    const chunks = chunkMessage(text, 500);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(500);
    expect(chunks.join("\n").replace(/\s+/g, " ")).toContain("line 0");
  });

  test("hard-splits text without whitespace and caps at 5 chunks", () => {
    const chunks = chunkMessage("x".repeat(20_000), 1_000);
    expect(chunks.length).toBe(5);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(1_000);
  });
});

describe("outgoing sanitisation", () => {
  test("neutralises @everyone and @here", () => {
    const out = sanitizeOutgoing("hi @everyone and @here!");
    expect(out).not.toContain("@everyone");
    expect(out).not.toContain("@here");
    expect(out).toContain("@\u200beveryone");
    expect(out).toContain("@\u200bhere");
  });
});

describe("misc text helpers", () => {
  test("shorten trims and adds an ellipsis", () => {
    expect(shorten("hello   world", 8)).toBe("hello w…");
  });

  test("toWellFormed repairs lone surrogates and keeps real emoji intact", () => {
    expect(toWellFormed("hi\ud83cthere")).toBe("hi\ufffdthere");
    expect(toWellFormed("hi\ude00there")).toBe("hi\ufffdthere");
    expect(toWellFormed("ok 😀 and \ud83d")).toBe("ok 😀 and \ufffd");
    expect(toWellFormed("clean 😀")).toBe("clean 😀");
  });

  test("shorten and truncate never cut a surrogate pair in half", () => {
    // indices: a b c [high low] d e f -> a cut at 4 would split the emoji.
    expect(shorten("abc😀def", 5)).toBe("abc…");
    expect(shorten("abc😀def", 6)).toBe("abc😀…");
    expect(truncate("abc😀def", 5)).toBe("abc…");
    expect(truncate("abc😀def", 6)).toBe("abc😀…");
    expect(shorten("hi\ud83cthere", 50)).toBe("hi\ufffdthere");
    expect(toWellFormed(truncate("x\ud83c" + "y".repeat(20), 10))).toBe(truncate("x\ud83c" + "y".repeat(20), 10));
  });

  test("describeAction renders a compact signature", () => {
    const out = describeAction("delete_channel", { channel: "123", reason: "cleanup" });
    expect(out).toBe("delete_channel(channel=123, reason=cleanup)");
  });

  test("formatDuration formats ms/s/m/h", () => {
    expect(formatDuration(500)).toBe("500ms");
    expect(formatDuration(5_000)).toBe("5s");
    expect(formatDuration(65_000)).toBe("1m 5s");
    expect(formatDuration(3_700_000)).toBe("1h 1m");
  });
});

describe("log redaction", () => {
  test("redacts Discord tokens, sk-keys and bearer headers", () => {
    // Obviously fake placeholder shaped like a Discord bot token (never a real credential).
    const fakeToken = "AAAAAAAAAAAAAAAAAAAAAAAA.BBBBBB.CCCCCCCCCCCCCCCCCCCCCCCCCCCC";
    const out = redact(`token=${fakeToken} key=sk-abcdefghijklmnop Authorization: Bearer abcdefghijkl`);
    expect(out).not.toContain("AAAAAAAAAAAAAAAAAAAAAAAA.BBBBBB");
    expect(out).not.toContain("sk-abcdefghijklmnop");
    expect(out).not.toContain("Bearer abcdefghijkl");
  });
});

/**
 * Ensures a string is well-formed UTF-16: lone surrogates (e.g. an emoji split by truncation)
 * are replaced with U+FFFD. Strict JSON parsers upstream reject lone surrogate escapes.
 */
export function toWellFormed(text: string): string {
  let changed = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
      else {
        changed = true;
        break;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      changed = true;
      break;
    }
  }
  if (!changed) return text;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i]! + text[i + 1]!;
        i += 1;
      } else out += "\ufffd";
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += "\ufffd";
    } else {
      out += text[i]!;
    }
  }
  return out;
}

/** Safe prefix of a well-formed string, never cutting a surrogate pair in half. */
function safeSlice(text: string, end: number): string {
  const cut = Math.max(0, Math.min(text.length, end));
  if (cut === 0 || cut === text.length) return text.slice(0, cut);
  const prev = text.charCodeAt(cut - 1);
  const at = text.charCodeAt(cut);
  if (prev >= 0xd800 && prev <= 0xdbff && at >= 0xdc00 && at <= 0xdfff) return text.slice(0, cut - 1);
  return text.slice(0, cut);
}

export function truncate(text: string, max: number): string {
  const clean = toWellFormed(text);
  if (clean.length <= max) return clean;
  return `${safeSlice(clean, Math.max(0, max - 1))}…`;
}

/** Discord caps a single message at 2000 characters; split on natural boundaries. */
export function chunkMessage(content: string, limit = 1_900): string[] {
  const text = content.trim();
  if (!text) return [];
  if (text.length <= limit) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > limit && chunks.length < 4) {
    const window = remaining.slice(0, limit);
    let cut = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf("\n"));
    if (cut < limit * 0.5) cut = window.lastIndexOf(". ");
    if (cut < limit * 0.5) cut = window.lastIndexOf(" ");
    if (cut <= 0) cut = limit;
    chunks.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).trimStart();
  }

  // The fifth chunk is the last one allowed; anything beyond is truncated.
  if (remaining) chunks.push(truncate(remaining, limit));
  return chunks;
}

/** Neutralises @everyone / @here and strips raw tool-call markup that some providers leak into text. */
export function sanitizeOutgoing(content: string): string {
  let out = toWellFormed(content);
  // DeepSeek can occasionally emit its tool-call template (<｜DSML｜ invoke …>) as plain text instead of
  // structured tool calls. Never post that garbage: cut from the first markup tag and fall back to a note.
  if (out.includes("｜DSML｜") || out.includes("<｜")) {
    const cut = out.search(/<\/?｜/);
    out = (cut >= 0 ? out.slice(0, cut) : out.replace(/<\/?｜[^>]*>/g, "")).trimEnd();
  }
  out = out.replace(/<\/?｜[^>]*>/g, "");
  if (!out.trim() && (content.includes("｜DSML｜") || content.includes("<｜"))) {
    out = "My response came back garbled. Please try that again, or rephrase it.";
  }
  return out
    // M1 does not use em dashes; swap any that slip through for plain punctuation.
    .replace(/\s*\u2014\s*/g, ", ")
    .replace(/(?:,\s*){2,}/g, ", ")
    .replace(/@everyone/gi, "@\u200beveryone")
    .replace(/@here/gi, "@\u200bhere")
    .replace(/\u0000/g, "");
}

export function shorten(text: string, max = 120): string {
  const oneLine = toWellFormed(text).replace(/\s+/g, " ").trim();
  if (oneLine.length <= max) return oneLine;
  return `${safeSlice(oneLine, Math.max(0, max - 1))}…`;
}

export function formatDuration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  const seconds = Math.floor(ms / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = seconds % 60;
  if (minutes < 60) return `${minutes}m ${rem}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

/** Compact, human-readable description of a tool call for confirmation prompts. */
export function describeAction(tool: string, args: Record<string, unknown>): string {
  const bits = Object.entries(args)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}=${typeof v === "string" ? shorten(v, 60) : JSON.stringify(v)}`);
  return `${tool}(${bits.join(", ")})`;
}

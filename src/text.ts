export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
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
  let out = content;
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
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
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

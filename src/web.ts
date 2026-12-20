import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Lightweight web access for M1: Bing search (RSS first, HTML fallback) and clean-text page
 * fetching with boilerplate removal. Plain HTTP only — fast, tiny memory footprint, no browser
 * engine to install on the Pi. Every result is clamped to stay inside the agent loop's 5,000-char
 * tool-result cap so results stay token-efficient and valid.
 */

const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const TOOL_RESULT_BUDGET = 4_800;

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebLink {
  text: string;
  url: string;
}

export interface WebPage {
  url: string;
  status: number;
  title?: string;
  content: string;
  content_type?: string;
  truncated?: boolean;
  links?: WebLink[];
  note?: string;
}

export type LookupFn = (hostname: string) => Promise<Array<{ address: string; family?: number }>>;

const defaultLookup: LookupFn = async (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ",
  ndash: "–", mdash: "—", hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»",
  copy: "©", reg: "®", trade: "™", middot: "·", bull: "•", deg: "°", times: "×", divide: "÷",
  euro: "€", pound: "£", yen: "¥", cent: "¢", sect: "§", para: "¶", shy: "", zwj: "", zwnj: "",
};

export function decodeEntities(input: string): string {
  return input.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (match, entity: string) => {
    if (entity[0] === "#") {
      const code =
        entity[1] === "x" || entity[1] === "X" ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
      return match;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

/** Collapse runs of spaces/tabs and blank lines while keeping paragraph breaks. */
export function collapseText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u200b-\u200d\ufeff\u00ad]/g, "")
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function clipText(text: string, max: number): string {
  const t = text;
  if (t.length <= max) return t;
  return `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Trim text to a character budget at a newline/space boundary when possible. */
export function clampText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  let cut = text.lastIndexOf("\n", maxChars);
  if (cut < maxChars * 0.6) cut = text.lastIndexOf(" ", maxChars);
  if (cut < maxChars * 0.6) cut = maxChars;
  return { text: text.slice(0, cut).trimEnd(), truncated: true };
}

// ---------------------------------------------------------------------------
// HTML → readable text / title / links
// ---------------------------------------------------------------------------

const BLOCK_REMOVALS =
  /<(script|style|noscript|template|svg|canvas|iframe|nav|footer|header|aside|form|button|select|dialog)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;

function renderText(fragment: string): string {
  const withBreaks = fragment
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<hr\b[^>]*>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n• ")
    .replace(
      /<\/(p|div|section|article|main|li|ul|ol|h[1-6]|tr|table|blockquote|pre|figure|figcaption|dd|dt|dl|details|summary)\s*>/gi,
      "\n",
    )
    .replace(/<\/(td|th)\s*>/gi, " | ")
    .replace(/<[^>]+>/g, "");
  const collapsed = collapseText(decodeEntities(withBreaks));
  // Tidy table-cell separators and drop separator-only lines (common in table-based layouts).
  const lines = collapsed
    .split("\n")
    .map((line) =>
      line
        .replace(/\s*\|\s*(\|\s*)+/g, " | ")
        .replace(/^[\s|]+/, "")
        .replace(/[\s|]+$/, "")
        .trimEnd(),
    )
    .filter((line) => line.length > 0 && !/^[|•·\-–—\s]+$/.test(line));
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function extractTitle(html: string): string {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  let title = m ? collapseText(decodeEntities((m[1] ?? "").replace(/<[^>]+>/g, " "))) : "";
  if (!title) {
    const h1 = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
    if (h1) title = collapseText(decodeEntities((h1[1] ?? "").replace(/<[^>]+>/g, " ")));
  }
  return clipText(oneLine(title), 160);
}

/** Extract in-page links (absolute http/https URLs, unique, readable anchor text). */
export function extractLinks(html: string, baseUrl: string, limit = 10): WebLink[] {
  const out: WebLink[] = [];
  const seen = new Set<string>();
  const re = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+))[^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const href = decodeEntities((m[1] ?? m[2] ?? m[3] ?? "").trim());
    if (!href || href.startsWith("#") || /^(javascript|mailto|tel|data|blob):/i.test(href)) continue;
    let absolute: string;
    try {
      absolute = new URL(href, baseUrl).toString();
    } catch {
      continue;
    }
    if (!/^https?:\/\//i.test(absolute)) continue;
    const text = clipText(oneLine(decodeEntities((m[4] ?? "").replace(/<[^>]+>/g, " "))), 80);
    if (!text || seen.has(absolute)) continue;
    seen.add(absolute);
    out.push({ text, url: absolute });
    if (out.length >= limit) break;
  }
  return out;
}

export interface ReadableHtml {
  title: string;
  text: string;
  fragment: string;
}

/** Convert an HTML document into title + clean readable text and the content fragment used. */
export function htmlToReadable(html: string): ReadableHtml {
  const title = extractTitle(html);
  const clean = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, " ")
    .replace(BLOCK_REMOVALS, " ");
  const body = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(clean)?.[1] ?? clean;
  const candidates = [
    /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(clean)?.[1],
    /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(clean)?.[1],
  ].filter((c): c is string => Boolean(c));

  let fragment = body;
  let text = renderText(body);
  let bestLen = 0;
  for (const candidate of candidates) {
    const candidateText = renderText(candidate);
    if (candidateText.length > bestLen) {
      bestLen = candidateText.length;
      if (bestLen >= 300) {
        fragment = candidate;
        text = candidateText;
      }
    }
  }
  return { title, text, fragment };
}

// ---------------------------------------------------------------------------
// URL safety (SSRF guard)
// ---------------------------------------------------------------------------

/** True for loopback, private, link-local, CGNAT, multicast, reserved and documentation IPs. */
export function isPrivateAddress(address: string): boolean {
  const addr = address.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  if (mapped) return isPrivateAddress(mapped[1] ?? "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(addr)) {
    const parts = addr.split(".").map((p) => Number(p));
    const [a = 0, b = 0, c = 0] = parts;
    if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0) return true; // 192.0.0.0/24 + 192.0.2.0/24
    if (a === 198 && (b === 18 || b === 19 || b === 51)) return true; // benchmarking + docs
    if (a === 203 && b === 0 && c === 113) return true; // docs
    if (a >= 224) return true; // multicast + reserved + broadcast
    return false;
  }
  if (addr === "::" || addr === "::1") return true;
  if (/^fe[89ab]/.test(addr)) return true; // fe80::/10 link-local
  if (addr.startsWith("fc") || addr.startsWith("fd")) return true; // fc00::/7 unique local
  if (addr.startsWith("ff")) return true; // ff00::/8 multicast
  if (addr.startsWith("::ffff:")) return true; // conservative for non-dotted IPv4-mapped forms
  return false;
}

const BLOCKED_HOST_SUFFIXES = [".local", ".localhost", ".internal", ".home.arpa", ".lan", ".intranet", ".corp"];

/** Normalize user input to an http(s) URL string (bare domains get https://), drop fragments. */
export function normalizeUrl(raw: string): string {
  let input = raw.trim();
  if (!input) throw new Error("No URL was given.");
  if (!/^[a-z][a-z0-9+.-]*:/i.test(input)) input = `https://${input}`;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error(`"${raw}" isn't a valid URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http and https URLs can be fetched.");
  }
  url.hash = "";
  return url.toString();
}

async function checkPublicHost(url: URL, lookup: LookupFn): Promise<void> {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) throw new Error("The URL has no hostname.");
  if (host === "localhost" || host === "metadata.google.internal" || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new Error("I can't fetch private or internal addresses.");
  }
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new Error("I can't fetch private or internal addresses.");
    return;
  }
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(host);
  } catch {
    throw new Error(`Couldn't resolve ${host}.`);
  }
  if (addresses.length === 0) throw new Error(`Couldn't resolve ${host}.`);
  if (addresses.some((a) => isPrivateAddress(a.address))) {
    throw new Error("I can't fetch private or internal addresses.");
  }
}

// ---------------------------------------------------------------------------
// Page fetching
// ---------------------------------------------------------------------------

async function readLimited(
  res: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) {
    const all = new Uint8Array(await res.arrayBuffer());
    if (all.byteLength <= maxBytes) return { bytes: all, truncated: false };
    return { bytes: all.slice(0, maxBytes), truncated: true };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    const room = maxBytes - total;
    if (value.byteLength > room) {
      if (room > 0) {
        chunks.push(value.subarray(0, room));
        total += room;
      }
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: out, truncated };
}

function decodeBody(bytes: Uint8Array, contentType: string): string {
  let charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1];
  if (!charset) {
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
    charset = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1];
  }
  try {
    return new TextDecoder(charset ?? "utf-8", { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

/**
 * Keep the serialized result under the loop's tool-result cap: trim content first (keeping links
 * for navigation) and drop trailing links only if still too long.
 */
export function fitToolResult(page: WebPage, budget = TOOL_RESULT_BUDGET): WebPage {
  if (JSON.stringify(page).length <= budget) return page;
  const copy: WebPage = { ...page, truncated: true };
  while (JSON.stringify(copy).length > budget && copy.content.length > 200) {
    const over = JSON.stringify(copy).length - budget;
    const nextLen = Math.max(200, copy.content.length - Math.max(over + 10, 40));
    copy.content = copy.content.slice(0, nextLen).trimEnd();
  }
  while (JSON.stringify(copy).length > budget && copy.links && copy.links.length > 0) {
    copy.links = copy.links.slice(0, -1);
    if (copy.links.length === 0) delete copy.links;
  }
  return copy;
}

export interface WebFetchOptions {
  maxChars?: number;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  fetchImpl?: typeof fetch;
  lookup?: LookupFn;
}

const TEXT_MIMES = new Set([
  "text/html",
  "application/xhtml+xml",
  "text/plain",
  "text/markdown",
  "application/json",
  "application/xml",
  "text/xml",
  "text/csv",
  "text/css",
  "application/javascript",
  "text/javascript",
]);

/** Fetch a URL (following up to 5 safe redirects) and return clean readable text + links. */
export async function fetchWebPage(rawUrl: string, opts: WebFetchOptions = {}): Promise<WebPage> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const lookup = opts.lookup ?? defaultLookup;
  const maxChars = Math.max(300, Math.min(4500, Math.floor(opts.maxChars ?? 2500)));
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const maxBytes = opts.maxBytes ?? 2_000_000;
  const maxRedirects = opts.maxRedirects ?? 5;

  let current = normalizeUrl(rawUrl);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = new URL(current);
    await checkPublicHost(url, lookup);

    let res: Response;
    try {
      res = await fetchImpl(current, {
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "user-agent": USER_AGENT,
          accept: "text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.1",
          "accept-language": "en-US,en;q=0.9",
        },
      });
    } catch (err) {
      const msg = (err as Error).message ?? String(err);
      if (/abort|timeout|timed out/i.test(msg)) {
        throw new Error(`The page took too long to respond (timeout ${Math.round(timeoutMs / 1000)}s).`);
      }
      throw new Error(`Couldn't reach ${url.host}: ${clipText(msg, 130)}`);
    }

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (!location) throw new Error(`Redirect (HTTP ${res.status}) had no Location header.`);
      if (hop === maxRedirects) throw new Error("Too many redirects.");
      let next: string;
      try {
        next = new URL(location, current).toString();
      } catch {
        throw new Error("The redirect target wasn't a valid URL.");
      }
      current = normalizeUrl(next);
      continue;
    }

    const contentType = res.headers.get("content-type") ?? "";
    const mime = (contentType.split(";")[0] ?? "").trim().toLowerCase();
    const isHtml = mime === "text/html" || mime === "application/xhtml+xml";
    const isText = isHtml || TEXT_MIMES.has(mime) || mime.endsWith("+json") || mime.endsWith("+xml");
    if (!isText) {
      await res.body?.cancel().catch(() => undefined);
      return {
        url: current,
        status: res.status,
        content_type: mime || "unknown",
        content: "",
        note: `Not a readable text page (content-type: ${mime || "unknown"}).`,
      };
    }

    const { bytes, truncated: bytesTruncated } = await readLimited(res, maxBytes);
    const decoded = decodeBody(bytes, contentType);

    let page: WebPage;
    if (isHtml) {
      const { title, text, fragment } = htmlToReadable(decoded);
      const { text: content, truncated } = clampText(text, maxChars);
      page = { url: current, status: res.status, content };
      if (title) page.title = title;
      if (truncated || bytesTruncated) page.truncated = true;
      if (text.length === 0) page.note = "No readable text was found on this page.";
      else if (text.length < 120 && /<script\b/i.test(decoded)) {
        page.note = "This page appears to rely on JavaScript; only a little readable text was found.";
      }
      const links = extractLinks(fragment, current, 10);
      if (links.length > 0) page.links = links;
    } else {
      const { text: content, truncated } = clampText(decoded.trim(), maxChars);
      page = { url: current, status: res.status, content, content_type: mime };
      if (truncated || bytesTruncated) page.truncated = true;
    }
    return fitToolResult(page);
  }
  throw new Error("Too many redirects.");
}

// ---------------------------------------------------------------------------
// Web search (Bing RSS first, Bing HTML fallback)
// ---------------------------------------------------------------------------

function stripCdata(text: string): string {
  return text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
}

function cleanSnippet(text: string, max = 180): string {
  return clipText(oneLine(decodeEntities(text.replace(/<[^>]+>/g, " "))), max);
}

/** Parse Bing's RSS search feed into compact results. */
export function parseBingRss(xml: string): WebSearchResult[] {
  const out: WebSearchResult[] = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  let m: RegExpExecArray | null;
  while ((m = itemRe.exec(xml))) {
    const item = m[1] ?? "";
    const field = (name: string): string => {
      const fm = new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`, "i").exec(item);
      return fm ? stripCdata(fm[1] ?? "") : "";
    };
    const title = cleanSnippet(field("title"), 110);
    const url = decodeEntities(field("link").trim());
    if (!title || !/^https?:\/\//i.test(url)) continue;
    const snippet = cleanSnippet(field("description"));
    out.push(snippet ? { title, url, snippet } : { title, url, snippet: "" });
  }
  return out;
}

/** Decode Bing's /ck/a redirect links (u=a1<base64url>) back to the destination URL. */
export function resolveBingLink(url: string): string {
  try {
    const parsed = new URL(url);
    if (!/(^|\.)bing\.com$/i.test(parsed.hostname) || !parsed.pathname.startsWith("/ck/a")) return url;
    const u = parsed.searchParams.get("u");
    if (!u || !u.startsWith("a1")) return url;
    const raw = u.slice(2).replace(/-/g, "+").replace(/_/g, "/");
    const padded = raw + "=".repeat((4 - (raw.length % 4)) % 4);
    const decoded = Buffer.from(padded, "base64").toString("utf8");
    return /^https?:\/\//i.test(decoded) ? decoded : url;
  } catch {
    return url;
  }
}

/** Parse Bing's HTML results as a fallback when the RSS feed is empty/unavailable. */
export function parseBingHtml(html: string): WebSearchResult[] {
  const out: WebSearchResult[] = [];
  const blocks = html.split(/<li\b[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>/i).slice(1);
  for (const block of blocks) {
    const h2 = /<h2\b[^>]*>\s*<a\b[^>]*href\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (!h2) continue;
    const url = resolveBingLink(decodeEntities(h2[1] ?? ""));
    const title = cleanSnippet(h2[2] ?? "", 110);
    if (!title || !/^https?:\/\//i.test(url)) continue;
    const p = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    const snippet = p ? cleanSnippet(p[1] ?? "") : "";
    out.push({ title, url, snippet });
  }
  return out;
}

export interface SearchOptions {
  count?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** Search the web: tiny Bing RSS feed first (fast), falling back to Bing HTML results. */
export async function searchWeb(query: string, opts: SearchOptions = {}): Promise<WebSearchResult[]> {
  const q = oneLine(query);
  if (!q) throw new Error("No search query was given.");
  const count = Math.max(1, Math.min(10, Math.floor(opts.count ?? 5)));
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const fetchImpl = opts.fetchImpl ?? fetch;

  // 1) RSS (~4 KB): direct links, no page scraping needed.
  try {
    const rssUrl = `https://www.bing.com/search?format=rss&q=${encodeURIComponent(q)}&count=${count}&setlang=en&cc=us`;
    const res = await fetchImpl(rssUrl, {
      headers: {
        "user-agent": USER_AGENT,
        accept: "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.1",
        "accept-language": "en-US,en;q=0.9",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      const items = parseBingRss(await res.text()).slice(0, count);
      if (items.length > 0) return items;
    } else {
      await res.body?.cancel().catch(() => undefined);
    }
  } catch {
    /* fall through to HTML */
  }

  // 2) HTML fallback.
  try {
    const htmlUrl = `https://www.bing.com/search?q=${encodeURIComponent(q)}&count=${count}&setlang=en&cc=us`;
    const res = await fetchImpl(htmlUrl, {
      headers: {
        "user-agent": USER_AGENT,
        accept: "text/html",
        "accept-language": "en-US,en;q=0.9",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      const items = parseBingHtml(await res.text()).slice(0, count);
      if (items.length > 0) return items;
    } else {
      await res.body?.cancel().catch(() => undefined);
    }
  } catch {
    /* report below */
  }
  throw new Error("The search engine didn't return any results.");
}

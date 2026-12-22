import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * URL and network-safety helpers for M1's browser. The browser may only reach public
 * http(s) addresses: every top-level navigation is checked before it starts, and every
 * request the page makes is checked again through the browser context's route guard
 * (redirects, subresources, fetch/XHR included).
 */

export class BrowserUrlError extends Error {
  override name = "BrowserUrlError";
}

export type LookupFn = (hostname: string) => Promise<Array<{ address: string; family?: number }>>;

export const defaultLookup: LookupFn = async (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });

const BLOCKED_HOST_SUFFIXES = [
  ".local",
  ".localhost",
  ".internal",
  ".home.arpa",
  ".lan",
  ".intranet",
  ".corp",
  ".localdomain",
  ".home",
  ".private",
];

/** True for loopback, private, link-local, CGNAT, multicast, reserved and documentation IPs. */
export function isPrivateAddress(address: string): boolean {
  const addr = address.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(addr);
  if (mapped) return isPrivateAddress(mapped[1] ?? "");

  if (/^\d+\.\d+\.\d+\.\d+$/.test(addr)) {
    const parts = addr.split(".").map((p) => Number(p));
    const [a = 0, b = 0, c = 0] = parts;
    if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true;
    if (a === 0 || a === 10 || a === 127) return true; // "this" network, private, loopback
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // private
    if (a === 192 && b === 168) return true; // private
    if (a === 192 && b === 0) return true; // 192.0.0.0/24 + 192.0.2.0/24
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
    if (a === 198 && b === 51 && c === 100) return true; // documentation
    if (a === 203 && b === 0 && c === 113) return true; // documentation
    if (a >= 224) return true; // multicast + reserved + broadcast
    return false;
  }

  // IPv6: loopback/unspecified, IPv4-compatible/mapped, ULA, link-local, multicast,
  // NAT64, Teredo/6to4, documentation and discard prefixes.
  if (addr === "::" || addr === "::1") return true;
  if (addr.startsWith("::")) return true;
  if (addr.startsWith("fe8") || addr.startsWith("fe9") || addr.startsWith("fea") || addr.startsWith("feb")) return true;
  if (addr.startsWith("fc") || addr.startsWith("fd")) return true;
  if (addr.startsWith("ff")) return true;
  if (addr.startsWith("64:ff9b:")) return true;
  if (addr.startsWith("2001:db8:") || addr.startsWith("2001:0:") || addr === "2001:db8::") return true;
  if (addr.startsWith("2002:")) return true;
  if (addr.startsWith("100::")) return true;
  return false;
}

function cleanHostname(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

/**
 * Normalize a user/URL string to an http(s) URL. Bare domains get https://. Non-http
 * schemes, embedded credentials, and empty input are rejected with a readable message.
 */
export function normalizeBrowserUrl(raw: string): string {
  let input = raw.trim();
  if (!input) throw new BrowserUrlError("No URL was given.");
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(input);
  if (hasScheme && !/^https?:\/\//i.test(input)) {
    throw new BrowserUrlError("I can only open http and https URLs.");
  }
  if (!hasScheme) input = `https://${input}`;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new BrowserUrlError(`"${input.slice(0, 100)}" isn't a valid URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BrowserUrlError("I can only open http and https URLs.");
  }
  if (url.username || url.password) {
    throw new BrowserUrlError("I don't open URLs with a username or password baked in.");
  }
  return url.toString();
}

/**
 * Validate a URL and resolve its host, rejecting local/private/internal targets. Returns the
 * normalized URL. Every DNS answer must be public (defends against mixed public/private records).
 */
export async function checkPublicUrl(raw: string, lookup: LookupFn = defaultLookup): Promise<string> {
  const normalized = normalizeBrowserUrl(raw);
  const url = new URL(normalized);
  const host = cleanHostname(url);
  if (!host) throw new BrowserUrlError("That URL has no hostname.");
  if (host === "localhost" || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new BrowserUrlError("I can't open private or internal addresses.");
  }
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new BrowserUrlError("I can't open private or internal addresses.");
    return normalized;
  }
  // Single-label names (router, raspberrypi, intranet…) are LAN names, never public sites.
  if (!host.includes(".")) {
    throw new BrowserUrlError("I can't open private or internal addresses. Use a full public domain name.");
  }
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(host);
  } catch {
    throw new BrowserUrlError(`I couldn't resolve ${host}. Check the address and try again.`);
  }
  if (addresses.length === 0) throw new BrowserUrlError(`I couldn't resolve ${host}.`);
  if (addresses.some((a) => isPrivateAddress(a.address))) {
    throw new BrowserUrlError("I can't open private or internal addresses.");
  }
  return normalized;
}

/** True for Discord's attachment CDN hosts (the only places user attachments are downloaded from). */
export function isDiscordAttachmentHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  return (
    host === "cdn.discordapp.com" ||
    host === "media.discordapp.net" ||
    host.endsWith(".discordapp.com") ||
    host.endsWith(".discordapp.net")
  );
}

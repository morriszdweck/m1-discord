import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Locator,
  type Page,
} from "playwright-core";
import type { Logger } from "../logger.js";
import { shorten, toWellFormed } from "../text.js";
import { BrowserUrlError, checkPublicUrl, defaultLookup, type LookupFn } from "./url.js";

/**
 * M1's own browser: one shared headless Chromium process (lazy-launched on first use) with an
 * isolated browser context per channel. Contexts keep cookies/localStorage across calls, persist
 * their storage state under data/browser/sessions/, and close after 10 idle minutes.
 *
 * Safety: every navigation and every request a page makes is checked against the public-address
 * guard (loopback/private/link-local/local names are blocked, redirects and subresources included),
 * WebSockets are disabled, downloads are refused, and dialogs are dismissed automatically.
 */

export type BrowserActionName =
  | "open"
  | "search"
  | "read"
  | "click"
  | "type"
  | "press"
  | "scroll"
  | "back"
  | "forward"
  | "reload"
  | "tabs"
  | "new_tab"
  | "switch_tab"
  | "close_tab"
  | "wait"
  | "close";

export interface BrowserActionInput {
  action: BrowserActionName;
  url?: string;
  query?: string;
  ref?: string;
  selector?: string;
  label?: string;
  text?: string;
  submit?: boolean;
  key?: string;
  direction?: string;
  amount?: number;
  tab?: number;
  max_chars?: number;
  ms?: number;
}

export interface BrowserElement {
  ref: string;
  role: string;
  name: string;
  href?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
}

export interface BrowserTab {
  id: number;
  active: boolean;
  title: string;
  url: string;
}

export interface BrowserScroll {
  y: number;
  height: number;
  viewport: number;
}

export interface BrowserSnapshot {
  url: string;
  title: string;
  text: string;
  elements: BrowserElement[];
  tabs: BrowserTab[];
  scroll?: BrowserScroll;
  truncated?: boolean;
  note?: string;
}

export interface BrowserSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface BrowserActionResult extends BrowserSnapshot {
  action: BrowserActionName;
  closed?: boolean;
  query?: string;
  engine?: string;
  results?: BrowserSearchResult[];
}

export interface BrowserScreenshotOptions {
  fullPage?: boolean;
  tab?: number;
}

export interface BrowserScreenshot {
  buffer: Buffer;
  filename: string;
  bytes: number;
  width: number;
  height: number;
  fullPage: boolean;
  clipped: boolean;
  url: string;
  title: string;
  tab: number;
}

export interface BrowserStatus {
  running: boolean;
  contexts: number;
  tabs: number;
  executable: string | null;
}

/** The slice of BrowserManager that tools need (easy to fake in unit tests). */
export interface BrowserController {
  action(key: string, input: BrowserActionInput): Promise<BrowserActionResult>;
  screenshot(key: string, opts?: BrowserScreenshotOptions): Promise<BrowserScreenshot>;
  close(key: string): Promise<void>;
  status(): BrowserStatus;
}

export class BrowserError extends Error {
  override name = "BrowserError";
}

export interface BrowserManagerOptions {
  logger: Logger;
  /** When set, context storage state is persisted under <dataDir>/browser/sessions. */
  dataDir?: string;
  /** Explicit Chromium binary; otherwise BROWSER_EXECUTABLE, common system paths, or Playwright's. */
  executablePath?: string;
  /** Close an idle context after this many ms (0 disables; default 10 minutes). */
  idleMs?: number;
  maxContexts?: number;
  maxTabs?: number;
  lookup?: LookupFn;
  /** Test hook: override URL validation (never set this in production). */
  urlGuard?: (raw: string) => Promise<string>;
}

const TOOL_RESULT_BUDGET = 4_800;
const DEFAULT_IDLE_MS = 10 * 60_000;
const DEFAULT_MAX_CONTEXTS = 4;
const DEFAULT_MAX_TABS = 6;
const NAV_TIMEOUT_MS = 20_000;
const ACTION_TIMEOUT_MS = 10_000;
const MAX_FULL_PAGE_HEIGHT = 4_000;
const MAX_SCREENSHOT_BYTES = 7_000_000;
const DEFAULT_VIEWPORT = { width: 1280, height: 720 };
const DNS_CACHE_TTL_MS = 60_000;
const MAX_DNS_CACHE = 300;

const SYSTEM_BROWSER_PATHS = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/snap/bin/chromium",
];

/** Locate a Chromium/Chrome binary: explicit option, BROWSER_EXECUTABLE, system paths, then Playwright's. */
export function findChromiumExecutable(explicit?: string): string | null {
  const configured = explicit?.trim() || process.env.BROWSER_EXECUTABLE?.trim();
  if (configured) return isExecutable(configured) ? configured : null;
  for (const path of SYSTEM_BROWSER_PATHS) {
    if (isExecutable(path)) return path;
  }
  try {
    const bundled = chromium.executablePath();
    if (bundled && isExecutable(bundled)) return bundled;
  } catch {
    /* no Playwright-managed browser installed */
  }
  return null;
}

const LAUNCH_ARGS = [
  "--disable-dev-shm-usage",
  "--disable-extensions",
  "--disable-component-update",
  "--disable-default-apps",
  "--disable-sync",
  "--metrics-recording-only",
  "--mute-audio",
  "--no-first-run",
  "--no-default-browser-check",
  "--hide-scrollbars",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--disable-features=Translate,MediaRouter,OptimizationHints,InterestFeedContentSuggestions",
];

interface Session {
  key: string;
  context: BrowserContext;
  pages: Map<number, Page>;
  activeId: number;
  nextId: number;
  lock: Promise<void>;
  lastUsed: number;
  closing: boolean;
  storagePath: string | null;
  notes: string[];
  blockedUrl?: string;
  closePromise?: Promise<void>;
}

interface ExtractedPage {
  url: string;
  title: string;
  text: string;
  truncated: boolean;
  elements: BrowserElement[];
  scroll: BrowserScroll;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function firstLine(text: string, max = 220): string {
  const clean = stripAnsi(text).split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  return shorten(clean, max);
}

function safeText(text: string, max: number): string {
  return toWellFormed(text).slice(0, max);
}

function cleanInline(text: string): string {
  return toWellFormed(text).replace(/\s+/g, " ").trim();
}

function pushNote(session: Session, note: string): void {
  if (!note || session.notes.includes(note)) return;
  if (session.notes.length < 5) session.notes.push(note);
}

/** Decode Bing's /ck/a redirect links (u=a1<base64url>) back to the destination URL. */
export function resolveBingResultUrl(url: string): string {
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

/** Decode DuckDuckGo's /l/?uddg= redirect links back to the destination URL. */
export function resolveDuckDuckGoResultUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (!/(^|\.)duckduckgo\.com$/i.test(parsed.hostname) || parsed.pathname !== "/l/") return url;
    const target = parsed.searchParams.get("uddg");
    if (!target || !/^https?:\/\//i.test(target)) return url;
    return target;
  } catch {
    return url;
  }
}

/** Decode search-engine click redirects (DuckDuckGo and Bing) to the real result URL. */
export function resolveSearchResultUrl(url: string): string {
  return resolveDuckDuckGoResultUrl(resolveBingResultUrl(url));
}

function isSearchAdRedirect(url: string): boolean {
  try {
    const parsed = new URL(url);
    return /(^|\.)duckduckgo\.com$/i.test(parsed.hostname) && parsed.pathname.startsWith("/y.js");
  } catch {
    return true;
  }
}

/**
 * Keep a browser result under the agent loop's 5,000-char tool-result cap: trim page text first,
 * then drop trailing interactive elements. Never lets truncateResult() cut the JSON mid-object.
 */
export function fitBrowserResult<T extends BrowserSnapshot>(result: T, budget = TOOL_RESULT_BUDGET): T {
  if (JSON.stringify(result).length <= budget) return result;
  const copy = {
    ...result,
    elements: result.elements.map((e) => ({ ...e })),
    tabs: result.tabs.map((t) => ({ ...t })),
    truncated: true,
  } as T;
  if (typeof copy.text === "string") {
    // Trim text first, but keep a useful excerpt before sacrificing interactive elements.
    while (JSON.stringify(copy).length > budget && copy.text.length > 600) {
      const excess = JSON.stringify(copy).length - budget;
      const nextLen = Math.max(600, copy.text.length - Math.max(60, excess + 20));
      copy.text = toWellFormed(copy.text.slice(0, nextLen).trimEnd());
    }
  }
  while (JSON.stringify(copy).length > budget && copy.elements.length > 0) {
    copy.elements = copy.elements.slice(0, -1);
  }
  if (typeof copy.text === "string") {
    while (JSON.stringify(copy).length > budget && copy.text.length > 160) {
      const excess = JSON.stringify(copy).length - budget;
      copy.text = toWellFormed(copy.text.slice(0, Math.max(160, copy.text.length - Math.max(40, excess + 10))).trimEnd());
    }
    while (JSON.stringify(copy).length > budget && copy.text.length > 0) {
      const excess = JSON.stringify(copy).length - budget;
      copy.text = toWellFormed(copy.text.slice(0, Math.max(0, copy.text.length - Math.max(20, excess + 5))).trimEnd());
    }
  }
  return copy;
}

// ---------------------------------------------------------------------------
// In-page extraction (runs inside Chromium; must be self-contained)
// ---------------------------------------------------------------------------

async function extractPage(page: Page, maxChars: number, maxElements: number): Promise<ExtractedPage> {
  return page.evaluate(
    ({ maxChars: textLimit, maxElements: elementLimit }) => {
      const cleanInline = (value: string | null | undefined): string =>
        String(value ?? "").replace(/\s+/g, " ").trim();
      const cleanBlock = (value: string | null | undefined): string =>
        String(value ?? "")
          .replace(/\r\n?/g, "\n")
          .replace(/[ \t\f\v\u00a0]+/g, " ")
          .replace(/ *\n */g, "\n")
          .replace(/\n{3,}/g, "\n\n")
          .trim();

      document.querySelectorAll("[data-m1-ref]").forEach((el) => el.removeAttribute("data-m1-ref"));

      // Prefer the largest substantial <main>/<article>/[role=main]; fall back to <body>.
      const body = document.body ?? document.documentElement;
      let root: Element = body;
      let rootIsBody = true;
      let rootLength = 0;
      for (const candidate of Array.from(
        document.querySelectorAll("main, article, [role='main']"),
      )) {
        const len = ((candidate as HTMLElement).innerText || "").trim().length;
        if (len >= 300 && (rootIsBody || len > rootLength)) {
          root = candidate;
          rootIsBody = false;
          rootLength = len;
        }
      }
      let text = cleanBlock((root as HTMLElement).innerText || "");
      let truncated = false;
      if (text.length > textLimit) {
        text = text.slice(0, textLimit);
        truncated = true;
      }

      const selector = [
        "a[href]",
        "button",
        "input:not([type='hidden'])",
        "textarea",
        "select",
        "summary",
        "[role='button']",
        "[role='link']",
        "[role='textbox']",
        "[role='searchbox']",
        "[role='combobox']",
        "[role='checkbox']",
        "[role='radio']",
        "[role='menuitem']",
        "[role='tab']",
        "[role='option']",
        "[contenteditable='true']",
        "[onclick]",
      ].join(", ");
      const allowedRoles = new Set([
        "button",
        "link",
        "textbox",
        "searchbox",
        "combobox",
        "checkbox",
        "radio",
        "menuitem",
        "tab",
        "option",
      ]);
      type Item = {
        ref: string;
        role: string;
        name: string;
        href?: string;
        value?: string;
        checked?: boolean;
        disabled?: boolean;
      };
      const items: Item[] = [];
      const seen = new Set<Element>();
      const interactiveSelector = "a[href], button, input, textarea, select, [role='button'], [role='link']";

      for (const el of Array.from(document.querySelectorAll(selector))) {
        if (items.length >= elementLimit) break;
        if (seen.has(el)) continue;
        seen.add(el);
        if (el.getAttribute("aria-hidden") === "true") continue;
        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        if (
          rect.width < 1 ||
          rect.height < 1 ||
          style.display === "none" ||
          style.visibility === "hidden" ||
          Number(style.opacity) === 0
        ) {
          continue;
        }
        const tag = el.tagName.toLowerCase();
        const roleAttr = (el.getAttribute("role") || "").toLowerCase();
        const inputType =
          tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
        const isButtonInput =
          tag === "input" && ["submit", "button", "reset", "image"].includes(inputType);

        let role = "button";
        if (tag === "a") role = "link";
        else if (tag === "textarea") role = "textbox";
        else if (tag === "select") role = "combobox";
        else if (tag === "input") {
          if (isButtonInput) role = "button";
          else if (inputType === "checkbox") role = "checkbox";
          else if (inputType === "radio") role = "radio";
          else if (inputType === "search") role = "searchbox";
          else role = "textbox";
        }
        if (allowedRoles.has(roleAttr)) role = roleAttr;

        let name = cleanInline(el.getAttribute("aria-label"));
        if (!name && isButtonInput) {
          name = cleanInline(
            (el as HTMLInputElement).value || el.getAttribute("title") || "button",
          );
        }
        if (!name && (tag === "input" || tag === "textarea" || tag === "select")) {
          const labels = (el as HTMLInputElement).labels;
          const labelText =
            labels && labels.length > 0
              ? labels[0]!.innerText
              : el.closest("label")?.innerText || "";
          name = cleanInline(
            labelText ||
              el.getAttribute("placeholder") ||
              el.getAttribute("title") ||
              el.getAttribute("name") ||
              "",
          );
          if (!name) {
            name =
              tag === "select"
                ? "select"
                : tag === "textarea"
                  ? "text box"
                  : role === "searchbox"
                    ? "search"
                    : role === "checkbox" || role === "radio"
                      ? inputType
                      : "text box";
          }
        }
        if (!name) {
          const imgAlt = el.querySelector("img[alt]")?.getAttribute("alt") || "";
          name = cleanInline(
            (el as HTMLElement).innerText ||
              imgAlt ||
              el.getAttribute("title") ||
              el.getAttribute("value") ||
              el.getAttribute("placeholder") ||
              "",
          );
        }
        if (!name) name = "(unlabeled)";

        const item: Item = { ref: `e${items.length + 1}`, role, name: name.slice(0, 80) };
        if (role === "link") {
          const href = (el as HTMLAnchorElement).href || "";
          if (/^https?:\/\//i.test(href)) item.href = href.slice(0, 160);
        }
        if (tag === "select") {
          const selected = (el as HTMLSelectElement).selectedOptions?.[0];
          if (selected) {
            const label = cleanInline(selected.textContent || "");
            if (label) item.value = label.slice(0, 60);
          }
        } else if (
          (tag === "input" || tag === "textarea") &&
          !isButtonInput &&
          inputType !== "password" &&
          inputType !== "hidden"
        ) {
          const value = cleanInline((el as HTMLInputElement).value || "");
          if (value) item.value = value.slice(0, 60);
        }
        if (
          (el as HTMLButtonElement).disabled ||
          el.getAttribute("aria-disabled") === "true"
        ) {
          item.disabled = true;
        }
        if (role === "checkbox" || role === "radio") {
          if ((el as HTMLInputElement).checked) item.checked = true;
        }
        el.setAttribute("data-m1-ref", item.ref);
        items.push(item);
      }

      const scroller = document.scrollingElement ?? document.documentElement;
      const scrollHeight = Math.max(
        scroller?.scrollHeight ?? 0,
        document.body?.scrollHeight ?? 0,
      );
      return {
        url: String(location.href || ""),
        title: String(document.title || ""),
        text,
        truncated,
        elements: items,
        scroll: {
          y: Math.round(window.scrollY || scroller?.scrollTop || 0),
          height: Math.round(scrollHeight),
          viewport: Math.round(window.innerHeight || 0),
        },
      };
    },
    { maxChars, maxElements },
  );
}

async function extractSearchResults(
  page: Page,
): Promise<Array<{ title: string; url: string; snippet: string }>> {
  return page.evaluate(() => {
    const clean = (value: string | null | undefined): string =>
      String(value ?? "").replace(/\s+/g, " ").trim();
    type Hit = { title: string; url: string; snippet: string };
    const hits: Hit[] = [];
    const host = location.hostname;
    const push = (anchor: HTMLAnchorElement | null, snippetEl: Element | null): void => {
      if (!anchor) return;
      const href = anchor.href || "";
      if (!/^https?:\/\//i.test(href)) return;
      const title = clean(anchor.innerText || anchor.getAttribute("aria-label") || "");
      if (!title) return;
      hits.push({
        title,
        url: href,
        snippet: clean(snippetEl?.textContent || ""),
      });
    };

    if (/(^|\.)bing\.com$/i.test(host)) {
      for (const li of Array.from(document.querySelectorAll("li.b_algo"))) {
        const anchor = li.querySelector("h2 a[href]") as HTMLAnchorElement | null;
        const snippet = li.querySelector(
          ".b_caption p, .b_lineclamp2, .b_lineclamp3, .b_lineclamp4, p",
        );
        push(anchor, snippet);
      }
      if (hits.length === 0) {
        for (const anchor of Array.from(
          document.querySelectorAll("#b_results h2 a[href]"),
        )) {
          push(anchor as HTMLAnchorElement, anchor.closest("li")?.querySelector("p") ?? null);
        }
      }
    }

    if (/duckduckgo\.com$/i.test(host)) {
      for (const block of Array.from(
        document.querySelectorAll(".result, article[data-testid='result']"),
      )) {
        const anchor = block.querySelector(
          "a.result__a[href], a[data-testid='result-title-a'][href], h2 a[href]",
        ) as HTMLAnchorElement | null;
        const snippet = block.querySelector(
          ".result__snippet, [data-result='snippet'], [data-testid='result-snippet']",
        );
        push(anchor, snippet);
      }
      if (hits.length === 0) {
        for (const anchor of Array.from(
          document.querySelectorAll("a[data-testid='result-title-a'][href], a.result__a[href]"),
        )) {
          push(anchor as HTMLAnchorElement, null);
        }
      }
    }

    if (hits.length === 0) {
      const internal = /(^|\.)(bing\.com|duckduckgo\.com|microsoft\.com)$/i;
      for (const anchor of Array.from(
        document.querySelectorAll("#b_results a[href], #links a[href], main a[href]"),
      ) as HTMLAnchorElement[]) {
        if (internal.test(anchor.hostname)) continue;
        const title = clean(anchor.innerText || "");
        if (title.length < 8) continue;
        if (anchor.closest("nav, header, footer")) continue;
        push(anchor, anchor.closest("li, article, div")?.querySelector("p") ?? null);
        if (hits.length >= 12) break;
      }
    }
    return hits.slice(0, 12);
  });
}

// ---------------------------------------------------------------------------
// BrowserManager
// ---------------------------------------------------------------------------

export class BrowserManager implements BrowserController {
  readonly idleMs: number;
  readonly maxContexts: number;
  readonly maxTabs: number;
  private readonly logger: Logger;
  private readonly dataDir?: string;
  private readonly explicitExecutable?: string;
  private readonly lookup: LookupFn;
  private readonly guardUrl: (raw: string) => Promise<string>;
  private readonly dnsCache = new Map<string, { at: number; addresses: Array<{ address: string; family?: number }> }>();

  private browser: Browser | null = null;
  private launching: Promise<Browser> | null = null;
  private readonly sessions = new Map<string, Session>();
  private readonly creating = new Map<string, Promise<Session>>();
  private sweeper: NodeJS.Timeout | null = null;
  private shuttingDown = false;

  constructor(options: BrowserManagerOptions) {
    this.logger = options.logger;
    this.dataDir = options.dataDir;
    this.explicitExecutable = options.executablePath?.trim() || undefined;
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    this.maxContexts = Math.max(1, options.maxContexts ?? DEFAULT_MAX_CONTEXTS);
    this.maxTabs = Math.max(1, options.maxTabs ?? DEFAULT_MAX_TABS);
    const baseLookup = options.lookup ?? defaultLookup;
    this.lookup = async (hostname) => {
      const now = Date.now();
      const cached = this.dnsCache.get(hostname);
      if (cached && now - cached.at < DNS_CACHE_TTL_MS) return cached.addresses;
      const addresses = await baseLookup(hostname);
      if (this.dnsCache.size >= MAX_DNS_CACHE) {
        const first = this.dnsCache.keys().next().value;
        if (first !== undefined) this.dnsCache.delete(first);
      }
      this.dnsCache.set(hostname, { at: now, addresses });
      return addresses;
    };
    this.guardUrl = options.urlGuard ?? ((raw) => checkPublicUrl(raw, this.lookup));
    if (this.idleMs > 0) {
      const every = Math.min(60_000, Math.max(1_000, Math.floor(this.idleMs / 2)));
      this.sweeper = setInterval(() => void this.sweepIdle(), every);
      this.sweeper.unref?.();
    }
  }

  // ---- executable discovery / launching -------------------------------------------------

  private findExecutable(throwIfMissing: boolean): string | null {
    const found = findChromiumExecutable(this.explicitExecutable);
    if (found) return found;
    if (!throwIfMissing) return null;
    const configured = this.explicitExecutable ?? process.env.BROWSER_EXECUTABLE?.trim();
    if (configured) {
      throw new BrowserError(
        `BROWSER_EXECUTABLE points to "${configured}", but that isn't an executable file.`,
      );
    }
    throw new BrowserError(
      "I don't have a browser installed yet. On the Pi run `sudo apt-get install -y chromium` (or set BROWSER_EXECUTABLE). For a bundled one: `bunx playwright install chromium`.",
    );
  }

  private async ensureBrowser(): Promise<Browser> {
    if (this.browser?.isConnected()) return this.browser;
    if (this.launching) return this.launching;
    if (this.shuttingDown) throw new BrowserError("My browser is shutting down.");
    this.launching = this.launchBrowser().finally(() => {
      this.launching = null;
    });
    return this.launching;
  }

  private async launchBrowser(): Promise<Browser> {
    const executablePath = this.findExecutable(true) as string;
    const base = {
      executablePath,
      headless: true,
      args: LAUNCH_ARGS,
      timeout: 30_000,
    } as const;
    let browser: Browser;
    try {
      browser = await chromium.launch({ ...base, chromiumSandbox: true });
    } catch (firstErr) {
      this.logger.warn("browser launch with sandbox failed; retrying without sandbox", {
        executable: executablePath,
        err: firstLine((firstErr as Error).message),
      });
      try {
        browser = await chromium.launch({ ...base, chromiumSandbox: false });
      } catch (err) {
        throw new BrowserError(`I couldn't start Chromium: ${firstLine((err as Error).message)}`);
      }
    }
    browser.on("disconnected", () => {
      if (this.browser !== browser) return;
      this.browser = null;
      this.sessions.clear();
      this.creating.clear();
      if (!this.shuttingDown) this.logger.warn("browser process disconnected");
    });
    this.browser = browser;
    this.logger.info("browser started", { executable: executablePath });
    return browser;
  }

  status(): BrowserStatus {
    let tabs = 0;
    for (const session of this.sessions.values()) tabs += session.pages.size;
    return {
      running: Boolean(this.browser?.isConnected()),
      contexts: this.sessions.size,
      tabs,
      executable: this.findExecutable(false),
    };
  }

  // ---- sessions -------------------------------------------------------------------------

  private storagePathFor(key: string): string | null {
    if (!this.dataDir) return null;
    const hash = createHash("sha256").update(key).digest("hex").slice(0, 32);
    return join(this.dataDir, "browser", "sessions", `${hash}.json`);
  }

  private async createSession(key: string): Promise<Session> {
    if (this.sessions.size >= this.maxContexts) await this.evictOne(key);
    const browser = await this.ensureBrowser();
    const storagePath = this.storagePathFor(key);
    const version = browser.version();
    const major = version.split(".")[0] || "140";
    // Playwright's default UA advertises HeadlessChrome, which many sites block.
    const userAgent = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
    const baseContextOptions: BrowserContextOptions = {
      viewport: DEFAULT_VIEWPORT,
      deviceScaleFactor: 1,
      locale: "en-US",
      timezoneId: "UTC",
      acceptDownloads: false,
      serviceWorkers: "block",
      permissions: [],
      colorScheme: "light",
      userAgent,
    };
    let context: BrowserContext | null = null;
    if (storagePath && existsSync(storagePath)) {
      try {
        context = await browser.newContext({ ...baseContextOptions, storageState: storagePath });
      } catch (err) {
        this.logger.warn("browser storage state was unreadable; starting a fresh session", {
          err: firstLine((err as Error).message),
        });
        context = null;
      }
    }
    if (!context) context = await browser.newContext(baseContextOptions);

    const session: Session = {
      key,
      context,
      pages: new Map(),
      activeId: 0,
      nextId: 1,
      lock: Promise.resolve(),
      lastUsed: Date.now(),
      closing: false,
      storagePath,
      notes: [],
    };

    await context.route("**/*", async (route) => {
      const requestUrl = route.request().url();
      if (/^(data|blob):/i.test(requestUrl)) {
        await route.continue().catch(() => undefined);
        return;
      }
      if (!/^https?:/i.test(requestUrl)) {
        await route.abort("blockedbyclient").catch(() => undefined);
        return;
      }
      try {
        await this.guardUrl(requestUrl);
        await route.continue().catch(() => undefined);
      } catch {
        session.blockedUrl = requestUrl;
        pushNote(session, "Blocked a request to a private or internal address.");
        await route.abort("blockedbyclient").catch(() => undefined);
      }
    });
    try {
      await context.routeWebSocket(/.*/, (ws) => {
        ws.close({ code: 1008, reason: "WebSockets are disabled in M1's browser" });
      });
    } catch (err) {
      this.logger.debug("websocket routing unavailable", { err: firstLine((err as Error).message) });
    }

    context.on("page", (page) => this.registerPage(session, page));
    context.on("close", () => {
      if (this.sessions.get(key) === session) this.sessions.delete(key);
    });
    try {
      const first = await context.newPage();
      if (![...session.pages.values()].includes(first)) this.registerPage(session, first);
    } catch (err) {
      session.closing = true;
      await context.close().catch(() => undefined);
      throw err;
    }
    this.sessions.set(key, session);
    this.logger.info("browser session opened", { key: shorten(key, 80), contexts: this.sessions.size });
    return session;
  }

  private async ensureSession(key: string): Promise<Session> {
    const existing = this.sessions.get(key);
    if (existing && !existing.closing) return existing;
    let pending = this.creating.get(key);
    if (!pending) {
      pending = this.createSession(key).finally(() => this.creating.delete(key));
      this.creating.set(key, pending);
    }
    return pending;
  }

  private registerPage(session: Session, page: Page): void {
    for (const existing of session.pages.values()) {
      if (existing === page) return;
    }
    if (session.closing) {
      void page.close().catch(() => undefined);
      return;
    }
    if (session.pages.size >= this.maxTabs) {
      pushNote(session, `Closed an extra tab or popup (max ${this.maxTabs} tabs).`);
      void page.close().catch(() => undefined);
      return;
    }
    const id = session.nextId++;
    session.pages.set(id, page);
    session.activeId = id;
    page.setDefaultTimeout(ACTION_TIMEOUT_MS);
    page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
    page.on("dialog", (dialog) => {
      const message = cleanInline(dialog.message());
      const kind = dialog.type();
      const article = kind === "alert" ? "an" : "a";
      pushNote(
        session,
        `Dismissed ${article} ${kind} dialog${message ? `: "${shorten(message, 100)}"` : ""}.`,
      );
      void dialog.dismiss().catch(() => undefined);
    });
    page.on("download", (download) => {
      pushNote(session, `Blocked download "${shorten(toWellFormed(download.suggestedFilename()), 60)}".`);
      void download.cancel().catch(() => undefined);
    });
    page.on("close", () => {
      if (session.pages.get(id) !== page) return;
      session.pages.delete(id);
      if (session.activeId === id) {
        const ids = [...session.pages.keys()];
        session.activeId = ids.length > 0 ? Math.max(...ids) : 0;
      }
    });
  }

  private async activePage(session: Session): Promise<Page> {
    const page = session.pages.get(session.activeId) ?? [...session.pages.values()].at(-1);
    if (!page || page.isClosed()) {
      // A page closed underneath us and its replacement has not landed yet: open a blank one.
      if (session.closing) throw new BrowserError("That browser session was closed. Try again.");
      const fresh = await session.context.newPage();
      if (![...session.pages.values()].includes(fresh)) this.registerPage(session, fresh);
      return (session.pages.get(session.activeId) ?? fresh) as Page;
    }
    return page;
  }

  private pageForTab(session: Session, tab: number | undefined): { page: Page; id: number } {
    if (tab === undefined) {
      const id = session.activeId;
      const page = session.pages.get(id);
      if (!page || page.isClosed()) throw new BrowserError("No page is open in my browser yet.");
      return { page, id };
    }
    const page = session.pages.get(tab);
    if (!page || page.isClosed()) {
      const open = [...session.pages.keys()].join(", ") || "none";
      throw new BrowserError(`Tab ${tab} isn't open. Open tabs: ${open}.`);
    }
    return { page, id: tab };
  }

  private closeSession(session: Session, reason: string): Promise<void> {
    if (session.closePromise) return session.closePromise;
    session.closing = true;
    if (this.sessions.get(session.key) === session) this.sessions.delete(session.key);
    const previous = session.lock;
    let release!: () => void;
    session.lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    session.closePromise = (async () => {
      await previous;
      try {
        await this.persistState(session);
        await session.context.close().catch(() => undefined);
        this.logger.info("browser session closed", { key: shorten(session.key, 80), reason });
      } finally {
        release();
      }
    })();
    return session.closePromise;
  }

  private async persistState(session: Session): Promise<void> {
    if (!session.storagePath) return;
    try {
      mkdirSync(dirname(session.storagePath), { recursive: true, mode: 0o700 });
      await session.context.storageState({ path: session.storagePath });
      chmodSync(session.storagePath, 0o600);
    } catch (err) {
      this.logger.warn("could not save browser session state", { err: firstLine((err as Error).message) });
    }
  }

  private async evictOne(exceptKey: string): Promise<void> {
    let victim: Session | null = null;
    for (const session of this.sessions.values()) {
      if (session.key === exceptKey) continue;
      if (!victim || session.lastUsed < victim.lastUsed) victim = session;
    }
    if (!victim) {
      for (const session of this.sessions.values()) {
        if (!victim || session.lastUsed < victim.lastUsed) victim = session;
      }
    }
    if (victim) await this.closeSession(victim, "evicted");
  }

  private async sweepIdle(): Promise<void> {
    const cutoff = Date.now() - this.idleMs;
    for (const session of [...this.sessions.values()]) {
      if (session.lastUsed < cutoff && !session.closing) {
        await this.closeSession(session, "idle").catch((err) =>
          this.logger.warn("browser idle cleanup failed", { err: firstLine((err as Error).message) }),
        );
      }
    }
  }

  private async exclusive<T>(session: Session, fn: () => Promise<T>): Promise<T> {
    const previous = session.lock;
    let release!: () => void;
    session.lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** Close this channel's browser session (saves its cookies/localStorage first). */
  async close(key: string): Promise<void> {
    const session = this.sessions.get(key);
    if (session) await this.closeSession(session, "requested");
  }

  /** Close every session and the Chromium process (for clean shutdown). */
  async closeAll(): Promise<void> {
    this.shuttingDown = true;
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
    const sessions = [...this.sessions.values()];
    await Promise.allSettled(sessions.map((session) => this.closeSession(session, "shutdown")));
    const pending = this.launching;
    if (pending) await pending.catch(() => undefined);
    const browser = this.browser;
    this.browser = null;
    if (browser) await browser.close().catch(() => undefined);
  }

  // ---- actions --------------------------------------------------------------------------

  async action(key: string, input: BrowserActionInput): Promise<BrowserActionResult> {
    const action = input.action;
    if (action === "close") {
      const existing = this.sessions.get(key);
      if (existing) await this.closeSession(existing, "requested");
      return {
        action: "close",
        closed: true,
        url: "",
        title: "",
        text: "",
        elements: [],
        tabs: [],
        note: "Closed my browser tabs for this channel.",
      };
    }
    const session = await this.ensureSession(key);
    return this.exclusive(session, async () => {
      if (session.closing) throw new BrowserError("That browser session was closed. Try again.");
      session.lastUsed = Date.now();
      session.notes = [];
      session.blockedUrl = undefined;
      try {
        const result = await this.execute(session, input);
        return fitBrowserResult(this.mergeNotes(session, result));
      } catch (err) {
        throw this.toBrowserError(err, input, session);
      } finally {
        session.lastUsed = Date.now();
      }
    });
  }

  private mergeNotes(session: Session, result: BrowserActionResult): BrowserActionResult {
    if (session.notes.length === 0) return result;
    const note = [result.note, ...session.notes].filter(Boolean).join(" ");
    return { ...result, note };
  }

  private async execute(session: Session, input: BrowserActionInput): Promise<BrowserActionResult> {
    const action = input.action;
    const done = async (
      page: Page,
      extra: Partial<BrowserActionResult> = {},
      snapshotOpts: { maxChars?: number; maxElements?: number } = {},
    ): Promise<BrowserActionResult> => {
      const snap = await this.snapshot(session, page, snapshotOpts);
      return { action, ...snap, ...extra };
    };

    switch (action) {
      case "read": {
        const page = await this.activePage(session);
        const maxChars = Math.max(300, Math.min(4_000, Math.floor(Number(input.max_chars ?? 2_000))));
        return done(page, {}, { maxChars, maxElements: 30 });
      }
      case "tabs": {
        const page = await this.activePage(session);
        return done(page);
      }
      case "open": {
        const raw = String(input.url ?? "").trim();
        if (!raw) throw new BrowserError("Give me a URL to open.");
        const target = await this.guardUrl(raw);
        const page = await this.activePage(session);
        const status = await this.goto(page, target);
        if (status >= 400) pushNote(session, `The page returned HTTP ${status}.`);
        await this.settle(page);
        return done(page, {}, { maxChars: 2_200 });
      }
      case "search": {
        const query = cleanInline(String(input.query ?? "")).slice(0, 300);
        if (!query) throw new BrowserError("Give me something to search for.");
        const page = await this.activePage(session);
        const found = await this.search(session, page, query);
        return done(page, { query, engine: found.engine, results: found.results }, { maxChars: 900, maxElements: 18 });
      }
      case "click": {
        const page = await this.activePage(session);
        const target = await this.resolveTarget(page, input, "click");
        const beforeActive = session.activeId;
        await target.click({ timeout: ACTION_TIMEOUT_MS });
        await this.afterInteraction(session, page, beforeActive);
        return done(await this.activePage(session), {}, { maxChars: 1_800 });
      }
      case "type": {
        if (typeof input.text !== "string") {
          throw new BrowserError("Tell me what text to type (pass text, even if it's empty to clear a field).");
        }
        const text = toWellFormed(input.text).slice(0, 2_000);
        const page = await this.activePage(session);
        const target = await this.resolveTarget(page, input, "type");
        await target.fill(text, { timeout: ACTION_TIMEOUT_MS });
        const beforeActive = session.activeId;
        if (input.submit) {
          await target.press("Enter", { timeout: ACTION_TIMEOUT_MS });
        }
        await this.afterInteraction(session, page, beforeActive, input.submit ? 800 : 250);
        return done(await this.activePage(session), {}, { maxChars: 1_800 });
      }
      case "press": {
        const key = String(input.key ?? "").trim();
        if (!key) throw new BrowserError("Tell me which key to press (e.g. Enter, Escape, Tab, PageDown).");
        if (key.length > 40) throw new BrowserError("That key name is too long.");
        const page = await this.activePage(session);
        const beforeActive = session.activeId;
        await page.keyboard.press(key);
        await this.afterInteraction(session, page, beforeActive, 800);
        return done(await this.activePage(session), {}, { maxChars: 1_800 });
      }
      case "scroll": {
        const page = await this.activePage(session);
        const direction = String(input.direction ?? "down").toLowerCase();
        if (!["up", "down", "left", "right", "top", "bottom"].includes(direction)) {
          throw new BrowserError("Direction must be up, down, left, right, top, or bottom.");
        }
        const amount = Math.max(100, Math.min(5_000, Math.floor(Number(input.amount ?? 600))));
        await page.evaluate(
          ({ dir, px }) => {
            const scroller = document.scrollingElement ?? document.documentElement;
            if (dir === "top") window.scrollTo(0, 0);
            else if (dir === "bottom") window.scrollTo(0, Math.max(scroller?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0));
            else if (dir === "up") window.scrollBy(0, -px);
            else if (dir === "down") window.scrollBy(0, px);
            else if (dir === "left") window.scrollBy(-px, 0);
            else if (dir === "right") window.scrollBy(px, 0);
          },
          { dir: direction, px: amount },
        );
        await page.waitForTimeout(250);
        return done(page);
      }
      case "back": {
        const page = await this.activePage(session);
        const resp = await page.goBack({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
        if (!resp) {
          pushNote(session, "There is no earlier page in this tab's history.");
        } else {
          if (resp.status() >= 400) pushNote(session, `The page returned HTTP ${resp.status()}.`);
          await this.settle(page);
        }
        return done(page, {}, { maxChars: 2_000 });
      }
      case "forward": {
        const page = await this.activePage(session);
        const resp = await page.goForward({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
        if (!resp) {
          pushNote(session, "There is no later page in this tab's history.");
        } else {
          if (resp.status() >= 400) pushNote(session, `The page returned HTTP ${resp.status()}.`);
          await this.settle(page);
        }
        return done(page, {}, { maxChars: 2_000 });
      }
      case "reload": {
        const page = await this.activePage(session);
        const resp = await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
        if (resp && resp.status() >= 400) pushNote(session, `The page returned HTTP ${resp.status()}.`);
        await this.settle(page);
        return done(page, {}, { maxChars: 2_000 });
      }
      case "new_tab": {
        if (session.pages.size >= this.maxTabs) {
          throw new BrowserError(`I already have ${this.maxTabs} tabs open. Close one first with action=close_tab.`);
        }
        const raw = String(input.url ?? "").trim();
        const target = raw ? await this.guardUrl(raw) : null;
        const fresh = await session.context.newPage();
        if (![...session.pages.values()].includes(fresh)) this.registerPage(session, fresh);
        if (target) {
          const status = await this.goto(fresh, target);
          if (status >= 400) pushNote(session, `The page returned HTTP ${status}.`);
          await this.settle(fresh);
        }
        pushNote(session, "Opened a new tab.");
        return done(fresh, {}, { maxChars: 2_000 });
      }
      case "switch_tab": {
        if (typeof input.tab !== "number") throw new BrowserError("Tell me which tab id to switch to (see the tabs list).");
        const { page, id } = this.pageForTab(session, input.tab);
        session.activeId = id;
        await page.bringToFront().catch(() => undefined);
        pushNote(session, `Switched to tab ${id}.`);
        return done(page, {}, { maxChars: 2_000 });
      }
      case "close_tab": {
        const { page, id } = this.pageForTab(session, typeof input.tab === "number" ? input.tab : undefined);
        await page.close();
        pushNote(session, `Closed tab ${id}.`);
        if (session.pages.size === 0) {
          const fresh = await session.context.newPage();
          if (![...session.pages.values()].includes(fresh)) this.registerPage(session, fresh);
        }
        // The close event updates activeId; make sure the replacement page is registered.
        const active = await this.activePage(session);
        return done(active, {}, { maxChars: 1_800 });
      }
      case "wait": {
        const page = await this.activePage(session);
        const selector = String(input.selector ?? "").trim();
        if (selector) {
          let locator: Locator;
          try {
            locator = page.locator(selector).filter({ visible: true }).first();
          } catch (err) {
            throw new BrowserError(`That CSS selector isn't valid: ${firstLine((err as Error).message, 100)}`);
          }
          if ((await locator.count()) === 0) {
            throw new BrowserError(`No visible element matches selector "${shorten(selector, 80)}".`);
          }
          await locator.waitFor({ state: "visible", timeout: ACTION_TIMEOUT_MS });
        } else {
          const ms = Math.max(0, Math.min(10_000, Math.floor(Number(input.ms ?? 1_000))));
          await page.waitForTimeout(ms);
        }
        return done(page, {}, { maxChars: 2_000 });
      }
      default:
        throw new BrowserError(`Unknown browser action "${String(action)}".`);
    }
  }

  // ---- navigation / interaction helpers -------------------------------------------------

  private async goto(page: Page, url: string): Promise<number> {
    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
    return resp?.status() ?? 0;
  }

  private async settle(page: Page, idleMs = 1_000): Promise<void> {
    await page.waitForLoadState("domcontentloaded", { timeout: 2_500 }).catch(() => undefined);
    if (idleMs > 0) await page.waitForLoadState("networkidle", { timeout: idleMs }).catch(() => undefined);
    await page.waitForTimeout(120).catch(() => undefined);
  }

  private async afterInteraction(
    session: Session,
    original: Page,
    beforeActive: number,
    idleMs = 500,
  ): Promise<void> {
    if (session.activeId !== beforeActive) {
      const fresh = await this.activePage(session);
      await fresh.waitForLoadState("domcontentloaded", { timeout: 8_000 }).catch(() => undefined);
      await this.settle(fresh, Math.min(idleMs, 700));
      pushNote(session, "Opened a new tab.");
      return;
    }
    const active = original.isClosed() ? await this.activePage(session) : original;
    await active.waitForTimeout(200).catch(() => undefined);
    await this.settle(active, idleMs);
  }

  private async resolveTarget(page: Page, input: BrowserActionInput, mode: "click" | "type"): Promise<Locator> {
    const ref = String(input.ref ?? "").trim().toLowerCase();
    if (ref) {
      let normalized: string;
      if (/^\d+$/.test(ref)) normalized = `e${ref}`;
      else if (/^e\d+$/.test(ref)) normalized = ref;
      else throw new BrowserError("That ref doesn't look right. Use a ref like e3 from the latest browser snapshot.");
      const locator = page.locator(`[data-m1-ref="${normalized}"]`).first();
      if ((await locator.count()) === 0) {
        throw new BrowserError(`Element ${normalized} isn't on the page anymore. Run browser action=read to get fresh refs.`);
      }
      return locator;
    }

    const selector = String(input.selector ?? "").trim();
    if (selector) {
      let locator: Locator;
      try {
        locator = page.locator(selector).filter({ visible: true }).first();
        if ((await locator.count()) === 0) {
          throw new BrowserError(`No visible element matches selector "${shorten(selector, 80)}".`);
        }
      } catch (err) {
        if (err instanceof BrowserError) throw err;
        throw new BrowserError(`That CSS selector isn't valid: ${firstLine((err as Error).message, 100)}`);
      }
      return locator;
    }

    const label = cleanInline(String(input.label ?? "")).slice(0, 120);
    if (label) {
      const roles: Array<"link" | "button" | "textbox" | "searchbox" | "menuitem" | "tab" | "checkbox" | "option"> =
        mode === "type"
          ? ["textbox", "searchbox", "link", "button", "menuitem", "tab", "checkbox", "option"]
          : ["link", "button", "textbox", "searchbox", "menuitem", "tab", "checkbox", "option"];
      for (const role of roles) {
        const locator = page.getByRole(role, { name: label, exact: false }).filter({ visible: true }).first();
        if ((await locator.count()) > 0) return locator;
      }
      if (mode === "type") {
        const byPlaceholder = page.getByPlaceholder(label, { exact: false }).filter({ visible: true }).first();
        if ((await byPlaceholder.count()) > 0) return byPlaceholder;
      }
      const byText = page.getByText(label, { exact: false }).filter({ visible: true }).first();
      if (mode === "click" && (await byText.count()) > 0) return byText;
      throw new BrowserError(
        `No visible ${mode === "type" ? "field" : "link or button"} matching "${shorten(label, 60)}" was found. Run browser action=read for fresh refs.`,
      );
    }

    throw new BrowserError(
      mode === "type"
        ? "Tell me which field to type into: pass ref (like e3), selector, or label."
        : "Tell me what to click: pass ref (like e3), selector, or label.",
    );
  }

  // ---- search ---------------------------------------------------------------------------

  private async search(
    session: Session,
    page: Page,
    query: string,
  ): Promise<{ engine: string; results: BrowserSearchResult[] }> {
    // DuckDuckGo's HTML endpoint is lightweight and works well headless; Bing is the fallback.
    const engines: Array<{ engine: string; url: (q: string) => string }> = [
      {
        engine: "duckduckgo",
        url: (q) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`,
      },
      {
        engine: "bing",
        url: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}&count=10&setlang=en&cc=US`,
      },
    ];
    let lastErr: unknown;
    for (const eng of engines) {
      try {
        const safe = await this.guardUrl(eng.url(query));
        await this.goto(page, safe);
        await this.settle(page, 1_200);
        await page.waitForTimeout(250).catch(() => undefined);
        const raw = await extractSearchResults(page);
        const results: BrowserSearchResult[] = [];
        const seen = new Set<string>();
        for (const hit of raw) {
          const title = cleanInline(hit.title).slice(0, 120);
          let url = cleanInline(hit.url);
          url = resolveSearchResultUrl(url);
          if (!/^https?:\/\//i.test(url)) continue;
          if (isSearchAdRedirect(url)) continue;
          if (seen.has(url)) continue;
          seen.add(url);
          results.push({
            title: title || shorten(url, 100),
            url: url.slice(0, 260),
            snippet: cleanInline(hit.snippet).slice(0, 180),
          });
          if (results.length >= 6) break;
        }
        if (results.length > 0) return { engine: eng.engine, results };
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr) throw lastErr;
    throw new BrowserError("My search didn't return any results. Try different keywords or open a site URL directly.");
  }

  // ---- snapshots / tabs -----------------------------------------------------------------

  private async snapshot(
    session: Session,
    page: Page,
    opts: { maxChars?: number; maxElements?: number } = {},
  ): Promise<BrowserSnapshot> {
    const maxChars = Math.max(120, Math.min(4_000, Math.floor(opts.maxChars ?? 2_000)));
    const maxElements = Math.max(0, Math.min(40, Math.floor(opts.maxElements ?? 24)));
    let raw: ExtractedPage;
    try {
      raw = await extractPage(page, maxChars, maxElements);
    } catch (err) {
      if (page.isClosed()) throw new BrowserError("That tab was closed while I was reading it. Try again.");
      throw err;
    }
    const url = safeText(raw.url || page.url() || "", 500);
    const title = safeText(raw.title || "", 160);
    const tabs = await this.listTabs(session, page, url, title);
    const snapshot: BrowserSnapshot = {
      url,
      title,
      text: toWellFormed(raw.text || ""),
      elements: raw.elements.map((el) => ({
        ref: el.ref,
        role: el.role,
        name: toWellFormed(el.name || ""),
        ...(el.href ? { href: toWellFormed(el.href) } : {}),
        ...(el.value ? { value: toWellFormed(el.value) } : {}),
        ...(el.checked ? { checked: true } : {}),
        ...(el.disabled ? { disabled: true } : {}),
      })),
      tabs,
      scroll: raw.scroll,
    };
    if (raw.truncated || raw.text.length > maxChars) snapshot.truncated = true;
    return snapshot;
  }

  private async listTabs(
    session: Session,
    activePage: Page,
    activeUrl: string,
    activeTitle: string,
  ): Promise<BrowserTab[]> {
    const tabs: BrowserTab[] = [];
    const entries = [...session.pages.entries()].sort((a, b) => a[0] - b[0]);
    for (const [id, page] of entries) {
      if (page.isClosed()) continue;
      const active = page === activePage;
      let url = active ? activeUrl : page.url();
      let title = active ? activeTitle : "";
      if (!active) {
        try {
          title = await page.title();
        } catch {
          title = "";
        }
      }
      tabs.push({
        id,
        active,
        title: safeText(title, 80),
        url: safeText(url, 180),
      });
    }
    return tabs;
  }

  // ---- screenshots ----------------------------------------------------------------------

  async screenshot(key: string, opts: BrowserScreenshotOptions = {}): Promise<BrowserScreenshot> {
    const session = await this.ensureSession(key);
    return this.exclusive(session, async () => {
      if (session.closing) throw new BrowserError("That browser session was closed. Try again.");
      session.lastUsed = Date.now();
      try {
        const { page, id } = this.pageForTab(session, opts.tab);
        const meta = await page.evaluate(() => {
          const doc = document.scrollingElement ?? document.documentElement;
          return {
            width: Math.max(1, Math.round(window.innerWidth || 1280)),
            viewportHeight: Math.max(1, Math.round(window.innerHeight || 720)),
            height: Math.max(
              Math.round(doc?.scrollHeight ?? 0),
              Math.round(document.body?.scrollHeight ?? 0),
              Math.round(window.innerHeight || 720),
            ),
          };
        });
        const fullPage = opts.fullPage === true;
        let useFullPage = fullPage;
        let clip: { x: number; y: number; width: number; height: number } | undefined;
        let clipped = false;
        if (fullPage && meta.height > MAX_FULL_PAGE_HEIGHT) {
          clipped = true;
          useFullPage = false;
          clip = { x: 0, y: 0, width: meta.width, height: MAX_FULL_PAGE_HEIGHT };
        }
        const shotOpts = { animations: "disabled" as const, caret: "hide" as const, timeout: 15_000 };
        let buffer: Buffer;
        if (clip) {
          buffer = await page.screenshot({ ...shotOpts, type: "png", clip });
        } else {
          buffer = await page.screenshot({ ...shotOpts, type: "png", fullPage: useFullPage });
        }
        let ext = "png";
        let finalClip = clip;
        let finalFullPage = useFullPage;
        if (buffer.length > MAX_SCREENSHOT_BYTES) {
          ext = "jpg";
          if (finalClip) {
            buffer = await page.screenshot({ ...shotOpts, type: "jpeg", quality: 80, clip: finalClip });
          } else {
            buffer = await page.screenshot({ ...shotOpts, type: "jpeg", quality: 80, fullPage: finalFullPage });
          }
        }
        const title = safeText(await page.title().catch(() => ""), 160);
        const url = safeText(page.url() || "", 500);
        const height = clipped
          ? MAX_FULL_PAGE_HEIGHT
          : finalFullPage
            ? meta.height
            : meta.viewportHeight;
        return {
          buffer,
          filename: `browser-${Date.now()}.${ext}`,
          bytes: buffer.length,
          width: meta.width,
          height,
          fullPage: fullPage && !clipped,
          clipped,
          url,
          title,
          tab: id,
        };
      } catch (err) {
        throw this.toBrowserError(err, { action: "read" }, session);
      } finally {
        session.lastUsed = Date.now();
      }
    });
  }

  // ---- error translation ----------------------------------------------------------------

  private toBrowserError(err: unknown, input: BrowserActionInput, session?: Session): BrowserError {
    if (err instanceof BrowserError) return err;
    if (err instanceof BrowserUrlError) return new BrowserError(err.message);
    const msg = stripAnsi(err instanceof Error ? err.message : String(err));
    const action = input.action;
    const navigationAction = ["open", "search", "new_tab", "back", "forward", "reload"].includes(action);

    if (
      session?.blockedUrl &&
      (navigationAction ||
        /ERR_BLOCKED|ERR_FAILED|ERR_ABORTED|ERR_INVALID|net::/i.test(msg))
    ) {
      return new BrowserError("I can't open private or internal addresses, so that request was blocked.");
    }
    if (/Timeout \d+ms exceeded|TimeoutError|timed out/i.test(msg)) {
      if (action === "click") {
        return new BrowserError(
          "Clicking that took too long. Run browser action=read for fresh refs, or check the selector/label.",
        );
      }
      if (action === "type") {
        return new BrowserError(
          "Typing there took too long. Run browser action=read for fresh refs, or check the selector/label.",
        );
      }
      if (action === "wait") {
        return new BrowserError("That element never appeared within 10 seconds.");
      }
      return new BrowserError("That page took too long to respond. Try again or use a different site.");
    }
    if (/ERR_NAME_NOT_RESOLVED/i.test(msg)) {
      return new BrowserError("I couldn't resolve that domain. Check the spelling and try again.");
    }
    if (/ERR_CONNECTION_REFUSED/i.test(msg)) return new BrowserError("That site refused the connection.");
    if (/ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_EMPTY_RESPONSE/i.test(msg)) {
      return new BrowserError("The site closed the connection unexpectedly.");
    }
    if (/ERR_BLOCKED_BY_CLIENT|ERR_BLOCKED_BY_RESPONSE/i.test(msg)) {
      return new BrowserError("I can't open private or internal addresses, so that request was blocked.");
    }
    if (/ERR_ABORTED/i.test(msg)) {
      return new BrowserError("The navigation was interrupted before the page finished loading.");
    }
    if (/ERR_CERT_|SSL|TLS/i.test(msg)) {
      return new BrowserError("That site has a certificate or secure-connection problem.");
    }
    if (/Target page, context or browser has been closed|Target closed|browser has been closed/i.test(msg)) {
      return new BrowserError("The browser or tab was closed while I was using it. Try again.");
    }
    if (/Unknown key/i.test(msg)) {
      return new BrowserError("I don't know that key name. Try Enter, Escape, Tab, PageDown, or Control+A.");
    }
    if (/not a valid selector|Unexpected token|SyntaxError|Malformed value/i.test(msg)) {
      return new BrowserError(`That selector isn't valid: ${firstLine(msg, 100)}`);
    }
    return new BrowserError(`Browser action failed: ${firstLine(msg, 220)}`);
  }
}

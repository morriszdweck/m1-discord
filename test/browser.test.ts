import { describe, expect, test } from "bun:test";
import { runTool } from "../src/agent/loop.js";
import {
  BrowserError,
  fitBrowserResult,
  resolveBingResultUrl,
  resolveDuckDuckGoResultUrl,
  resolveSearchResultUrl,
  type BrowserActionInput,
  type BrowserActionResult,
  type BrowserController,
  type BrowserScreenshot,
  type BrowserScreenshotOptions,
  type BrowserStatus,
} from "../src/browser/manager.js";
import {
  BrowserUrlError,
  checkPublicUrl,
  isPrivateAddress,
  normalizeBrowserUrl,
  type LookupFn,
} from "../src/browser/url.js";
import { toolSpecs } from "../src/discord/tools/index.js";
import type { ToolContext } from "../src/discord/tools/types.js";
import { defaultGuildConfig } from "../src/store.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

describe("browser URL safety", () => {
  test("isPrivateAddress catches loopback, private, link-local, CGNAT, reserved and IPv6 local ranges", () => {
    for (const ip of [
      "127.0.0.1", "127.9.9.9", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.225",
      "169.254.169.254", "100.64.1.2", "100.127.255.254", "0.0.0.0", "224.0.0.1", "255.255.255.255",
      "192.0.2.1", "198.18.0.1", "203.0.113.5", "::1", "::", "fe80::1", "fc00::1", "fd12::1",
      "ff02::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "2001:db8::1", "2002:7f00:1::1",
    ]) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
      expect(isPrivateAddress(ip)).toBe(false);
    }
  });

  test("normalizeBrowserUrl accepts bare domains and http(s) only, rejecting credentials and other schemes", () => {
    expect(normalizeBrowserUrl("example.com")).toBe("https://example.com/");
    expect(normalizeBrowserUrl("  example.com/path?q=1  ")).toBe("https://example.com/path?q=1");
    expect(normalizeBrowserUrl("http://example.com/a")).toBe("http://example.com/a");
    for (const bad of ["", "   ", "ftp://example.com/file", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi"]) {
      expect(() => normalizeBrowserUrl(bad)).toThrow(BrowserUrlError);
    }
    expect(() => normalizeBrowserUrl("https://user:pass@example.com/")).toThrow(/username or password/);
    expect(() => normalizeBrowserUrl("http://")).toThrow(BrowserUrlError);
  });

  test("checkPublicUrl resolves hosts and rejects private, mixed, local, single-label and unresolvable targets", async () => {
    const lookup: LookupFn = async (host) => {
      if (host === "public.test") return [{ address: "93.184.216.34" }];
      if (host === "private.test") return [{ address: "192.168.1.10" }];
      if (host === "mixed.test") return [{ address: "93.184.216.34" }, { address: "127.0.0.1" }];
      if (host === "v6local.test") return [{ address: "fd00::1" }];
      throw new Error("ENOTFOUND");
    };
    expect(await checkPublicUrl("public.test/page", lookup)).toBe("https://public.test/page");
    expect(await checkPublicUrl("http://93.184.216.34/", lookup)).toBe("http://93.184.216.34/");

    for (const url of [
      "https://private.test/",
      "https://mixed.test/",
      "https://v6local.test/",
      "http://127.0.0.1:8790/health",
      "http://localhost/",
      "http://foo.local/",
      "http://metadata.google.internal/",
      "http://router/",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]/",
    ]) {
      await expect(checkPublicUrl(url, lookup)).rejects.toThrow(/private or internal/);
    }
    await expect(checkPublicUrl("https://missing.test/", lookup)).rejects.toThrow(/couldn't resolve/i);
  });

  test("Bing redirect URLs decode back to the destination, other URLs are untouched", () => {
    const target = "https://example.com/story?x=1&y=2";
    const encoded = Buffer.from(target, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
    const wrapped = `https://www.bing.com/ck/a?!&&p=abc&u=a1${encoded}&ntb=1`;
    expect(resolveBingResultUrl(wrapped)).toBe(target);
    expect(resolveBingResultUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(resolveBingResultUrl("https://www.bing.com/ck/a?u=zzz")).toBe("https://www.bing.com/ck/a?u=zzz");

    const ddg = "https://duckduckgo.com/l/?uddg=https%3A%2F%2Fopenai.com%2F&rut=abc";
    expect(resolveDuckDuckGoResultUrl(ddg)).toBe("https://openai.com/");
    expect(resolveDuckDuckGoResultUrl("https://example.com/")).toBe("https://example.com/");
    expect(resolveSearchResultUrl(ddg)).toBe("https://openai.com/");
  });
});

describe("browser result fitting", () => {
  test("keeps the JSON result under the 4,800-char budget while preserving freshness and tabs", () => {
    const big: BrowserActionResult = {
      action: "read",
      url: "https://example.com/",
      title: "Example",
      text: "word ".repeat(4_000),
      elements: Array.from({ length: 40 }, (_, i) => ({
        ref: `e${i + 1}`,
        role: "link",
        name: `Link number ${i + 1} with a long label`,
        href: `https://example.com/${i + 1}/some/long/path`,
      })),
      tabs: [
        { id: 1, active: true, title: "Example", url: "https://example.com/" },
        { id: 2, active: false, title: "Other", url: "https://other.example/" },
      ],
    };
    const fitted = fitBrowserResult(big);
    const raw = JSON.stringify(fitted);
    expect(raw.length).toBeLessThanOrEqual(4_800);
    expect(fitted.truncated).toBe(true);
    expect(fitted.text.length).toBeGreaterThan(150);
    expect(JSON.parse(raw).action).toBe("read");
    expect(fitted.tabs).toHaveLength(2);
    expect(fitted.elements[0]?.ref).toBe("e1");
    expect(big.text.length).toBe(20_000); // input not mutated
  });

  test("never splits surrogate pairs while trimming", () => {
    const emoji = "😀".repeat(5_000);
    const fitted = fitBrowserResult({
      action: "read",
      url: "https://example.com/",
      title: "Emoji",
      text: emoji,
      elements: [],
      tabs: [],
    });
    expect(JSON.stringify(fitted).length).toBeLessThanOrEqual(4_800);
    expect(Buffer.from(fitted.text, "utf8").toString("utf8")).toBe(fitted.text);
  });
});

class FakeBrowser implements BrowserController {
  calls: Array<{ key: string; input: BrowserActionInput }> = [];
  screenshotCalls: Array<{ key: string; opts?: BrowserScreenshotOptions }> = [];
  failWith: Error | null = null;
  screenshotFail: Error | null = null;
  shot: BrowserScreenshot = {
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]),
    filename: "browser-1.png",
    bytes: 11,
    width: 1280,
    height: 720,
    fullPage: false,
    clipped: false,
    url: "https://example.com/page",
    title: "Example *Title*",
    tab: 1,
  };

  async action(key: string, input: BrowserActionInput): Promise<BrowserActionResult> {
    this.calls.push({ key, input });
    if (this.failWith) throw this.failWith;
    return {
      action: input.action,
      url: "https://example.com/",
      title: "Example Domain",
      text: "Example text",
      elements: [{ ref: "e1", role: "link", name: "More information", href: "https://iana.org/" }],
      tabs: [{ id: 1, active: true, title: "Example Domain", url: "https://example.com/" }],
      scroll: { y: 0, height: 720, viewport: 720 },
    };
  }

  async screenshot(key: string, opts?: BrowserScreenshotOptions): Promise<BrowserScreenshot> {
    this.screenshotCalls.push({ key, opts });
    if (this.screenshotFail) throw this.screenshotFail;
    return this.shot;
  }

  async close(): Promise<void> {}

  status(): BrowserStatus {
    return { running: false, contexts: 0, tabs: 0, executable: "/usr/bin/chromium" };
  }
}

function makeCtx(browser: FakeBrowser | undefined, over: { send?: unknown; isTextBased?: () => boolean } = {}): ToolContext {
  return {
    client: { user: { id: "bot-1" } },
    guild: null,
    guildId: "g1",
    channel: {
      id: "c1",
      isTextBased: over.isTextBased ?? (() => true),
      send: over.send ?? (async () => ({ id: "sent-1" })),
    },
    channelId: "c1",
    member: null,
    userId: "u1",
    userName: "alice",
    isOwner: false,
    isTrusted: false,
    config: defaultGuildConfig("g1"),
    store: {} as never,
    dmThrottle: {} as never,
    browser,
    logger: quiet as never,
    requestId: "r-test",
    addPending: async () => {
      throw new Error("not expected");
    },
  } as unknown as ToolContext;
}

describe("browser tools", () => {
  test("replaces the old web tools, keeps the 54-tool total, and hides screenshots from read-only runs", () => {
    const names = toolSpecs(false).map((t) => t.function.name);
    expect(names).toHaveLength(54);
    expect(names).toContain("browser");
    expect(names).toContain("browser_screenshot");
    expect(names).not.toContain("web_search");
    expect(names).not.toContain("web_fetch");
    const readOnly = toolSpecs(true).map((t) => t.function.name);
    expect(readOnly).toContain("browser");
    expect(readOnly).not.toContain("browser_screenshot");
  });

  test("browser forwards validated actions with the channel session key", async () => {
    const browser = new FakeBrowser();
    const ctx = makeCtx(browser);
    const out = await runTool(ctx, "browser", { action: "open", url: "https://example.com", extra: "ignored" });
    expect(out.result.ok).toBe(true);
    expect(browser.calls[0]).toEqual({ key: "g1:c1", input: { action: "open", url: "https://example.com" } });
    if (out.result.ok) {
      expect(out.result.data).toMatchObject({ action: "open", url: "https://example.com/", title: "Example Domain" });
    }

    await runTool(ctx, "browser", { action: "click", ref: "e1", submit: true });
    expect(browser.calls[1]?.input).toEqual({ action: "click", ref: "e1", submit: true });
    await runTool(ctx, "browser", { action: "search", query: "m1 browser" });
    expect(browser.calls[2]?.input.action).toBe("search");
  });

  test("invalid arguments and browser errors are returned as tool errors", async () => {
    const browser = new FakeBrowser();
    const ctx = makeCtx(browser);

    const missing = (await runTool(ctx, "browser", {})).result;
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toMatch(/Invalid arguments.*action/);

    const badAction = (await runTool(ctx, "browser", { action: "launch" })).result;
    expect(badAction.ok).toBe(false);
    if (!badAction.ok) expect(badAction.error).toMatch(/Invalid arguments.*action/);

    const badAmount = (await runTool(ctx, "browser", { action: "scroll", amount: 99999 })).result;
    expect(badAmount.ok).toBe(false);
    if (!badAmount.ok) expect(badAmount.error).toMatch(/amount/);
    expect(browser.calls).toHaveLength(0);

    browser.failWith = new BrowserError("I can't open private or internal addresses.");
    const failed = (await runTool(ctx, "browser", { action: "open", url: "http://127.0.0.1" })).result;
    expect(failed).toEqual({ ok: false, error: "I can't open private or internal addresses." });

    const none = (await runTool(makeCtx(undefined), "browser", { action: "read" })).result;
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.error).toContain("browser isn't available");
  });

  test("browser_screenshot posts the PNG to this channel with a safe caption and mentions disabled", async () => {
    const browser = new FakeBrowser();
    const sent: unknown[] = [];
    const ctx = makeCtx(browser, {
      send: async (opts: unknown) => {
        sent.push(opts);
        return { id: "shot-msg-1" };
      },
    });
    const readOnly = (await runTool(ctx, "browser_screenshot", {}, { readOnly: true })).result;
    expect(readOnly.ok).toBe(false);
    if (!readOnly.ok) expect(readOnly.error).toMatch(/read-only check-up run/);
    expect(browser.screenshotCalls).toHaveLength(0);

    const out = await runTool(ctx, "browser_screenshot", { full_page: true, tab: 2 });
    expect(out.result.ok).toBe(true);
    expect(browser.screenshotCalls[0]).toEqual({ key: "g1:c1", opts: { fullPage: true, tab: 2 } });
    expect(sent).toHaveLength(1);
    const payload = sent[0] as {
      content: string;
      files: Array<{ attachment: Buffer; name: string }>;
      allowedMentions: unknown;
    };
    expect(payload.content).toBe("**Example Title**\n<https://example.com/page>");
    expect(payload.files[0]?.name).toBe("browser-1.png");
    expect(Buffer.isBuffer(payload.files[0]?.attachment)).toBe(true);
    expect(payload.allowedMentions).toEqual({ parse: [] });
    if (out.result.ok) {
      expect(out.result.data).toMatchObject({
        sent: true,
        message_id: "shot-msg-1",
        filename: "browser-1.png",
        width: 1280,
        height: 720,
        full_page: false,
        tab: 1,
      });
    }
  });

  test("handles clipped screenshots, blank titles, send failures, non-text channels and browser errors", async () => {
    const browser = new FakeBrowser();
    browser.shot = {
      ...browser.shot,
      title: "",
      url: "about:blank",
      fullPage: false,
      clipped: true,
      height: 4_000,
      filename: "browser-2.png",
    };
    const sent: Array<{ content: string }> = [];
    const ctx = makeCtx(browser, {
      send: async (opts: unknown) => {
        sent.push(opts as { content: string });
        return { id: "m2" };
      },
    });
    const clipped = await runTool(ctx, "browser_screenshot", {});
    expect(clipped.result.ok).toBe(true);
    expect(sent[0]?.content).toBe("about:blank");
    if (clipped.result.ok) {
      expect(clipped.result.data).toMatchObject({ clipped_to_4000px: true, height: 4_000 });
      expect((clipped.result.data as { note?: string }).note).toContain("taller than 4000px");
    }

    const failingSend = makeCtx(new FakeBrowser(), {
      send: async () => {
        throw new Error("Missing Permissions");
      },
    });
    const noPerm = (await runTool(failingSend, "browser_screenshot", {})).result;
    expect(noPerm.ok).toBe(false);
    if (!noPerm.ok) expect(noPerm.error).toContain("Couldn't post the screenshot: Missing Permissions");

    const notText = makeCtx(new FakeBrowser(), { isTextBased: () => false });
    const notTextOut = (await runTool(notText, "browser_screenshot", {})).result;
    expect(notTextOut.ok).toBe(false);
    if (!notTextOut.ok) expect(notTextOut.error).toContain("can't post files");

    browser.screenshotFail = new BrowserError("No page is open.");
    const failBrowser = (await runTool(makeCtx(browser), "browser_screenshot", {})).result;
    expect(failBrowser).toEqual({ ok: false, error: "No page is open." });
  });
});

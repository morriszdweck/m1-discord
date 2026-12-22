import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserManager } from "../src/browser/manager.js";
import { normalizeBrowserUrl } from "../src/browser/url.js";

/**
 * Real-Chromium integration tests. They run against a local HTTP server via a test-only
 * permissive URL guard, so they stay offline. Skipped automatically when no Chromium is found
 * (set BROWSER_TEST_EXECUTABLE to point at one).
 */

function findTestExecutable(): string | null {
  const configured = process.env.BROWSER_TEST_EXECUTABLE?.trim() || process.env.BROWSER_EXECUTABLE?.trim();
  if (configured && existsSync(configured)) return configured;
  for (const path of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"]) {
    if (existsSync(path)) return path;
  }
  const home = process.env.HOME;
  if (home && process.platform === "darwin") {
    const cache = join(home, "Library/Caches/ms-playwright");
    try {
      const dirs = readdirSync(cache)
        .filter((name) => /^chromium-\d+$/.test(name))
        .sort()
        .reverse();
      for (const dir of dirs) {
        const candidate = join(
          cache,
          dir,
          "chrome-mac-arm64",
          "Google Chrome for Testing.app",
          "Contents",
          "MacOS",
          "Google Chrome for Testing",
        );
        if (existsSync(candidate)) return candidate;
      }
    } catch {
      /* no cache */
    }
  }
  return null;
}

const TEST_EXECUTABLE = findTestExecutable();

function liveTest(name: string, fn: () => Promise<void>, timeout = 30_000): void {
  if (!TEST_EXECUTABLE) {
    test.skip(name, () => {});
    return;
  }
  test(name, fn, timeout);
}

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const escapeHtml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
}

let server: Server;
let baseUrl = "";
let manager: BrowserManager;
let tempDir = "";
let strictManager: BrowserManager;

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (url.pathname === "/") {
      res.end(
        page(
          "M1 Test Home",
          `<main>
            <h1>Welcome to the test page</h1>
            <p>${"This is filler text for the main content heuristic. ".repeat(12)}</p>
            <p>Hello from the local test server.</p>
            <form action="/hello" method="get">
              <label for="q">Search query</label>
              <input id="q" name="q" type="search" placeholder="Type here">
              <button type="submit">Send it</button>
            </form>
            <button id="clicker" onclick="document.getElementById('out').textContent='Clicked!'">Click me</button>
            <p id="out">Not clicked yet.</p>
            <button id="alerter" onclick="alert('hi there')">Alert me</button>
            <p><a href="/second">Second page link</a></p>
          </main>`,
        ),
      );
      return;
    }
    if (url.pathname === "/second") {
      res.end(
        page(
          "Second Page",
          `<main><h1>This is the second page</h1><p>Second page body.</p><a href="/">Back home</a></main>`,
        ),
      );
      return;
    }
    if (url.pathname === "/hello") {
      const q = escapeHtml(url.searchParams.get("q") ?? "");
      res.end(page("Hello", `<main><h1>Hello ${q}</h1><p>Query was ${q}.</p></main>`));
      return;
    }
    if (url.pathname === "/set") {
      res.end(
        page(
          "Set Cookie",
          `<main><h1>Setting cookie</h1><p>Cookie set.</p></main>
           <script>document.cookie="m1test=yes; path=/"; localStorage.setItem("m1local","stored");</script>`,
        ),
      );
      return;
    }
    if (url.pathname === "/cookie") {
      res.end(
        page(
          "Cookie Echo",
          `<main><h1>Cookie check</h1><p>cookie=${escapeHtml(req.headers.cookie || "none")}</p>
           <p id="local">local=pending</p></main>
           <script>document.getElementById("local").textContent="local="+(localStorage.getItem("m1local")||"none");</script>`,
        ),
      );
      return;
    }
    if (url.pathname === "/tall") {
      res.end(
        page(
          "Tall Page",
          `<main><h1>Tall</h1><div style="height:6000px;background:linear-gradient(red,blue)">Tall content</div></main>`,
        ),
      );
      return;
    }
    res.statusCode = 404;
    res.end(page("Not Found", "<main><h1>Not found</h1></main>"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind");
  baseUrl = `http://127.0.0.1:${address.port}`;
  tempDir = mkdtempSync(join(tmpdir(), "m1-browser-test-"));
  manager = new BrowserManager({
    logger: quiet as never,
    dataDir: tempDir,
    executablePath: TEST_EXECUTABLE ?? undefined,
    idleMs: 0,
    maxContexts: 2,
    // Test-only: allow the local test server. Production uses checkPublicUrl (default).
    urlGuard: async (raw) => normalizeBrowserUrl(raw),
  });
  strictManager = new BrowserManager({
    logger: quiet as never,
    dataDir: tempDir,
    executablePath: TEST_EXECUTABLE ?? undefined,
    idleMs: 0,
  });
});

afterAll(async () => {
  await manager?.closeAll();
  await strictManager?.closeAll();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
});

describe("live Chromium browser manager", () => {
  liveTest("opens pages, reads text + elements, clicks by ref/label, and goes back/forward", async () => {
    const key = "live:navigation";
    const opened = await manager.action(key, { action: "open", url: baseUrl });
    expect(opened.action).toBe("open");
    expect(opened.url).toBe(`${baseUrl}/`);
    expect(opened.title).toBe("M1 Test Home");
    expect(opened.text).toContain("Hello from the local test server.");
    expect(opened.text).toContain("Not clicked yet.");
    expect(opened.tabs).toHaveLength(1);
    expect(opened.tabs[0]).toMatchObject({ id: 1, active: true, title: "M1 Test Home" });
    expect(opened.elements.some((e) => e.role === "searchbox" && /Search query/.test(e.name))).toBe(true);
    const link = opened.elements.find((e) => e.role === "link" && e.name.includes("Second page link"));
    expect(link?.href).toBe(`${baseUrl}/second`);
    expect(link?.ref).toMatch(/^e\d+$/);

    const clicked = await manager.action(key, { action: "click", ref: link?.ref });
    expect(clicked.url).toBe(`${baseUrl}/second`);
    expect(clicked.title).toBe("Second Page");
    expect(clicked.text).toContain("This is the second page");

    const back = await manager.action(key, { action: "back" });
    expect(back.url).toBe(`${baseUrl}/`);
    expect(back.title).toBe("M1 Test Home");

    const forward = await manager.action(key, { action: "forward" });
    expect(forward.url).toBe(`${baseUrl}/second`);

    const byLabel = await manager.action(key, { action: "back" });
    expect(byLabel.url).toBe(`${baseUrl}/`);
    const labelClick = await manager.action(key, { action: "click", label: "Second page link" });
    expect(labelClick.url).toBe(`${baseUrl}/second`);

    const reloaded = await manager.action(key, { action: "reload" });
    expect(reloaded.url).toBe(`${baseUrl}/second`);
    expect(reloaded.text).toContain("This is the second page");
    await manager.close(key);
  });

  liveTest("types into fields, submits forms, clicks JS buttons, and dismisses dialogs", async () => {
    const key = "live:forms";
    const opened = await manager.action(key, { action: "open", url: baseUrl });
    const field = opened.elements.find((e) => e.role === "searchbox" && /Search query/.test(e.name));
    const typed = await manager.action(key, {
      action: "type",
      ref: field?.ref,
      text: "m1 browser test",
      submit: true,
    });
    expect(typed.url).toContain("/hello?");
    expect(typed.url).toContain("q=m1+browser+test");
    expect(typed.title).toBe("Hello");
    expect(typed.text).toContain("Hello m1 browser test");

    const home = await manager.action(key, { action: "open", url: baseUrl });
    const clicker = home.elements.find((e) => e.role === "button" && e.name === "Click me");
    const clicked = await manager.action(key, { action: "click", ref: clicker?.ref });
    expect(clicked.text).toContain("Clicked!");
    expect(clicked.text).not.toContain("Not clicked yet.");

    const alerter = clicked.elements.find((e) => e.role === "button" && e.name === "Alert me");
    const afterAlert = await manager.action(key, { action: "click", ref: alerter?.ref });
    expect(afterAlert.note ?? "").toMatch(/Dismissed an? .*dialog/);
    expect(afterAlert.url).toBe(`${baseUrl}/`);

    const byPlaceholder = await manager.action(key, {
      action: "type",
      label: "Type here",
      text: "hello",
      submit: true,
    });
    expect(byPlaceholder.url).toContain("q=hello");
    await manager.close(key);
  });

  liveTest("opens, lists, switches, and closes tabs; bad refs and selectors fail clearly", async () => {
    const key = "live:tabs";
    const home = await manager.action(key, { action: "open", url: baseUrl });
    expect(home.tabs).toHaveLength(1);

    const second = await manager.action(key, { action: "new_tab", url: `${baseUrl}/second` });
    expect(second.tabs).toHaveLength(2);
    expect(second.tabs.find((t) => t.active)).toMatchObject({ id: 2, url: `${baseUrl}/second` });
    expect(second.note ?? "").toContain("Opened a new tab");

    const listed = await manager.action(key, { action: "tabs" });
    expect(listed.tabs.map((t) => t.id)).toEqual([1, 2]);
    expect(listed.elements[0]?.ref).toBe("e1"); // refs are re-assigned per snapshot

    const switched = await manager.action(key, { action: "switch_tab", tab: 1 });
    expect(switched.url).toBe(`${baseUrl}/`);
    expect(switched.tabs.find((t) => t.active)?.id).toBe(1);
    expect(switched.note ?? "").toContain("Switched to tab 1");

    const closed = await manager.action(key, { action: "close_tab", tab: 2 });
    expect(closed.tabs).toHaveLength(1);
    expect(closed.tabs[0]).toMatchObject({ id: 1, active: true });
    expect(closed.note ?? "").toContain("Closed tab 2");

    await expect(manager.action(key, { action: "click", ref: "e999" })).rejects.toThrow(/isn't on the page/);
    await expect(manager.action(key, { action: "click", label: "No such button" })).rejects.toThrow(
      /No visible link or button/,
    );
    await expect(manager.action(key, { action: "switch_tab", tab: 99 })).rejects.toThrow(/Tab 99 isn't open/);
    await expect(manager.action(key, { action: "click", selector: "[[[bad" })).rejects.toThrow(
      /selector isn't valid|No visible element/,
    );

    const closeAll = await manager.action(key, { action: "close" });
    expect(closeAll).toMatchObject({ action: "close", closed: true });
    const fresh = await manager.action(key, { action: "read" });
    expect(fresh.url).toBe("about:blank");
    expect(fresh.tabs).toHaveLength(1);
    await manager.close(key);
  });

  liveTest("screenshots are PNGs, full-page is clipped at 4000px, and cookies/localStorage persist", async () => {
    const key = "live:screens";
    const tall = await manager.action(key, { action: "open", url: `${baseUrl}/tall` });
    expect(tall.scroll?.height).toBeGreaterThan(5_000);
    const scrolled = await manager.action(key, { action: "scroll", direction: "bottom" });
    expect(scrolled.scroll?.y ?? 0).toBeGreaterThan(1_000);

    const viewport = await manager.screenshot(key);
    expect(viewport.buffer.subarray(1, 4).toString()).toBe("PNG");
    expect(viewport).toMatchObject({ width: 1280, height: 720, fullPage: false, clipped: false, tab: 1 });
    expect(viewport.filename).toMatch(/^browser-\d+\.png$/);
    expect(viewport.bytes).toBe(viewport.buffer.length);
    expect(viewport.bytes).toBeGreaterThan(1_000);

    const full = await manager.screenshot(key, { fullPage: true });
    expect(full.buffer.subarray(1, 4).toString()).toBe("PNG");
    expect(full).toMatchObject({ width: 1280, height: 4_000, fullPage: false, clipped: true });
    expect(full.bytes).toBeGreaterThan(1_000);

    // Cookies + localStorage survive closing the session and starting a new one.
    await manager.action(key, { action: "open", url: `${baseUrl}/set` });
    const setSnap = await manager.action(key, { action: "read" });
    expect(setSnap.text).toContain("Cookie set.");
    await manager.action(key, { action: "close" });
    const cookieSnap = await manager.action(key, { action: "open", url: `${baseUrl}/cookie` });
    expect(cookieSnap.text).toContain("cookie=m1test=yes");
    expect(cookieSnap.text).toContain("local=stored");
    await manager.close(key);
  });

  liveTest("the default guard blocks private/local addresses before navigation", async () => {
    await expect(strictManager.action("live:strict", { action: "open", url: baseUrl })).rejects.toThrow(
      /private or internal/,
    );
    await expect(
      strictManager.action("live:strict", { action: "search", query: "  " }),
    ).rejects.toThrow(/something to search|private or internal/);
    await strictManager.closeAll();
  });
});

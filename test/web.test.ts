import { describe, expect, test } from "bun:test";
import { runTool } from "../src/agent/loop.js";
import { toolSpecs } from "../src/discord/tools/index.js";
import type { ToolContext } from "../src/discord/tools/types.js";
import {
  clampText,
  decodeEntities,
  extractLinks,
  extractTitle,
  fetchWebPage,
  fitToolResult,
  htmlToReadable,
  isPrivateAddress,
  normalizeUrl,
  parseBingHtml,
  parseBingRss,
  resolveBingLink,
  searchWeb,
  type WebPage,
  type WebSearchResult,
} from "../src/web.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

// ---------------------------------------------------------------------------
// Text + HTML extraction
// ---------------------------------------------------------------------------

describe("text helpers", () => {
  test("decodeEntities handles named, decimal and hex entities", () => {
    expect(decodeEntities("A &amp; B &lt;tag&gt; &quot;q&quot; &#39;s&#39; &#x1F600;&nbsp;x&mdash;y &#8217;z&unknown;")).toBe(
      "A & B <tag> \"q\" 's' 😀 x—y ’z&unknown;",
    );
  });

  test("clampText trims at a newline/space boundary and reports truncation", () => {
    const text = "line one is here\nline two is here\nline three is here";
    const cut = clampText(text, 36);
    expect(cut.truncated).toBe(true);
    expect(cut.text.length).toBeLessThanOrEqual(36);
    expect(text.startsWith(cut.text)).toBe(true);
    expect(cut.text.endsWith("here")).toBe(true);
    expect(cut.text).toBe("line one is here\nline two is here");

    const word = clampText("x".repeat(100), 40);
    expect(word).toEqual({ text: "x".repeat(40), truncated: true });

    expect(clampText("short", 50)).toEqual({ text: "short", truncated: false });
  });

  test("extractTitle reads <title>, falls back to <h1>, and clips long titles", () => {
    expect(extractTitle("<html><head><title>  My   Page &amp; More </title></head></html>")).toBe("My Page & More");
    expect(extractTitle("<html><body><h1>Heading <em>Here</em></h1></body></html>")).toBe("Heading Here");
    expect(extractTitle(`<title>${"T".repeat(200)}</title>`).length).toBeLessThanOrEqual(160);
    expect(extractTitle("<html><body>no title</body></html>")).toBe("");
  });
});

describe("HTML → readable text", () => {
  const sample = `<!doctype html><html><head><title> My   Page &amp; More </title>
    <style>.x { color: red }</style><script>var secret = "do not include";</script></head>
    <body><nav><a href="/home">Home</a></nav>
    <main><h1>Hello</h1><p>First &amp; best paragraph with &#8220;quotes&#8221; and &nbsp; spaces.</p>
    <ul><li>One</li><li>Two</li></ul>
    <a href="/docs/start">Docs</a> <a href="https://other.example/x">Other</a>
    <a href="#frag">skip</a> <a href="javascript:alert(1)">bad</a></main>
    <footer>footer junk</footer></body></html>`;

  test("strips scripts, styles, nav and footer while keeping content and lists", () => {
    const { title, text } = htmlToReadable(sample);
    expect(title).toBe("My Page & More");
    expect(text).toContain("Hello");
    expect(text).toContain('First & best paragraph with “quotes” and spaces.');
    expect(text).toContain("• One");
    expect(text).toContain("• Two");
    expect(text).not.toContain("do not include");
    expect(text).not.toContain("color: red");
    expect(text).not.toContain("Home");
    expect(text).not.toContain("footer junk");
  });

  test("extractLinks resolves relative URLs, dedupes, and skips non-http links", () => {
    const links = extractLinks(sample, "https://site.test/page", 10);
    expect(links).toEqual([
      { text: "Home", url: "https://site.test/home" },
      { text: "Docs", url: "https://site.test/docs/start" },
      { text: "Other", url: "https://other.example/x" },
    ]);
    expect(extractLinks(sample, "https://site.test/page", 2)).toEqual([
      { text: "Home", url: "https://site.test/home" },
      { text: "Docs", url: "https://site.test/docs/start" },
    ]);
  });

  test("prefers <article>/<main> over surrounding boilerplate when it has enough text", () => {
    const article = `<p>${"Article sentence here. ".repeat(25)}</p><a href="/more">More</a>`;
    const html = `<html><body><div>OUTSIDE BOILERPLATE JUNK</div><article>${article}</article></body></html>`;
    const { text, fragment } = htmlToReadable(html);
    expect(text).toContain("Article sentence here.");
    expect(text).not.toContain("OUTSIDE BOILERPLATE JUNK");
    expect(extractLinks(fragment, "https://site.test/")).toEqual([{ text: "More", url: "https://site.test/more" }]);
  });

  test("collapses table separators and drops separator-only lines", () => {
    const html = `<table><tr><td>Hacker News</td><td>new</td><td>past</td></tr><tr><td></td><td></td><td></td></tr><tr><td>1.</td><td>Story</td></tr></table>`;
    const text = htmlToReadable(html).text;
    expect(text).toContain("Hacker News | new | past");
    expect(text).toContain("1. | Story");
    expect(text).not.toMatch(/^\s*\|/m);
    expect(text.split("\n").every((line) => !/^[\s|]+$/.test(line))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// URL safety
// ---------------------------------------------------------------------------

describe("URL safety", () => {
  test("isPrivateAddress catches loopback, private, link-local, CGNAT, reserved and mapped ranges", () => {
    for (const ip of [
      "127.0.0.1",
      "10.0.0.5",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.221",
      "169.254.169.254",
      "100.64.0.1",
      "100.127.255.254",
      "0.0.0.0",
      "192.0.0.8",
      "192.0.2.1",
      "198.18.0.1",
      "198.51.100.4",
      "203.0.113.9",
      "224.0.0.1",
      "255.255.255.255",
      "::1",
      "::",
      "fe80::1",
      "fe80::1%eth0",
      "fc00::1",
      "fd12:3456::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
    ]) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.15.0.1", "172.32.0.1", "192.167.1.1", "100.63.0.1", "2606:4700:4700::1111"]) {
      expect(isPrivateAddress(ip)).toBe(false);
    }
  });

  test("normalizeUrl adds https, strips fragments, and rejects other schemes", () => {
    expect(normalizeUrl("example.com")).toBe("https://example.com/");
    expect(normalizeUrl("http://example.com/a#part")).toBe("http://example.com/a");
    expect(normalizeUrl("https://example.com/x?q=1")).toBe("https://example.com/x?q=1");
    expect(() => normalizeUrl("ftp://example.com/file")).toThrow(/Only http and https/);
    expect(() => normalizeUrl("file:///etc/passwd")).toThrow(/Only http and https/);
    expect(() => normalizeUrl("javascript:alert(1)")).toThrow(/Only http and https/);
    expect(() => normalizeUrl("   ")).toThrow(/No URL/);
  });
});

// ---------------------------------------------------------------------------
// Page fetching (fake network)
// ---------------------------------------------------------------------------

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

function fakeFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  calls: string[] = [],
): typeof fetch {
  return (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);
    calls.push(url);
    return handler(url, init);
  }) as unknown as typeof fetch;
}

describe("fetchWebPage", () => {
  const html = `<!doctype html><html><head><title>Page Title</title><script>ignore()</script></head><body><main><p>${"Real content sentence. ".repeat(20)}</p><a href="/next">Next page</a></main></body></html>`;

  test("returns title, readable content and links from a simple page", async () => {
    const calls: string[] = [];
    const fetchImpl = fakeFetch(() => new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }), calls);
    const page = await fetchWebPage("site.test/start#frag", { fetchImpl, lookup: publicLookup, maxChars: 400 });
    expect(calls).toEqual(["https://site.test/start"]);
    expect(page.url).toBe("https://site.test/start");
    expect(page.status).toBe(200);
    expect(page.title).toBe("Page Title");
    expect(page.content).toContain("Real content sentence.");
    expect(page.content).not.toContain("ignore()");
    expect(page.truncated).toBe(true);
    expect(page.content.length).toBeLessThanOrEqual(400);
    expect(page.links).toEqual([{ text: "Next page", url: "https://site.test/next" }]);
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(4800);
  });

  test("blocks private/internal hosts before fetching", async () => {
    const calls: string[] = [];
    const fetchImpl = fakeFetch(() => new Response("should not happen"), calls);
    for (const url of ["http://127.0.0.1:8790/health", "http://localhost/", "http://foo.local/", "http://169.254.169.254/latest"]) {
      await expect(fetchWebPage(url, { fetchImpl, lookup: publicLookup })).rejects.toThrow(/private or internal/);
    }
    expect(calls).toHaveLength(0);

    const privateLookup = async () => [{ address: "192.168.1.221", family: 4 }];
    await expect(fetchWebPage("https://internal.example/", { fetchImpl, lookup: privateLookup })).rejects.toThrow(/private or internal/);
    const mixedLookup = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ];
    await expect(fetchWebPage("https://rebind.example/", { fetchImpl, lookup: mixedLookup })).rejects.toThrow(/private or internal/);
    const failingLookup = async () => {
      throw new Error("ENOTFOUND");
    };
    await expect(fetchWebPage("https://nope.invalid/", { fetchImpl, lookup: failingLookup })).rejects.toThrow(/Couldn't resolve/);
    expect(calls).toHaveLength(0);
  });

  test("follows safe redirects, resolves relative locations, and blocks redirects to private hosts", async () => {
    const calls: string[] = [];
    const fetchImpl = fakeFetch((url) => {
      if (url === "https://site.test/start") {
        return new Response(null, { status: 302, headers: { location: "/next" } });
      }
      return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    }, calls);
    const page = await fetchWebPage("https://site.test/start", { fetchImpl, lookup: publicLookup, maxChars: 300 });
    expect(calls).toEqual(["https://site.test/start", "https://site.test/next"]);
    expect(page.url).toBe("https://site.test/next");
    expect(page.title).toBe("Page Title");

    const badCalls: string[] = [];
    const redirectToLocal = fakeFetch(
      () => new Response(null, { status: 301, headers: { location: "http://127.0.0.1/secret" } }),
      badCalls,
    );
    await expect(fetchWebPage("https://site.test/x", { fetchImpl: redirectToLocal, lookup: publicLookup })).rejects.toThrow(
      /private or internal/,
    );
    expect(badCalls).toHaveLength(1);

    const loopCalls: string[] = [];
    const loop = fakeFetch((url) => new Response(null, { status: 302, headers: { location: `${url}?again` } }), loopCalls);
    await expect(
      fetchWebPage("https://site.test/loop", { fetchImpl: loop, lookup: publicLookup, maxRedirects: 2 }),
    ).rejects.toThrow(/Too many redirects/);
    expect(loopCalls).toHaveLength(3);
  });

  test("handles non-text content and JSON/plain text responses", async () => {
    const image = fakeFetch(() => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } }));
    const imgPage = await fetchWebPage("https://site.test/pic.png", { fetchImpl: image, lookup: publicLookup });
    expect(imgPage.content).toBe("");
    expect(imgPage.content_type).toBe("image/png");
    expect(imgPage.note).toContain("Not a readable text page");

    const json = fakeFetch(() => new Response('{"ok":true,"items":[1,2]}', { status: 200, headers: { "content-type": "application/json" } }));
    const jsonPage = await fetchWebPage("https://site.test/api", { fetchImpl: json, lookup: publicLookup });
    expect(jsonPage.content).toBe('{"ok":true,"items":[1,2]}');
    expect(jsonPage.content_type).toBe("application/json");

    const plain = fakeFetch(() => new Response("  just text\nsecond line  ", { status: 200, headers: { "content-type": "text/plain" } }));
    const plainPage = await fetchWebPage("https://site.test/robots.txt", { fetchImpl: plain, lookup: publicLookup });
    expect(plainPage.content).toBe("just text\nsecond line");
  });

  test("notes JavaScript-only pages and timeouts/network failures with clear messages", async () => {
    const jsPage = fakeFetch(
      () => new Response("<html><head><title>App</title></head><body><div id=root></div><script>boot()</script></body></html>", { status: 200, headers: { "content-type": "text/html" } }),
    );
    const page = await fetchWebPage("https://app.example/", { fetchImpl: jsPage, lookup: publicLookup });
    expect(page.content).toBe("");
    expect(page.note).toMatch(/JavaScript|No readable text/);

    const timeout = fakeFetch(() => {
      throw new Error("The operation timed out");
    });
    await expect(fetchWebPage("https://slow.example/", { fetchImpl: timeout, lookup: publicLookup, timeoutMs: 500 })).rejects.toThrow(
      /took too long to respond/,
    );
    const refused = fakeFetch(() => {
      throw new Error("ECONNREFUSED");
    });
    await expect(fetchWebPage("https://down.example/", { fetchImpl: refused, lookup: publicLookup })).rejects.toThrow(
      /Couldn't reach down\.example: ECONNREFUSED/,
    );
  });

  test("keeps results under the tool-result budget even with long pages and many links", async () => {
    const links = Array.from({ length: 30 }, (_, i) => `<a href="/page-${i}">Link number ${i}</a>`).join(" ");
    const longHtml = `<html><head><title>Long</title></head><body><main><p>${"word ".repeat(4000)}</p>${links}</main></body></html>`;
    const fetchImpl = fakeFetch(() => new Response(longHtml, { status: 200, headers: { "content-type": "text/html" } }));
    const page = await fetchWebPage("https://long.example/", { fetchImpl, lookup: publicLookup, maxChars: 4500 });
    expect(page.truncated).toBe(true);
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(4800);
    expect(page.links?.length).toBe(10);

    const big: WebPage = {
      url: "https://x.example/",
      status: 200,
      title: "Big",
      content: "C".repeat(6000),
      links: Array.from({ length: 10 }, (_, i) => ({ text: `L${i}`, url: `https://x.example/${i}` })),
    };
    const fit = fitToolResult(big, 1200);
    expect(JSON.stringify(fit).length).toBeLessThanOrEqual(1200);
    expect(fit.truncated).toBe(true);
    expect((fit.links?.length ?? 0) <= 10).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Search parsing
// ---------------------------------------------------------------------------

describe("search parsing", () => {
  test("parseBingRss reads titles, direct links and cleaned snippets", () => {
    const xml = `<?xml version="1.0"?><rss><channel><title>Bing: q</title>
      <item><title><![CDATA[OpenAI <b>News</b>]]></title><link>https://openai.com/news/</link>
      <description><![CDATA[Stay up to speed &amp; read <strong>more</strong> &lt;today&gt;]]></description></item>
      <item><title>Second &amp; Result</title><link>https://example.com/a?b=1&amp;c=2</link><description>Plain snippet</description></item>
      <item><title>Bad link</title><link>javascript:alert(1)</link><description>x</description></item>
      </channel></rss>`;
    expect(parseBingRss(xml)).toEqual([
      { title: "OpenAI News", url: "https://openai.com/news/", snippet: "Stay up to speed & read more <today>" },
      { title: "Second & Result", url: "https://example.com/a?b=1&c=2", snippet: "Plain snippet" },
    ]);
  });

  test("resolveBingLink decodes /ck/a base64 targets and leaves other URLs", () => {
    expect(resolveBingLink("https://www.bing.com/ck/a?!&&p=x&u=a1aHR0cHM6Ly9vcGVuYWkuY29tL25ld3Mv&ntb=1")).toBe(
      "https://openai.com/news/",
    );
    expect(resolveBingLink("https://example.com/plain")).toBe("https://example.com/plain");
    expect(resolveBingLink("https://www.bing.com/ck/a?u=a1!!!")).toBe("https://www.bing.com/ck/a?u=a1!!!");
  });

  test("parseBingHtml extracts b_algo results as a fallback", () => {
    const html = `<ol id="b_results">
      <li class="b_algo" data-x="1"><h2><a href="https://www.bing.com/ck/a?!&&u=a1aHR0cHM6Ly9leGFtcGxlLmNvbS8&ntb=1">Example <strong>Site</strong></a></h2>
      <div class="b_caption"><p class="b_lineclamp4">A &amp; B snippet</p></div></li>
      <li class="b_algo"><h2><a href="https://direct.example/page">Direct Result</a></h2><p>S2</p></li>
      <li class="b_ans"><p>not a result</p></li>
    </ol>`;
    expect(parseBingHtml(html)).toEqual([
      { title: "Example Site", url: "https://example.com/", snippet: "A & B snippet" },
      { title: "Direct Result", url: "https://direct.example/page", snippet: "S2" },
    ]);
  });

  test("searchWeb uses Bing RSS first and slices to count", async () => {
    const rss = `<rss><channel>
      <item><title>One</title><link>https://one.example/</link><description>First</description></item>
      <item><title>Two</title><link>https://two.example/</link><description>Second</description></item>
      <item><title>Three</title><link>https://three.example/</link><description>Third</description></item>
    </channel></rss>`;
    const calls: string[] = [];
    const fetchImpl = fakeFetch((url) => {
      if (url.includes("format=rss")) return new Response(rss, { status: 200, headers: { "content-type": "text/xml" } });
      return new Response("unexpected", { status: 500 });
    }, calls);
    const results = await searchWeb("test query", { count: 2, fetchImpl });
    expect(results.map((r) => r.title)).toEqual(["One", "Two"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("format=rss");
    expect(calls[0]).toContain("q=test%20query");
  });

  test("searchWeb falls back to Bing HTML when RSS fails or is empty", async () => {
    const rss = `<rss><channel><title>Bing: q</title></channel></rss>`;
    const html = `<ol><li class="b_algo"><h2><a href="https://fallback.example/x">Fallback Result</a></h2><p>Snippet here</p></li></ol>`;
    const calls: string[] = [];
    const fetchImpl = fakeFetch((url) => {
      if (url.includes("format=rss")) return new Response(rss, { status: 200, headers: { "content-type": "text/xml" } });
      return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    }, calls);
    const results = await searchWeb("fallback", { count: 3, fetchImpl });
    expect(results).toEqual([{ title: "Fallback Result", url: "https://fallback.example/x", snippet: "Snippet here" }]);
    expect(calls).toHaveLength(2);

    const throwing = fakeFetch((url) => {
      if (url.includes("format=rss")) throw new Error("rss boom");
      return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    });
    expect((await searchWeb("retry", { fetchImpl: throwing }))[0]?.title).toBe("Fallback Result");
  });

  test("searchWeb reports a clear error when no engine returns results", async () => {
    const failing = fakeFetch(() => new Response("nope", { status: 503 }));
    await expect(searchWeb("nothing", { fetchImpl: failing })).rejects.toThrow(/didn't return any results/);
  });
});

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

describe("web tools", () => {
  const ctx = { logger: quiet } as unknown as ToolContext;

  test("web_search and web_fetch are exposed to normal and read-only runs", () => {
    const names = toolSpecs(false).map((t) => t.function.name);
    expect(names).toContain("web_search");
    expect(names).toContain("web_fetch");
    const ro = toolSpecs(true).map((t) => t.function.name);
    expect(ro).toContain("web_search");
    expect(ro).toContain("web_fetch");
  });

  test("validates arguments without touching the network", async () => {
    const missing = (await runTool(ctx, "web_search", {})).result;
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toMatch(/Invalid arguments.*query/);

    const emptyQuery = (await runTool(ctx, "web_search", { query: "   " })).result;
    expect(emptyQuery.ok).toBe(false);
    if (!emptyQuery.ok) expect(emptyQuery.error).toBe("Give me something to search for.");

    const emptyUrl = (await runTool(ctx, "web_fetch", { url: "  " })).result;
    expect(emptyUrl.ok).toBe(false);
    if (!emptyUrl.ok) expect(emptyUrl.error).toBe("Give me a URL to open.");

    const badScheme = (await runTool(ctx, "web_fetch", { url: "ftp://example.com/file" })).result;
    expect(badScheme.ok).toBe(false);
    if (!badScheme.ok) expect(badScheme.error).toContain("Only http and https URLs");

    const local = (await runTool(ctx, "web_fetch", { url: "http://127.0.0.1:8790/health" })).result;
    expect(local.ok).toBe(false);
    if (!local.ok) expect(local.error).toContain("private or internal");

    const tooMany = (await runTool(ctx, "web_search", { query: "x", count: 99 })).result;
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) expect(tooMany.error).toMatch(/Invalid arguments.*count/);
  });
});

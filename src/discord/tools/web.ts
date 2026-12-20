import { INT, STR, objectSchema } from "../../agent/schema.js";
import { fetchWebPage, searchWeb } from "../../web.js";
import { ToolError, type ToolDef } from "./types.js";

function errorText(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.length > 240 ? `${msg.slice(0, 239)}…` : msg;
}

export const webTools: ToolDef[] = [
  {
    name: "web_search",
    description:
      "Search the web for current information, news, docs, or anything you don't already know. Fast, read-only, token-light: returns up to `count` compact results (title, url, snippet). Follow up with web_fetch on a result URL to read the page.",
    schema: objectSchema(
      {
        query: STR("What to search for (keywords or a question).", { maxLength: 300 }),
        count: INT("Number of results, 1-10 (default 5).", { minimum: 1, maximum: 10 }),
      },
      ["query"],
    ),
    execute: async (_ctx, args) => {
      const query = String(args.query).trim();
      if (!query) throw new ToolError("Give me something to search for.");
      const count = typeof args.count === "number" ? Math.max(1, Math.min(10, Math.floor(args.count))) : 5;
      try {
        return { results: await searchWeb(query, { count }) };
      } catch (err) {
        throw new ToolError(`Web search failed: ${errorText(err)}`);
      }
    },
  },
  {
    name: "web_fetch",
    description:
      "Open a web page and read it as clean text: title, main content (scripts, nav, ads and boilerplate removed) and up to 10 links to follow. Fast plain HTTP, no browser — JavaScript-only pages may return little text. Use after web_search or with any http(s) URL. Private/internal addresses are blocked.",
    schema: objectSchema(
      {
        url: STR("http(s) URL to read."),
        max_chars: INT("How much page text to return, 300-4500 (default 2500).", { minimum: 300, maximum: 4500 }),
      },
      ["url"],
    ),
    execute: async (_ctx, args) => {
      const url = String(args.url).trim();
      if (!url) throw new ToolError("Give me a URL to open.");
      const maxChars = typeof args.max_chars === "number" ? Math.max(300, Math.min(4500, Math.floor(args.max_chars))) : 2500;
      try {
        return await fetchWebPage(url, { maxChars });
      } catch (err) {
        throw new ToolError(`Couldn't read that page: ${errorText(err)}`);
      }
    },
  },
];

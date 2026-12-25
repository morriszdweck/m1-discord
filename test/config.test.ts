import { describe, expect, test } from "bun:test";
import { ConfigError, loadConfig } from "../src/config.js";

const EMPTY_CWD = "/tmp/m1-config-test-empty-cwd";

describe("loadConfig", () => {
  test("requires a bot token and an API key unless running in mock mode", () => {
    expect(() => loadConfig({ cwd: EMPTY_CWD, env: {} })).toThrow(ConfigError);
    expect(() => loadConfig({ cwd: EMPTY_CWD, env: { DISCORD_TOKEN: "x" } })).toThrow(/OPENCODE_API_KEY/);
    expect(() =>
      loadConfig({ cwd: EMPTY_CWD, env: { DISCORD_TOKEN: "x", MOCK_LLM: "1" } }),
    ).not.toThrow();
  });

  test("parses IDs, defaults and numbers defensively", () => {
    const cfg = loadConfig({
      cwd: EMPTY_CWD,
      env: {
        DISCORD_TOKEN: "tok",
        OPENCODE_API_KEY: "key",
        DISCORD_OWNER_ID: "123456789012345678",
        EXTRA_OWNER_IDS: "223456789012345678, garbage",
        ALLOWED_GUILD_IDS: "323456789012345678 423456789012345678",
        CONFIRM_TTL_SECONDS: "5",
        LOG_LEVEL: "loud",
        DM_COOLDOWN_MINUTES: "15",
        DM_HOURLY_LIMIT: "3",
      },
    });
    expect(cfg.ownerIds).toEqual(["123456789012345678", "223456789012345678"]);
    expect(cfg.allowedGuildIds).toEqual(["323456789012345678", "423456789012345678"]);
    expect(cfg.confirmTtlSeconds).toBe(30);
    expect(cfg.logLevel).toBe("info");
    expect(cfg.model).toBe("deepseek-v4.1-flash");
    expect(cfg.reasoningEffort).toBe("high");
    expect(cfg.baseUrl).toBe("https://opencode.ai/inference/go/openai/v1");
    expect(cfg.dmCooldownMinutes).toBe(15);
    expect(cfg.dmHourlyLimit).toBe(3);
  });

  test("DM throttle settings have safe defaults and clamp bad values", () => {
    const defaults = loadConfig({ cwd: EMPTY_CWD, env: { DISCORD_TOKEN: "tok", OPENCODE_API_KEY: "key" } });
    expect(defaults.dmCooldownMinutes).toBe(60);
    expect(defaults.dmHourlyLimit).toBe(5);

    const clamped = loadConfig({
      cwd: EMPTY_CWD,
      env: {
        DISCORD_TOKEN: "tok",
        OPENCODE_API_KEY: "key",
        DM_COOLDOWN_MINUTES: "-5",
        DM_HOURLY_LIMIT: "0",
      },
    });
    expect(clamped.dmCooldownMinutes).toBe(0);
    expect(clamped.dmHourlyLimit).toBe(1);

    const huge = loadConfig({
      cwd: EMPTY_CWD,
      env: { DISCORD_TOKEN: "tok", OPENCODE_API_KEY: "key", DM_COOLDOWN_MINUTES: "999999", DM_HOURLY_LIMIT: "999" },
    });
    expect(huge.dmCooldownMinutes).toBe(10080);
    expect(huge.dmHourlyLimit).toBe(100);
  });

  test("AUTOCOMPACT_AT_TOKENS defaults, overrides, disables, and clamps", () => {
    const env = { DISCORD_TOKEN: "tok", OPENCODE_API_KEY: "key" };
    expect(loadConfig({ cwd: EMPTY_CWD, env }).autoCompactTokens).toBe(100_000);
    expect(loadConfig({ cwd: EMPTY_CWD, env: { ...env, AUTOCOMPACT_AT_TOKENS: "50000" } }).autoCompactTokens).toBe(50_000);
    expect(loadConfig({ cwd: EMPTY_CWD, env: { ...env, AUTOCOMPACT_AT_TOKENS: "0" } }).autoCompactTokens).toBe(0);
    expect(loadConfig({ cwd: EMPTY_CWD, env: { ...env, AUTOCOMPACT_AT_TOKENS: "123" } }).autoCompactTokens).toBe(8_000);
    expect(loadConfig({ cwd: EMPTY_CWD, env: { ...env, AUTOCOMPACT_AT_TOKENS: "999999999" } }).autoCompactTokens).toBe(2_000_000);
    expect(loadConfig({ cwd: EMPTY_CWD, env: { ...env, AUTOCOMPACT_AT_TOKENS: "junk" } }).autoCompactTokens).toBe(100_000);
  });

  test("EXCLUDED_GUILD_NAMES and EXCLUDED_GUILD_IDS parse comma-separated values, trimming blanks", () => {
    const env = { DISCORD_TOKEN: "tok", OPENCODE_API_KEY: "key" };
    const defaults = loadConfig({ cwd: EMPTY_CWD, env });
    expect(defaults.excludedGuildNames).toEqual([]);
    expect(defaults.excludedGuildIds).toEqual([]);
    const parsed = loadConfig({
      cwd: EMPTY_CWD,
      env: {
        ...env,
        EXCLUDED_GUILD_NAMES: " Excluded Server , Another One ,, ",
        EXCLUDED_GUILD_IDS: " 123456789012345678 , 223456789012345678 , junk , ",
      },
    });
    expect(parsed.excludedGuildNames).toEqual(["Excluded Server", "Another One"]);
    expect(parsed.excludedGuildIds).toEqual(["123456789012345678", "223456789012345678"]);
    const empty = loadConfig({
      cwd: EMPTY_CWD,
      env: { ...env, EXCLUDED_GUILD_NAMES: " , ", EXCLUDED_GUILD_IDS: " , nope , " },
    });
    expect(empty.excludedGuildNames).toEqual([]);
    expect(empty.excludedGuildIds).toEqual([]);
  });

  test("BROWSER_EXECUTABLE is optional and trimmed", () => {
    const env = { DISCORD_TOKEN: "tok", OPENCODE_API_KEY: "key" };
    expect(loadConfig({ cwd: EMPTY_CWD, env }).browserExecutable).toBeUndefined();
    expect(loadConfig({ cwd: EMPTY_CWD, env: { ...env, BROWSER_EXECUTABLE: "  /usr/bin/chromium  " } }).browserExecutable).toBe(
      "/usr/bin/chromium",
    );
    expect(loadConfig({ cwd: EMPTY_CWD, env: { ...env, BROWSER_EXECUTABLE: "   " } }).browserExecutable).toBeUndefined();
  });

  test("process env overrides .env values", () => {
    const cfg = loadConfig({
      cwd: process.cwd(),
      env: { DISCORD_TOKEN: "tok", OPENCODE_API_KEY: "key", OPENCODE_MODEL: "other-model" },
    });
    expect(cfg.model).toBe("other-model");
  });
});

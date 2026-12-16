import { afterEach, describe, expect, test } from "bun:test";
import { beginRun, clearAllRuns, endRun, setRunListener, stopGuild } from "../src/control.js";
import { idlePresenceName, presenceName } from "../src/presence.js";
import type { Runtime } from "../src/runtime.js";

function fakeRuntime(guildCount: number): Runtime {
  const cache = new Map<string, unknown>();
  for (let i = 0; i < guildCount; i++) cache.set(`g${i}`, {});
  return { client: { guilds: { cache } } } as unknown as Runtime;
}

afterEach(() => {
  clearAllRuns();
  setRunListener(null);
});

describe("dynamic presence", () => {
  test("idle → 'over N servers' (singular for 1)", () => {
    expect(presenceName(fakeRuntime(1))).toBe("over 1 server");
    expect(presenceName(fakeRuntime(6))).toBe("over 6 servers");
    expect(idlePresenceName(0)).toBe("over 0 servers");
  });

  test("shows the current activity, with +N more when runs overlap, and returns to idle", () => {
    const rt = fakeRuntime(3);
    const a = beginRun("g1", "#general");
    expect(presenceName(rt)).toBe("#general");
    const b = beginRun("g1", "the morning task");
    expect(presenceName(rt)).toMatch(/\(\+1 more\)$/);
    endRun(b);
    expect(presenceName(rt)).toBe("#general");
    endRun(a);
    expect(presenceName(rt)).toBe("over 3 servers");
  });

  test("per-guild filter works and aborted runs are ignored", () => {
    const rt = fakeRuntime(2);
    const a = beginRun("g1", "the morning task");
    const b = beginRun("g2", "the daily check-up");
    expect(presenceName(rt, "g1")).toBe("the morning task");
    expect(presenceName(rt, "g2")).toBe("the daily check-up");
    stopGuild("g1");
    expect(presenceName(rt, "g1")).toBe("over 2 servers");
    endRun(a);
    endRun(b);
  });

  test("run changes notify the listener (begin, end, stop)", () => {
    let calls = 0;
    setRunListener(() => {
      calls += 1;
    });
    const r = beginRun("g1", "#x in Y"); // 1
    endRun(r); // 2
    const r2 = beginRun("g1", "#x in Y"); // 3
    stopGuild("g1"); // 4
    endRun(r2); // 5
    expect(calls).toBe(5);
  });
});

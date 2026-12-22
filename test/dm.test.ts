import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTool } from "../src/agent/loop.js";
import { DmThrottle, formatWait } from "../src/dm.js";
import { buildSystemPrompt } from "../src/agent/prompt.js";
import { toolSpecs } from "../src/discord/tools/index.js";
import type { ToolContext } from "../src/discord/tools/types.js";
import { defaultGuildConfig } from "../src/store.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const dirs: string[] = [];

function tmpFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "m1-dm-"));
  dirs.push(dir);
  return join(dir, "dm-log.json");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;

describe("DmThrottle", () => {
  test("first DM to anyone is allowed, then the target is on cooldown bot-wide", () => {
    const t = new DmThrottle(tmpFile(), { cooldownMs: 60 * MIN, hourlyLimit: 5 }, quiet as never);
    t.init();
    expect(t.check("req-A", "target-1", T0)).toEqual({ ok: true });
    t.record("req-A", "target-1", T0);

    // Same target, same requester, inside the window.
    const same = t.check("req-A", "target-1", T0 + 10 * MIN);
    expect(same.ok).toBe(false);
    if (!same.ok) {
      expect(same.kind).toBe("target");
      expect(same.retryInMs).toBe(50 * MIN);
      expect(same.reason).toContain("Cooldown is 1.0h per person");
    }

    // Same target, a different requester: still blocked (bot-wide per-person cooldown).
    const other = t.check("req-B", "target-1", T0 + 30 * MIN);
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.kind).toBe("target");

    // A different target is fine.
    expect(t.check("req-A", "target-2", T0 + 10 * MIN)).toEqual({ ok: true });

    // Exactly at the cooldown boundary it opens up again.
    expect(t.check("req-B", "target-1", T0 + 60 * MIN)).toEqual({ ok: true });
  });

  test("each requester has a rolling hourly cap", () => {
    const t = new DmThrottle(tmpFile(), { cooldownMs: 10 * MIN, hourlyLimit: 2 }, quiet as never);
    t.init();
    t.record("req-A", "t1", T0);
    t.record("req-A", "t2", T0 + 15 * MIN);
    expect(t.remainingForRequester("req-A", T0 + 20 * MIN)).toBe(0);
    expect(t.remainingForRequester("req-B", T0 + 20 * MIN)).toBe(2);

    const blocked = t.check("req-A", "t3", T0 + 20 * MIN);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.kind).toBe("requester");
      // Oldest entry (T0) ages out at T0 + 1h.
      expect(blocked.retryInMs).toBe(40 * MIN);
      expect(blocked.reason).toContain("DM limit (2 per hour)");
    }

    // Another requester is unaffected by req-A's cap.
    expect(t.check("req-B", "t3", T0 + 20 * MIN)).toEqual({ ok: true });

    // Once the oldest entry ages out, req-A can send again.
    expect(t.check("req-A", "t3", T0 + 60 * MIN)).toEqual({ ok: true });
  });

  test("cooldown of 0 disables the per-person cooldown but keeps the hourly cap", () => {
    const t = new DmThrottle(tmpFile(), { cooldownMs: 0, hourlyLimit: 2 }, quiet as never);
    t.init();
    t.record("req-A", "t1", T0);
    // Same target immediately: per-person cooldown is off, so this passes the target check.
    expect(t.check("req-A", "t1", T0 + 1)).toEqual({ ok: true });
    t.record("req-A", "t1", T0 + 1);
    const blocked = t.check("req-A", "t1", T0 + 2);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.kind).toBe("requester");
  });

  test("persists to disk on flush and enforces cooldowns after a restart", () => {
    const file = tmpFile();
    const first = new DmThrottle(file, { cooldownMs: 60 * MIN, hourlyLimit: 5 }, quiet as never);
    first.init();
    first.record("req-A", "target-1", T0);
    first.flush(T0);
    const saved = JSON.parse(readFileSync(file, "utf8")) as { log: Array<{ at: number; from: string; to: string }> };
    expect(saved.log).toEqual([{ at: T0, from: "req-A", to: "target-1" }]);

    const restarted = new DmThrottle(file, { cooldownMs: 60 * MIN, hourlyLimit: 5 }, quiet as never);
    restarted.init();
    const again = restarted.check("req-B", "target-1", T0 + 5 * MIN);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.retryInMs).toBe(55 * MIN);
  });

  test("drops stale entries on init and survives a corrupt file", () => {
    const file = tmpFile();
    const realNow = Date.now();
    writeFileSync(
      file,
      JSON.stringify({
        log: [
          { at: realNow - 2 * HOUR, from: "old", to: "t-old" },
          { at: realNow - 5 * MIN, from: "fresh", to: "t-fresh" },
          { at: "garbage", from: "bad", to: "t-bad" },
        ],
      }),
    );
    const t = new DmThrottle(file, { cooldownMs: 60 * MIN, hourlyLimit: 5 }, quiet as never);
    t.init();
    const old = t.check("req-A", "t-old");
    expect(old).toEqual({ ok: true });
    const fresh = t.check("req-A", "t-fresh");
    expect(fresh.ok).toBe(false);

    const corrupt = tmpFile();
    writeFileSync(corrupt, "{ not json");
    const t2 = new DmThrottle(corrupt, { cooldownMs: 60 * MIN, hourlyLimit: 5 }, quiet as never);
    expect(() => t2.init()).not.toThrow();
    expect(t2.check("req-A", "t-fresh")).toEqual({ ok: true });
  });

  test("formatWait rounds up to whole minutes / hours", () => {
    expect(formatWait(1)).toBe("1m");
    expect(formatWait(MIN)).toBe("1m");
    expect(formatWait(61 * MIN)).toBe("1.0h");
    expect(formatWait(90 * MIN)).toBe("1.5h");
  });
});

function fakeGuild(target: any) {
  const members = new Map<string, any>([[target.id, target]]);
  return {
    ownerId: "guild-owner",
    members: {
      cache: members,
      fetch: async (id: string) => {
        const m = members.get(id);
        if (!m) throw new Error("Unknown Member");
        return m;
      },
    },
  };
}

function makeCtx(target: any, over: { isOwner?: boolean; isTrusted?: boolean; userId?: string; throttle?: DmThrottle } = {}): ToolContext {
  return {
    client: { user: { id: "bot-1" } },
    guild: fakeGuild(target),
    guildId: "g1",
    channel: { id: "c1" },
    channelId: "c1",
    member: { id: over.userId ?? "staff-1", permissions: { has: () => false } },
    userId: over.userId ?? "staff-1",
    userName: "alice",
    isOwner: over.isOwner ?? false,
    isTrusted: over.isTrusted ?? true,
    config: defaultGuildConfig("g1"),
    store: {} as never,
    dmThrottle: over.throttle ?? new DmThrottle(tmpFile(), { cooldownMs: 60 * MIN, hourlyLimit: 2 }, quiet as never),
    logger: quiet as never,
    requestId: "r-test",
    addPending: async () => {
      throw new Error("not expected");
    },
  } as unknown as ToolContext;
}

function fakeTarget(id = "111111111111111111") {
  const sent: Array<{ content: string; allowedMentions: unknown }> = [];
  return {
    id,
    sent,
    user: { id, username: "sam", bot: false },
    send: async (opts: { content: string; allowedMentions: unknown }) => {
      sent.push(opts);
      return { id: `msg-${sent.length}` };
    },
  };
}

describe("send_dm tool", () => {
  test("is exposed to staff runs, includes the prompt note, and is hidden from read-only runs", () => {
    expect(toolSpecs(false).map((t) => t.function.name)).toContain("send_dm");
    expect(toolSpecs(true).map((t) => t.function.name)).not.toContain("send_dm");
    const prompt = buildSystemPrompt({
      botName: "M1",
      botId: "bot-1",
      guildName: "Test",
      channelName: "general",
      actorName: "alice",
      actorId: "staff-1",
      isOwner: false,
      isTrusted: true,
      persona: "",
      notes: [],
      transcript: [],
      botPermissions: [],
    });
    expect(prompt).toContain("send_dm");
    expect(prompt).toContain("per-person cooldown and hourly requester cap apply to staff, not to the owner");
    expect(prompt).toContain("the owner is exempt from DM limits");
  });

  test("staff can DM a member; the second DM hits the requester hourly cap", async () => {
    const target = fakeTarget();
    // Per-person cooldown off here so the requester's hourly cap is what stops the second DM.
    const throttle = new DmThrottle(tmpFile(), { cooldownMs: 0, hourlyLimit: 1 }, quiet as never);
    const ctx = makeCtx(target, { throttle });

    const res = (await runTool(ctx, "send_dm", { member: target.id, message: "  hi sam  " })).result;
    expect(res.ok).toBe(true);
    expect(target.sent).toEqual([{ content: "hi sam", allowedMentions: { parse: [] } }]);
    expect(res.data).toMatchObject({
      sent: true,
      to: "sam",
      to_id: target.id,
      messages: 1,
      requester_dms_left_this_hour: 0,
      cooldown_minutes: 0,
    });

    const again = (await runTool(ctx, "send_dm", { member: target.id, message: "hello again" })).result;
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error).toContain("DM limit (1 per hour)");
    expect(target.sent).toHaveLength(1);
  });

  test("per-person cooldown blocks a second staff member from DMing the same person", async () => {
    const target = fakeTarget();
    const throttle = new DmThrottle(tmpFile(), { cooldownMs: 60 * MIN, hourlyLimit: 5 }, quiet as never);
    const first = makeCtx(target, { throttle, userId: "staff-1" });
    const second = makeCtx(target, { throttle, userId: "staff-2" });
    expect((await runTool(first, "send_dm", { member: target.id, message: "hi" })).result.ok).toBe(true);
    const blocked = (await runTool(second, "send_dm", { member: target.id, message: "hi again" })).result;
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error).toContain("Cooldown is 1.0h per person");
    expect(target.sent).toHaveLength(1);
  });

  test("the owner is exempt from per-person cooldown and hourly cap, and owner DMs do not consume staff limits", async () => {
    const target = fakeTarget();
    const other = fakeTarget("222222222222222222");
    const throttle = new DmThrottle(tmpFile(), { cooldownMs: 60 * MIN, hourlyLimit: 1 }, quiet as never);
    const owner = makeCtx(target, { throttle, userId: "owner-1", isOwner: true });

    // Owner can DM the same target repeatedly even though the cooldown is 60m and the hourly cap is 1.
    for (let i = 1; i <= 3; i++) {
      const res = (await runTool(owner, "send_dm", { member: target.id, message: `owner ${i}` })).result;
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.data).toMatchObject({ sent: true, owner_exempt: true, dm_limits: "exempt (owner)" });
        expect(res.data).not.toHaveProperty("requester_dms_left_this_hour");
      }
    }
    expect(target.sent).toHaveLength(3);

    // Owner sends were not recorded: staff still have their full cap and the target is not on cooldown.
    expect(throttle.check("staff-1", target.id)).toEqual({ ok: true });
    expect(throttle.remainingForRequester("staff-1")).toBe(1);

    // Non-owner staff still hit the normal hourly cap and per-person cooldown.
    const staffOnTarget = makeCtx(target, { throttle, userId: "staff-1" });
    const staffFirst = (await runTool(staffOnTarget, "send_dm", { member: target.id, message: "staff 1" })).result;
    expect(staffFirst.ok).toBe(true);
    if (staffFirst.ok) expect(staffFirst.data).toMatchObject({ requester_dms_left_this_hour: 0, cooldown_minutes: 60 });

    const staffOnOther = makeCtx(other, { throttle, userId: "staff-1" });
    const staffCapped = (await runTool(staffOnOther, "send_dm", { member: other.id, message: "staff 2" })).result;
    expect(staffCapped.ok).toBe(false);
    if (!staffCapped.ok) expect(staffCapped.error).toContain("DM limit (1 per hour)");

    const staff2OnTarget = makeCtx(target, { throttle, userId: "staff-2" });
    const staffCooldown = (await runTool(staff2OnTarget, "send_dm", { member: target.id, message: "staff 2b" })).result;
    expect(staffCooldown.ok).toBe(false);
    if (!staffCooldown.ok) expect(staffCooldown.error).toContain("Cooldown is 1.0h per person");

    // Owner still gets through to a target that staff put on cooldown.
    const ownerAgain = (await runTool(owner, "send_dm", { member: target.id, message: "owner again" })).result;
    expect(ownerAgain.ok).toBe(true);
    expect(target.sent.map((m) => m.content)).toEqual(["owner 1", "owner 2", "owner 3", "staff 1", "owner again"]);
  });

  test("regular members cannot use it, and bots / yourself / empty messages are refused", async () => {
    const target = fakeTarget();
    const throttle = new DmThrottle(tmpFile(), { cooldownMs: 60 * MIN, hourlyLimit: 5 }, quiet as never);
    const regular = makeCtx(target, { throttle, isTrusted: false, isOwner: false });
    const denied = (await runTool(regular, "send_dm", { member: target.id, message: "hi" })).result;
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.toLowerCase()).toContain("only");
    expect(target.sent).toHaveLength(0);

    const staff = makeCtx(target, { throttle, userId: "staff-9" });

    // Self-DM guard: the staff member resolves to themselves as the target.
    const selfTarget = fakeTarget("999999999999999999");
    const selfCtx = makeCtx(selfTarget, { throttle, userId: "999999999999999999" });
    const self = (await runTool(selfCtx, "send_dm", { member: selfTarget.id, message: "hi" })).result;
    expect(self.ok).toBe(false);
    if (!self.ok) expect(self.error).toContain("right here");

    const botTarget = { id: "222222222222222222", user: { id: "222222222222222222", username: "otherbot", bot: true }, send: async () => ({ id: "x" }) };
    const botCtx = makeCtx(botTarget, { throttle, userId: "staff-9" });
    const bot = (await runTool(botCtx, "send_dm", { member: botTarget.id, message: "hi" })).result;
    expect(bot.ok).toBe(false);
    if (!bot.ok) expect(bot.error).toContain("can't DM bots");

    const empty = (await runTool(staff, "send_dm", { member: target.id, message: "   " })).result;
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error).toContain("cannot be empty");
  });

  test("a closed-DM error is reported clearly and does not consume the cooldown", async () => {
    const closed = {
      id: "333333333333333333",
      user: { id: "333333333333333333", username: "private", bot: false },
      send: async () => {
        throw new Error("Cannot send messages to this user");
      },
    };
    const throttle = new DmThrottle(tmpFile(), { cooldownMs: 60 * MIN, hourlyLimit: 5 }, quiet as never);
    const ctx = makeCtx(closed, { throttle });
    const res = (await runTool(ctx, "send_dm", { member: closed.id, message: "hi" })).result;
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("DMs from server members turned off");
    expect(throttle.check("staff-1", closed.id)).toEqual({ ok: true });
    expect(throttle.remainingForRequester("staff-1")).toBe(5);
  });
});

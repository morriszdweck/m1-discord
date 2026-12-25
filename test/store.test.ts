import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger } from "../src/logger.js";
import { DEFAULT_PERSONA, Store } from "../src/store.js";

const dirs: string[] = [];
function freshStore(): { store: Store; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "m1-store-"));
  dirs.push(dir);
  const store = new Store(dir, createLogger("error"));
  return { store, dir };
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("Store", () => {
  test("defaults: safe access mode, M1 persona, confirmations on", async () => {
    const { store } = freshStore();
    await store.init();
    const cfg = await store.getConfig("g1");
    expect(cfg.access).toBe("everyone");
    expect(cfg.allowMembersAdmin).toBe(true);
    expect(cfg.heartbeatEnabled).toBe(true);
    expect(cfg.autonomy).toBe("mention");
    expect(cfg.attitude).toBe(true);
    expect(cfg.persona).toBe(DEFAULT_PERSONA);
    expect(cfg.persona).toContain("M1");
    expect(cfg.autoApproveDestructive).toBe(true);
    expect(cfg.trustedUserIds).toEqual([]);
  });

  test("config changes persist across restarts", async () => {
    const { store, dir } = freshStore();
    await store.init();
    await store.patchConfig("g1", { access: "everyone", persona: "Be a pirate.", trustedUserIds: ["u2"] });
    await store.flush();

    const reopened = new Store(dir, createLogger("error"));
    await reopened.init();
    const cfg = await reopened.getConfig("g1");
    expect(cfg.access).toBe("everyone");
    expect(cfg.persona).toBe("Be a pirate.");
    expect(cfg.trustedUserIds).toEqual(["u2"]);

    await reopened.resetPersona("g1");
    expect((await reopened.getConfig("g1")).persona).toBe(DEFAULT_PERSONA);
  });

  test("keeps a bounded rolling window of messages per channel", async () => {
    const { store } = freshStore();
    for (let i = 0; i < 95; i++) {
      await store.appendMessage("g1", "c1", { authorId: "u1", authorName: "alice", content: `msg ${i}`, at: new Date().toISOString() });
    }
    const recent = await store.recentMessages("g1", "c1", 100);
    expect(recent.length).toBe(80);
    expect(recent[0]?.content).toBe("msg 15");
    expect(recent[79]?.content).toBe("msg 94");

    await store.clearMessages("g1", "c1");
    expect(await store.recentMessages("g1", "c1")).toEqual([]);
  });

  test("notes can be added, listed and forgotten", async () => {
    const { store } = freshStore();
    const note = await store.addNote("g1", { scope: "guild", key: "events", text: "Events go in #events", authorId: "owner" });
    expect(note.id.startsWith("n_")).toBe(true);
    expect((await store.listNotes("g1")).length).toBe(1);
    expect(await store.forgetNote("g1", "nope")).toBe(false);
    expect(await store.forgetNote("g1", note.id)).toBe(true);
    expect((await store.listNotes("g1")).length).toBe(0);
  });

  test("pending confirmations expire and support prefix removal", async () => {
    const { store } = freshStore();
    const base = { guildId: "g1", channelId: "c1", tool: "delete_channel", args: { channel: "c2" }, summary: "delete #x", requestedBy: "owner" };
    const first = await store.addPending(base, 900);
    const second = await store.addPending({ ...base, summary: "delete #y" }, 900);
    const expired = await store.addPending({ ...base, summary: "expired" }, -10 as never);
    expect(expired).toBeTruthy();

    const live = await store.listPending("g1", "c1");
    expect(live.map((p) => p.summary)).toEqual(["delete #x", "delete #y"]);

    const removed = await store.removePending("g1", first.id.slice(2, 8));
    expect(removed?.id).toBe(first.id);
    expect((await store.listPending("g1")).map((p) => p.id)).toEqual([second.id]);
  });

  test("claim codes and claimed owners round-trip through state.json", async () => {
    const { store, dir } = freshStore();
    await store.init();
    await store.setClaimCode("ABCD1234");
    await store.flush();
    expect(store.claimCode()).toBe("ABCD1234");

    const reopened = new Store(dir, createLogger("error"));
    await reopened.init();
    expect(reopened.claimCode()).toBe("ABCD1234");
    await reopened.addClaimedOwner("u-owner");
    expect(reopened.claimedOwnerIds()).toEqual(["u-owner"]);
    expect(reopened.claimCode()).toBeUndefined();
  });

  test("excluded guild IDs persist permanently through state.json and ignore duplicates/invalid ids", async () => {
    const { store, dir } = freshStore();
    await store.init();
    expect(store.excludedGuildIds()).toEqual([]);
    const id = "123456789012345678";
    expect(await store.excludeGuild(id)).toBe(true);
    expect(await store.excludeGuild(id)).toBe(false);
    expect(await store.excludeGuild("not-a-guild-id")).toBe(false);
    expect(store.excludedGuildIds()).toEqual([id]);

    const reopened = new Store(dir, createLogger("error"));
    await reopened.init();
    expect(reopened.excludedGuildIds()).toEqual([id]);
    // Excluding another guild keeps the old one (permanent, append-only).
    expect(await reopened.excludeGuild("223456789012345678")).toBe(true);
    expect(reopened.excludedGuildIds()).toEqual([id, "223456789012345678"]);
  });
});

describe("Store migration (v1.1 access model)", () => {
  test("legacy guild files switch to access=everyone + server admins trusted, once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "m1-migrate-"));
    dirs.push(dir);
    mkdirSync(join(dir, "guilds"), { recursive: true });
    writeFileSync(
      join(dir, "guilds", "g1.json"),
      JSON.stringify({
        config: { guildId: "g1", persona: "Be useful.", autonomy: "mention", access: "staff", autoApproveDestructive: false, allowMembersAdmin: false, trustedUserIds: [], paused: false },
        notes: [],
        messages: {},
        pending: [],
      }),
    );
    const store = new Store(dir, createLogger("error"));
    await store.init();
    const cfg = await store.getConfig("g1");
    expect(cfg.access).toBe("everyone");
    expect(cfg.allowMembersAdmin).toBe(true);
    expect(cfg.accessMigrated).toBe(true);
    expect(cfg.autoApproveDestructive).toBe(true);
    expect(cfg.approvalsMigrated).toBe(true);
    expect(cfg.persona).toBe("Be useful.");

    // An owner's later choice is respected after reload (the migration does not run twice).
    await store.patchConfig("g1", { access: "owner", allowMembersAdmin: false, autoApproveDestructive: false });
    await store.flush();
    const reopened = new Store(dir, createLogger("error"));
    await reopened.init();
    const again = await reopened.getConfig("g1");
    expect(again.access).toBe("owner");
    expect(again.allowMembersAdmin).toBe(false);
    expect(again.autoApproveDestructive).toBe(false);
  });
});

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Logger } from "./logger.js";
import { defaultMood, type MoodState } from "./mood.js";

export type Autonomy = "mention" | "channels" | "all";

/** Who may talk to and direct M1 in a guild. */
export type Access = "owner" | "staff" | "everyone";

export interface GuildConfig {
  guildId: string;
  /** Owner-authored role/instructions for the bot in this guild. */
  persona: string;
  /** Casual attitude: swears occasionally, pushes back when messed with. */
  attitude: boolean;
  /** M1's persistent emotional state (starts cocky, shifts with how it's treated). */
  mood: MoodState;
  autonomy: Autonomy;
  access: Access;
  autoChannels: string[];
  /** One-time flag for the "everyone can talk to M1, server admins are trusted" default migration. */
  accessMigrated?: boolean;
  /** One-time flag for the "no approval prompts for staff" default migration. */
  approvalsMigrated?: boolean;
  model?: string;
  reasoningEffort?: string;
  /** Users allowed to run mutating tools without being the owner. */
  trustedUserIds: string[];
  autoApproveDestructive: boolean;
  allowMembersAdmin: boolean;
  paused: boolean;
  /** Daily read-only check-up that posts a short report. */
  heartbeatEnabled: boolean;
  /** Local hour of day (0-23) on the bot host when the heartbeat should run. */
  heartbeatHour: number;
  /** Channel for the heartbeat report; null = the most recently active channel. */
  heartbeatChannelId: string | null;
  /** Local date (YYYY-MM-DD) of the last heartbeat run, used to run at most once a day. */
  lastHeartbeatDate?: string;
  createdAt: string;
  updatedAt: string;
}

export type TaskScheduleKind = "once" | "daily" | "weekdays" | "weekly" | "interval";

export interface TaskSchedule {
  kind: TaskScheduleKind;
  /** 0-23, local time on the bot host (daily/weekdays/weekly). */
  hour?: number;
  /** 0-59. */
  minute?: number;
  /** 0 = Sunday … 6 = Saturday (weekly). */
  weekday?: number;
  /** Minutes between runs (interval). */
  intervalMinutes?: number;
  /** Fixed time for "once" tasks (ISO). */
  at?: string;
}

export interface ScheduledTask {
  id: string;
  name: string;
  /** Instruction for M1, written by the owner. */
  prompt: string;
  schedule: TaskSchedule;
  /** Human-readable schedule, e.g. "daily 09:00". */
  scheduleText: string;
  /** Channel where the task runs and posts its result. */
  channelId: string | null;
  createdBy: string;
  createdByName: string;
  createdAt: string;
  /** ISO timestamp of the next run. */
  nextRunAt: string;
  enabled: boolean;
  lastRunAt?: string;
  lastStatus?: string;
}

export type WatcherType = "keyword" | "unanswered" | "join" | "channel" | "check";

/** Snapshot of one guild channel's name + "status" fields, used by channel/check watchers. */
export interface ChannelState {
  name: string;
  /** text | voice | category | announcement | stage | forum | media */
  type: string;
  /** Category name, or null when the channel sits at the root. */
  parent: string | null;
  topic: string | null;
  /** Slowmode in seconds (text-like channels only). */
  slowmode: number | null;
  nsfw: boolean | null;
  /** True when @everyone is denied SendMessages (text-like channels only). */
  locked: boolean | null;
}

export interface RoleState {
  name: string;
  /** Sorted permission names granted to the role. */
  permissions: string[];
}

/** Channel + role state remembered by a check watcher between check-ups. */
export interface GuildSnapshot {
  channels: Record<string, ChannelState>;
  roles: Record<string, RoleState>;
}

export interface Watcher {
  id: string;
  name: string;
  type: WatcherType;
  /** Instruction for M1 when the watcher fires. */
  prompt: string;
  /** Channel where M1 posts the result (for unanswered: the channel that is watched). */
  channelId: string | null;
  /** Restrict the watcher to one channel (keyword: only monitor this channel; channel: only fire for this channel; check: only track this channel; null = whole server / all channels). */
  monitorChannelId?: string | null;
  /** Keyword watchers: phrases to look for (case-insensitive substring match). */
  keywords?: string[];
  /** Unanswered watchers: minutes without a reply before alerting. */
  minutes?: number;
  /** Channel + check watchers: only react to these change kinds (e.g. ["renamed","topic"]); ["all"] or undefined = any. */
  changes?: string[];
  /** Check watchers: minutes between automatic check-ups (default 15). */
  everyMinutes?: number;
  /** Check watchers: ISO time of the last completed check-up. */
  lastCheckAt?: string;
  /** Check watchers: channel/role state saved by the last completed check-up, for diffs. */
  snapshot?: GuildSnapshot;
  cooldownMinutes: number;
  createdBy: string;
  createdAt: string;
  enabled: boolean;
  lastTriggeredAt?: string;
  /** Unanswered watchers: message ids already handled. */
  seenIds?: string[];
}

export interface TimerState {
  /** Local date (YYYY-MM-DD) of the last heartbeat run. */
  lastHeartbeatDate?: string;
  /** ISO time of the last unanswered-watcher poll. */
  lastWatcherPollAt?: string;
}

export interface Note {
  id: string;
  scope: "guild" | "channel" | "user";
  channelId?: string;
  userId?: string;
  key?: string;
  text: string;
  authorId: string;
  createdAt: string;
}

export interface PendingAction {
  id: string;
  guildId: string;
  channelId: string;
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  requestedBy: string;
  createdAt: string;
  expiresAt: string;
}

export interface StoredMessage {
  authorId: string;
  authorName: string;
  content: string;
  at: string;
  bot?: boolean;
}

interface GuildFile {
  config: GuildConfig;
  notes: Note[];
  messages: Record<string, StoredMessage[]>;
  pending: PendingAction[];
  tasks: ScheduledTask[];
  watchers: Watcher[];
  timers?: TimerState;
}

interface FileState {
  path: string;
  data: GuildFile;
  dirty: boolean;
  timer: NodeJS.Timeout | null;
  chain: Promise<void>;
}

interface RuntimeState {
  claimedOwnerIds: string[];
  claimCode?: string;
  /** Guild IDs permanently excluded (recorded when a guild matched an excluded name). */
  excludedGuildIds: string[];
}

const MAX_MESSAGES_PER_CHANNEL = 80;
const MAX_CHANNELS = 250;
const MAX_NOTE_LENGTH = 2_000;
const MAX_STORED_MESSAGE = 1_800;

export function newId(prefix = ""): string {
  return `${prefix}${randomUUID().replace(/-/g, "").slice(0, 10)}`;
}

export const DEFAULT_PERSONA = [
  "You are M1, this server's always-on agent: sharp, cocky, funny, and very good at your job.",
  "You help the owner run the server and answer members clearly, briefly, and without sycophancy.",
  "You have opinions and pride in your work, and you take action with your tools instead of describing what someone else could do.",
].join(" ");

export function defaultGuildConfig(guildId: string): GuildConfig {
  const now = new Date();
  return {
    guildId,
    persona: DEFAULT_PERSONA,
    attitude: true,
    mood: defaultMood(now),
    autonomy: "mention",
    access: "everyone",
    accessMigrated: true,
    approvalsMigrated: true,
    autoChannels: [],
    autoApproveDestructive: true,
    allowMembersAdmin: true,
    trustedUserIds: [],
    paused: false,
    heartbeatEnabled: true,
    heartbeatHour: 9,
    heartbeatChannelId: null,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
}

async function writeAtomic(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), "utf8");
  await rename(tmp, path);
}

export class Store {
  private readonly guilds = new Map<string, FileState>();
  private state: RuntimeState = { claimedOwnerIds: [], excludedGuildIds: [] };
  private stateDirty = false;
  private stateTimer: NodeJS.Timeout | null = null;
  private stateChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly dataDir: string,
    private readonly logger: Logger,
  ) {}

  private get statePath(): string {
    return join(this.dataDir, "state.json");
  }

  private guildPath(guildId: string): string {
    const safe = guildId.replace(/[^A-Za-z0-9_-]/g, "_");
    return join(this.dataDir, "guilds", `${safe}.json`);
  }

  /** Loads state.json once. Safe to call repeatedly. */
  async init(): Promise<void> {
    try {
      const raw = await readFile(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<RuntimeState>;
      this.state = {
        claimedOwnerIds: Array.isArray(parsed.claimedOwnerIds)
          ? parsed.claimedOwnerIds.filter((v) => typeof v === "string")
          : [],
        claimCode: typeof parsed.claimCode === "string" ? parsed.claimCode : undefined,
        excludedGuildIds: Array.isArray(parsed.excludedGuildIds)
          ? parsed.excludedGuildIds.filter((v): v is string => typeof v === "string" && /^\d{15,25}$/.test(v))
          : [],
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        this.logger.warn("could not read state.json; starting fresh", { error: String(err) });
      }
    }
  }

  private async loadGuild(guildId: string): Promise<FileState> {
    const existing = this.guilds.get(guildId);
    if (existing) return existing;

    const path = this.guildPath(guildId);
    let data: GuildFile;
    let needsAccessMigration = false;
    let needsApprovalMigration = false;
    try {
      const raw = await readFile(path, "utf8");
      const parsed = JSON.parse(raw) as Partial<GuildFile>;
      // Check the flags on the SAVED config: the defaults already carry them true, so the merged
      // object cannot tell a legacy file from a migrated one.
      const saved = parsed.config as Partial<GuildConfig> | undefined;
      needsAccessMigration = saved?.accessMigrated !== true;
      needsApprovalMigration = saved?.approvalsMigrated !== true;
      data = {
        config: { ...defaultGuildConfig(guildId), ...(parsed.config ?? {}) },
        notes: Array.isArray(parsed.notes) ? parsed.notes : [],
        messages: parsed.messages && typeof parsed.messages === "object" ? parsed.messages : {},
        pending: Array.isArray(parsed.pending) ? parsed.pending : [],
        tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
        watchers: Array.isArray(parsed.watchers) ? parsed.watchers : [],
        timers: parsed.timers && typeof parsed.timers === "object" ? parsed.timers : {},
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        this.logger.warn("guild data unreadable; starting fresh", { guildId, error: String(err) });
      }
      data = { config: defaultGuildConfig(guildId), notes: [], messages: {}, pending: [], tasks: [], watchers: [] };
    }

    // One-time migration (v1.1): everyone may talk to M1, and server admins count as staff.
    // The pre-migration value is kept on disk so owners who later change /agent access keep their choice.
    if (needsAccessMigration) {
      data.config = { ...data.config, access: "everyone", allowMembersAdmin: true, accessMigrated: true };
    }
    // One-time migration (v1.2): no approval prompts for staff — destructive actions run directly.
    // Owners can opt back in later with /agent autoapprove enabled:false (the flag prevents re-migration).
    if (needsApprovalMigration) {
      data.config = { ...data.config, autoApproveDestructive: true, approvalsMigrated: true };
    }

    const state: FileState = { path, data, dirty: false, timer: null, chain: Promise.resolve() };
    this.guilds.set(guildId, state);
    if (needsAccessMigration || needsApprovalMigration) this.schedule(state);
    return state;
  }

  private schedule(state: FileState): void {
    state.dirty = true;
    if (state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      const snapshot = state.data;
      state.dirty = false;
      state.chain = state.chain
        .then(() => writeAtomic(state.path, snapshot))
        .catch((err) => {
          state.dirty = true;
          this.logger.error("failed to persist guild data", { path: state.path, error: String(err) });
        });
    }, 750);
    state.timer.unref?.();
  }

  /** Queue one serialized write of the current runtime state (state.json). */
  private enqueueStateWrite(): Promise<void> {
    const snapshot: RuntimeState = {
      claimedOwnerIds: [...this.state.claimedOwnerIds],
      claimCode: this.state.claimCode,
      excludedGuildIds: [...this.state.excludedGuildIds],
    };
    this.stateChain = this.stateChain
      .then(() => writeAtomic(this.statePath, snapshot))
      .catch((err) => {
        this.stateDirty = true;
        this.logger.error("failed to persist state.json", { error: String(err) });
      });
    return this.stateChain;
  }

  private scheduleState(): void {
    this.stateDirty = true;
    if (this.stateTimer) return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null;
      this.stateDirty = false;
      const snapshot = this.state;
      this.stateChain = this.stateChain
        .then(() => writeAtomic(this.statePath, snapshot))
        .catch((err) => {
          this.stateDirty = true;
          this.logger.error("failed to persist state.json", { error: String(err) });
        });
    }, 750);
    this.stateTimer.unref?.();
  }

  async flush(): Promise<void> {
    if (this.stateTimer) {
      clearTimeout(this.stateTimer);
      this.stateTimer = null;
    }
    const guilds: FileState[] = [];
    for (const state of this.guilds.values()) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      guilds.push(state);
    }
    await Promise.all(
      guilds.map(async (state) => {
        await state.chain;
        if (state.dirty) await writeAtomic(state.path, state.data);
        state.dirty = false;
      }),
    );
    await this.stateChain;
    if (this.stateDirty) await writeAtomic(this.statePath, this.state);
    this.stateDirty = false;
  }

  // ---- guild config ----

  async getConfig(guildId: string): Promise<GuildConfig> {
    const state = await this.loadGuild(guildId);
    return state.data.config;
  }

  async resetPersona(guildId: string): Promise<GuildConfig> {
    return this.patchConfig(guildId, { persona: DEFAULT_PERSONA });
  }

  async patchConfig(guildId: string, patch: Partial<Omit<GuildConfig, "guildId" | "createdAt">>): Promise<GuildConfig> {
    const state = await this.loadGuild(guildId);
    state.data.config = {
      ...state.data.config,
      ...patch,
      guildId,
      updatedAt: new Date().toISOString(),
    };
    this.schedule(state);
    return state.data.config;
  }

  // ---- conversation memory ----

  async appendMessage(guildId: string, channelId: string, message: StoredMessage): Promise<void> {
    const state = await this.loadGuild(guildId);
    const key = channelId;
    const list = state.data.messages[key] ?? [];
    list.push({
      ...message,
      content: message.content.slice(0, MAX_STORED_MESSAGE),
      at: message.at || new Date().toISOString(),
    });
    if (list.length > MAX_MESSAGES_PER_CHANNEL) list.splice(0, list.length - MAX_MESSAGES_PER_CHANNEL);
    state.data.messages[key] = list;

    const channelKeys = Object.keys(state.data.messages);
    if (channelKeys.length > MAX_CHANNELS) {
      for (const stale of channelKeys.slice(0, channelKeys.length - MAX_CHANNELS)) {
        delete state.data.messages[stale];
      }
    }
    this.schedule(state);
  }

  async recentMessages(guildId: string, channelId: string, limit = 30): Promise<StoredMessage[]> {
    const state = await this.loadGuild(guildId);
    const list = state.data.messages[channelId] ?? [];
    return list.slice(Math.max(0, list.length - limit));
  }

  async clearMessages(guildId: string, channelId: string): Promise<void> {
    const state = await this.loadGuild(guildId);
    delete state.data.messages[channelId];
    this.schedule(state);
  }

  // ---- notes ----

  async addNote(guildId: string, input: Omit<Note, "id" | "createdAt">): Promise<Note> {
    const state = await this.loadGuild(guildId);
    const note: Note = {
      ...input,
      text: input.text.slice(0, MAX_NOTE_LENGTH),
      id: newId("n_"),
      createdAt: new Date().toISOString(),
    };
    state.data.notes.push(note);
    if (state.data.notes.length > 300) state.data.notes.splice(0, state.data.notes.length - 300);
    this.schedule(state);
    return note;
  }

  async listNotes(guildId: string): Promise<Note[]> {
    const state = await this.loadGuild(guildId);
    return [...state.data.notes];
  }

  async forgetNote(guildId: string, noteId: string): Promise<boolean> {
    const state = await this.loadGuild(guildId);
    const before = state.data.notes.length;
    state.data.notes = state.data.notes.filter((n) => n.id !== noteId);
    if (state.data.notes.length === before) return false;
    this.schedule(state);
    return true;
  }

  // ---- pending confirmations ----

  async addPending(input: Omit<PendingAction, "id" | "createdAt" | "expiresAt">, ttlSeconds: number): Promise<PendingAction> {
    const state = await this.loadGuild(input.guildId);
    const now = Date.now();
    const action: PendingAction = {
      ...input,
      id: newId("p_"),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlSeconds * 1000).toISOString(),
    };
    state.data.pending = state.data.pending.filter((p) => Date.parse(p.expiresAt) > now);
    state.data.pending.push(action);
    this.schedule(state);
    return action;
  }

  async listPending(guildId: string, channelId?: string): Promise<PendingAction[]> {
    const state = await this.loadGuild(guildId);
    const now = Date.now();
    const live = (state.data.pending ?? []).filter((p) => Date.parse(p.expiresAt) > now);
    return channelId ? live.filter((p) => p.channelId === channelId) : live;
  }

  async removePending(guildId: string, idOrPrefix: string): Promise<PendingAction | null> {
    const state = await this.loadGuild(guildId);
    const now = Date.now();
    state.data.pending = (state.data.pending ?? []).filter((p) => Date.parse(p.expiresAt) > now);
    const index = state.data.pending.findIndex(
      (p) => p.id === idOrPrefix || p.id.startsWith(idOrPrefix) || p.id.slice(2).startsWith(idOrPrefix),
    );
    if (index < 0) return null;
    const [removed] = state.data.pending.splice(index, 1);
    this.schedule(state);
    return removed ?? null;
  }

  // ---- heartbeat / scheduler helpers ----

  /** Channel that holds the most recent stored message (default target for heartbeat reports). */
  async activeChannel(guildId: string): Promise<string | null> {
    const state = await this.loadGuild(guildId);
    let best: { channelId: string; at: number } | null = null;
    for (const [channelId, list] of Object.entries(state.data.messages)) {
      const last = list[list.length - 1];
      if (!last) continue;
      const at = Date.parse(last.at) || 0;
      if (!best || at > best.at) best = { channelId, at };
    }
    return best?.channelId ?? null;
  }

  /** Scheduler bookkeeping that should survive restarts but is not part of user-facing config. */
  async getTimerState(guildId: string): Promise<TimerState> {
    const state = await this.loadGuild(guildId);
    return { ...(state.data.timers ?? {}) };
  }

  async patchTimerState(guildId: string, patch: Partial<TimerState>): Promise<TimerState> {
    const state = await this.loadGuild(guildId);
    state.data.timers = { ...(state.data.timers ?? {}), ...patch };
    this.schedule(state);
    return { ...state.data.timers };
  }

  // ---- scheduled tasks ----

  async listTasks(guildId: string): Promise<ScheduledTask[]> {
    const state = await this.loadGuild(guildId);
    return [...state.data.tasks];
  }

  async addTask(guildId: string, input: Omit<ScheduledTask, "id" | "createdAt">): Promise<ScheduledTask> {
    const state = await this.loadGuild(guildId);
    const task: ScheduledTask = { ...input, id: newId("t_"), createdAt: new Date().toISOString() };
    state.data.tasks.push(task);
    if (state.data.tasks.length > 50) state.data.tasks.splice(0, state.data.tasks.length - 50);
    this.schedule(state);
    return task;
  }

  async updateTask(
    guildId: string,
    id: string,
    patch: Partial<Omit<ScheduledTask, "id" | "createdAt">>,
  ): Promise<ScheduledTask | null> {
    const state = await this.loadGuild(guildId);
    const index = state.data.tasks.findIndex((t) => t.id === id);
    const current = state.data.tasks[index];
    if (index < 0 || !current) return null;
    const updated: ScheduledTask = { ...current, ...patch, id: current.id, createdAt: current.createdAt };
    state.data.tasks[index] = updated;
    this.schedule(state);
    return updated;
  }

  async removeTask(guildId: string, id: string): Promise<boolean> {
    const state = await this.loadGuild(guildId);
    const before = state.data.tasks.length;
    state.data.tasks = state.data.tasks.filter((t) => t.id !== id);
    if (state.data.tasks.length === before) return false;
    this.schedule(state);
    return true;
  }

  /** Find a task by id, id prefix, or (case-insensitive) name. */
  async findTask(guildId: string, ref: string): Promise<ScheduledTask | null> {
    const state = await this.loadGuild(guildId);
    const raw = ref.trim();
    const needle = raw.toLowerCase();
    return (
      state.data.tasks.find(
        (t) =>
          t.id === raw ||
          t.id.toLowerCase() === needle ||
          t.id.slice(2).toLowerCase().startsWith(needle) ||
          t.name.toLowerCase() === needle,
      ) ?? null
    );
  }

  // ---- watchers ----

  async listWatchers(guildId: string): Promise<Watcher[]> {
    const state = await this.loadGuild(guildId);
    return [...state.data.watchers];
  }

  async addWatcher(guildId: string, input: Omit<Watcher, "id" | "createdAt">): Promise<Watcher> {
    const state = await this.loadGuild(guildId);
    const watcher: Watcher = { ...input, id: newId("w_"), createdAt: new Date().toISOString() };
    state.data.watchers.push(watcher);
    if (state.data.watchers.length > 50) state.data.watchers.splice(0, state.data.watchers.length - 50);
    this.schedule(state);
    return watcher;
  }

  async updateWatcher(
    guildId: string,
    id: string,
    patch: Partial<Omit<Watcher, "id" | "createdAt">>,
  ): Promise<Watcher | null> {
    const state = await this.loadGuild(guildId);
    const index = state.data.watchers.findIndex((w) => w.id === id);
    const current = state.data.watchers[index];
    if (index < 0 || !current) return null;
    const updated: Watcher = { ...current, ...patch, id: current.id, createdAt: current.createdAt };
    state.data.watchers[index] = updated;
    this.schedule(state);
    return updated;
  }

  async removeWatcher(guildId: string, id: string): Promise<boolean> {
    const state = await this.loadGuild(guildId);
    const before = state.data.watchers.length;
    state.data.watchers = state.data.watchers.filter((w) => w.id !== id);
    if (state.data.watchers.length === before) return false;
    this.schedule(state);
    return true;
  }

  /** Find a watcher by id, id prefix, or (case-insensitive) name. */
  async findWatcher(guildId: string, ref: string): Promise<Watcher | null> {
    const state = await this.loadGuild(guildId);
    const raw = ref.trim();
    const needle = raw.toLowerCase();
    return (
      state.data.watchers.find(
        (w) =>
          w.id === raw ||
          w.id.toLowerCase() === needle ||
          w.id.slice(2).toLowerCase().startsWith(needle) ||
          w.name.toLowerCase() === needle,
      ) ?? null
    );
  }

  // ---- runtime state ----

  claimedOwnerIds(): string[] {
    return [...this.state.claimedOwnerIds];
  }

  claimCode(): string | undefined {
    return this.state.claimCode;
  }

  async setClaimCode(code: string | undefined): Promise<void> {
    this.state.claimCode = code;
    this.scheduleState();
  }

  async addClaimedOwner(userId: string): Promise<void> {
    if (this.state.claimedOwnerIds.includes(userId)) return;
    this.state.claimedOwnerIds.push(userId);
    this.state.claimCode = undefined;
    this.scheduleState();
  }

  /** Guild IDs permanently excluded, in the order they were recorded. */
  excludedGuildIds(): string[] {
    return [...this.state.excludedGuildIds];
  }

  /** Permanently exclude one guild ID and persist state.json immediately. */
  async excludeGuild(guildId: string): Promise<boolean> {
    if (!/^\d{15,25}$/.test(guildId)) return false;
    if (this.state.excludedGuildIds.includes(guildId)) return false;
    this.state.excludedGuildIds.push(guildId);
    // Write immediately through the serialized state chain, not the debounced timer.
    await this.enqueueStateWrite();
    return true;
  }
}

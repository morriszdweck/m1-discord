import type { TaskSchedule } from "./store.js";

/** Schedule parsing + next-run maths. All times are local time on the bot host (the Pi). */

const WEEKDAYS: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  weds: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};
const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const pad2 = (n: number) => String(n).padStart(2, "0");

export function formatLocal(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** YYYY-MM-DD in local time; used for "once per day" bookkeeping. */
export function localDateKey(date: Date = new Date()): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function describeDuration(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

function atTime(base: Date, hour: number, minute: number): Date {
  const d = new Date(base.getTime());
  d.setHours(hour, minute, 0, 0);
  return d;
}

/** Next occurrence of `schedule` strictly after `after`. */
export function nextRunAfter(schedule: TaskSchedule, after: Date = new Date()): Date {
  const base = new Date(after.getTime());
  switch (schedule.kind) {
    case "once": {
      const at = schedule.at ? new Date(schedule.at) : new Date(base.getTime() + 60_000);
      return at.getTime() > base.getTime() ? at : new Date(base.getTime() + 60_000);
    }
    case "interval": {
      const mins = Math.max(1, schedule.intervalMinutes ?? 60);
      return new Date(base.getTime() + mins * 60_000);
    }
    case "daily": {
      const c = atTime(base, schedule.hour ?? 9, schedule.minute ?? 0);
      if (c.getTime() <= base.getTime()) c.setDate(c.getDate() + 1);
      return c;
    }
    case "weekdays": {
      const c = atTime(base, schedule.hour ?? 9, schedule.minute ?? 0);
      if (c.getTime() <= base.getTime()) c.setDate(c.getDate() + 1);
      while (c.getDay() === 0 || c.getDay() === 6) c.setDate(c.getDate() + 1);
      return c;
    }
    case "weekly": {
      const target = schedule.weekday ?? 1;
      const c = atTime(base, schedule.hour ?? 9, schedule.minute ?? 0);
      let delta = (target - c.getDay() + 7) % 7;
      if (delta === 0 && c.getTime() <= base.getTime()) delta = 7;
      c.setDate(c.getDate() + delta);
      return c;
    }
    default:
      return new Date(base.getTime() + 60 * 60_000);
  }
}

export function describeSchedule(schedule: TaskSchedule): string {
  const hm = `${pad2(schedule.hour ?? 9)}:${pad2(schedule.minute ?? 0)}`;
  switch (schedule.kind) {
    case "once":
      return `once ${schedule.at ? formatLocal(new Date(schedule.at)) : "?"}`;
    case "interval":
      return `every ${describeDuration(schedule.intervalMinutes ?? 60)}`;
    case "daily":
      return `daily ${hm}`;
    case "weekdays":
      return `weekdays ${hm}`;
    case "weekly":
      return `weekly ${DAY_NAMES[schedule.weekday ?? 1]} ${hm}`;
    default:
      return hm;
  }
}

function parseTimeOfDay(text: string): { hour: number; minute: number } | null {
  const m = /(?:^|\s|at\s)(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(text);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  const ampm = m[3]?.toLowerCase();
  if (ampm === "pm" && hour < 12) hour += 12;
  if (ampm === "am" && hour === 12) hour = 0;
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

function parseOnce(text: string, now: Date): Date {
  const full = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ t]+(\d{1,2})(?::(\d{2}))?)?$/.exec(text.trim());
  if (full) {
    const year = Number(full[1]);
    const month = Number(full[2]);
    const day = Number(full[3]);
    const hour = full[4] !== undefined ? Number(full[4]) : 9;
    const minute = full[5] !== undefined ? Number(full[5]) : 0;
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
      throw new Error(`"${text}" is not a valid date/time.`);
    }
    const d = new Date(year, month - 1, day, hour, minute, 0, 0);
    if (d.getMonth() !== month - 1 || d.getDate() !== day) throw new Error(`"${text}" is not a valid date.`);
    return d;
  }
  const time = parseTimeOfDay(text);
  if (time) {
    const d = atTime(now, time.hour, time.minute);
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
    return d;
  }
  throw new Error(`Could not read "${text}". Use "once 2026-12-16 18:00" or "once 18:00".`);
}

export interface ParsedSchedule {
  schedule: TaskSchedule;
  scheduleText: string;
  nextRunAt: string;
}

/**
 * Parses friendly schedule strings:
 *   "daily 09:00" · "every day at 9am" · "weekdays 08:30" · "weekly mon 10:00" · "every monday at 10:00"
 *   "every 30m" · "every 6h" · "in 2h" · "in 45m" · "once 2026-12-16 18:00" · "once 18:00" · "09:00"
 */
export function parseSchedule(input: string, now: Date = new Date()): ParsedSchedule {
  const raw = input.trim().toLowerCase().replace(/\s+/g, " ");
  if (!raw) throw new Error("Schedule is empty.");

  let m: RegExpExecArray | null = null;

  // "in 2h", "in 45m", "in 1h 30m"
  m = /^in\s+((?:\d+\s*(?:h|hr|hrs|hour|hours)\s*)?(?:\d+\s*(?:m|min|mins|minute|minutes)\s*)?)$/.exec(raw);
  if (m) {
    const h = /(\d+)\s*(?:h|hr|hrs|hour|hours)/.exec(m[1] ?? "");
    const mm = /(\d+)\s*(?:m|min|mins|minute|minutes)/.exec(m[1] ?? "");
    const total = (h ? Number(h[1]) * 60 : 0) + (mm ? Number(mm[1]) : 0);
    if (!total) throw new Error('Could not read the duration. Try "in 2h" or "in 45m".');
    const at = new Date(now.getTime() + total * 60_000);
    return {
      schedule: { kind: "once", at: at.toISOString() },
      scheduleText: `once ${formatLocal(at)} (in ${describeDuration(total)})`,
      nextRunAt: at.toISOString(),
    };
  }

  // "hourly", "every hour"
  if (raw === "hourly" || raw === "every hour") {
    const at = new Date(now.getTime() + 60 * 60_000);
    return { schedule: { kind: "interval", intervalMinutes: 60 }, scheduleText: "every 1h", nextRunAt: at.toISOString() };
  }

  // "every 30m", "every 2h", "every 90 minutes"
  m = /^every\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/.exec(raw);
  if (m) {
    const n = Number(m[1]);
    const unit = m[2] ?? "m";
    const minutes = unit.startsWith("h") ? n * 60 : n;
    if (minutes < 1) throw new Error("Interval must be at least 1 minute.");
    const at = new Date(now.getTime() + minutes * 60_000);
    return {
      schedule: { kind: "interval", intervalMinutes: minutes },
      scheduleText: `every ${describeDuration(minutes)}`,
      nextRunAt: at.toISOString(),
    };
  }

  // "once 2026-12-16 18:00", "once 18:00"
  m = /^once\s+(.+)$/.exec(raw);
  if (m) {
    const at = parseOnce(m[1] ?? "", now);
    if (at.getTime() <= now.getTime()) {
      throw new Error(`That time is in the past (${formatLocal(at)}). Pick a future time.`);
    }
    return { schedule: { kind: "once", at: at.toISOString() }, scheduleText: `once ${formatLocal(at)}`, nextRunAt: at.toISOString() };
  }

  // daily / weekdays / weekly
  const isDaily = /\b(daily|every day|each day)\b/.test(raw);
  const weeklyWord = /\b(weekly|every week)\b/.test(raw);
  let weekday: number | null = null;
  for (const token of Object.keys(WEEKDAYS)) {
    if (new RegExp(`\\b${token}\\b`).test(raw)) {
      weekday = WEEKDAYS[token] ?? null;
      break;
    }
  }
  const isWeekdays = /\b(weekdays?|every weekday|weekday)\b/.test(raw);

  if (isDaily || isWeekdays || weekday !== null || weeklyWord) {
    // "daily" / "weekly" with no time default to 09:00.
    const time = parseTimeOfDay(raw) ?? { hour: 9, minute: 0 };
    if (isWeekdays) {
      const schedule: TaskSchedule = { kind: "weekdays", hour: time.hour, minute: time.minute };
      return { schedule, scheduleText: describeSchedule(schedule), nextRunAt: nextRunAfter(schedule, now).toISOString() };
    }
    if (weekday !== null || weeklyWord) {
      const schedule: TaskSchedule = { kind: "weekly", weekday: weekday ?? 1, hour: time.hour, minute: time.minute };
      return { schedule, scheduleText: describeSchedule(schedule), nextRunAt: nextRunAfter(schedule, now).toISOString() };
    }
    const schedule: TaskSchedule = { kind: "daily", hour: time.hour, minute: time.minute };
    return { schedule, scheduleText: describeSchedule(schedule), nextRunAt: nextRunAfter(schedule, now).toISOString() };
  }

  // bare time "09:00" → daily
  if (/^\d{1,2}(?::\d{2})?\s*(?:am|pm)?$/.test(raw)) {
    const time = parseTimeOfDay(raw);
    if (time) {
      const schedule: TaskSchedule = { kind: "daily", hour: time.hour, minute: time.minute };
      return { schedule, scheduleText: describeSchedule(schedule), nextRunAt: nextRunAfter(schedule, now).toISOString() };
    }
  }

  throw new Error(
    `Could not read the schedule "${input}". Examples: "daily 09:00", "weekdays 08:30", "weekly mon 10:00", "every 6h", "in 2h", "once 2026-12-16 18:00".`,
  );
}

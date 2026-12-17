/**
 * Shared vocabulary for channel / check watchers: which kinds of changes a watcher can react to
 * and how a `changes` option (comma-separated string) is parsed and matched.
 */

export const CHANGE_KINDS = [
  "created",
  "deleted",
  "renamed",
  "topic",
  "slowmode",
  "nsfw",
  "locked",
  "category",
  "role",
] as const;

export type ChangeKind = (typeof CHANGE_KINDS)[number];

export interface Change {
  kind: ChangeKind;
  text: string;
}

/** Friendly aliases people (and the model) naturally use. */
const ALIASES: Record<string, ChangeKind[]> = {
  create: ["created"],
  added: ["created"],
  remove: ["deleted"],
  removed: ["deleted"],
  name: ["renamed"],
  names: ["renamed"],
  rename: ["renamed"],
  renamed: ["renamed"],
  topic: ["topic"],
  topics: ["topic"],
  status: ["topic", "slowmode", "nsfw", "locked"],
  statuses: ["topic", "slowmode", "nsfw", "locked"],
  slowmode: ["slowmode"],
  nsfw: ["nsfw"],
  locked: ["locked"],
  lock: ["locked"],
  unlock: ["locked"],
  category: ["category"],
  categories: ["category"],
  moved: ["category"],
  role: ["role"],
  roles: ["role"],
  permissions: ["role"],
  permission: ["role"],
  perms: ["role"],
};

/**
 * Parse a `changes` option into a normalized list of change kinds.
 * Empty / missing → ["all"] (any change). "all" (or "any" / "*") → ["all"].
 * Throws an Error with a friendly message for unknown kinds.
 */
export function parseChangeKinds(raw: string | undefined | null): string[] {
  const parts = String(raw ?? "")
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return ["all"];
  const out = new Set<string>();
  for (const part of parts) {
    if (part === "all" || part === "any" || part === "*" || part === "everything") return ["all"];
    if ((CHANGE_KINDS as readonly string[]).includes(part)) {
      out.add(part);
      continue;
    }
    const alias = ALIASES[part];
    if (alias) {
      for (const kind of alias) out.add(kind);
      continue;
    }
    throw new Error(
      `Unknown change kind "${part}". Valid kinds: ${CHANGE_KINDS.join(", ")}, all (aliases: name, status, roles).`,
    );
  }
  return [...out];
}

/** Does a watcher with this `changes` filter care about `kind`? */
export function changeKindMatches(filter: string[] | undefined, kind: ChangeKind): boolean {
  if (!filter || filter.length === 0) return true;
  if (filter.includes("all")) return true;
  return filter.includes(kind);
}

/** Keep only the changes the watcher's filter cares about. */
export function filterChanges<T extends { kind: ChangeKind }>(filter: string[] | undefined, changes: T[]): T[] {
  return changes.filter((c) => changeKindMatches(filter, c.kind));
}

/** Human label for a `changes` filter, e.g. "renamed, topic" or "any change". */
export function describeChanges(filter: string[] | undefined): string {
  if (!filter || filter.length === 0 || filter.includes("all")) return "any change";
  return filter.join(", ");
}

/** Normalize a stored `changes` value for display or matching (legacy/undefined → ["all"]). */
export function normalizeStoredChanges(filter: string[] | undefined): string[] {
  if (!filter || filter.length === 0) return ["all"];
  return filter;
}

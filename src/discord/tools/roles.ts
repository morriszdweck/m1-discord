import { PermissionFlagsBits, type Role } from "discord.js";
import { BOOL, INT, STR, STR_ARR, objectSchema } from "../../agent/schema.js";
import { ensureActorPermissions, ensureBotPermissions, permissionBits, permissionNameList, requireGuild } from "../guards.js";
import { resolveMember, resolveRole } from "../resolve.js";
import { ToolError, type ToolDef } from "./types.js";

function summary(role: Role) {
  const perms = permissionNameList(role.permissions.bitfield);
  return {
    id: role.id,
    name: role.name,
    color: role.hexColor,
    position: role.position,
    hoist: role.hoist,
    mentionable: role.mentionable,
    managed: role.managed,
    member_count: role.members.size,
    // Cap the list: admin roles carry 40+ names each, which bloats listings for no benefit.
    permissions: perms.slice(0, 12),
    permission_count: perms.length,
  };
}

function parseColor(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "number") return raw;
  const text = String(raw).trim();
  if (/^#?[0-9a-f]{6}$/i.test(text)) return Number.parseInt(text.replace("#", ""), 16);
  if (/^\d+$/.test(text)) return Number(text);
  throw new ToolError(`"${text}" is not a color. Use a hex value like #1abc9c.`);
}

/** Discord refuses role edits above the bot's own highest role; explain that clearly. */
function ensureRoleHierarchy(guild: ReturnType<typeof requireGuild>, role: Role): void {
  const me = guild.members.me;
  if (!me) throw new ToolError("I am still syncing with this server; try again in a moment.");
  if (role.managed) throw new ToolError(`"${role.name}" is managed by an integration and cannot be edited.`);
  if (role.position >= me.roles.highest.position && !me.permissions.has(PermissionFlagsBits.Administrator)) {
    throw new ToolError(`"${role.name}" is at or above my highest role, so Discord will not let me edit it.`);
  }
}

export const roleTools: ToolDef[] = [
  {
    name: "list_roles",
    description: "List all roles with ids, colors, positions, member counts, and permissions.",
    schema: objectSchema({}),
    execute: async (ctx) => {
      const guild = requireGuild(ctx);
      const roles = [...guild.roles.cache.values()].sort((a, b) => b.position - a.position).map(summary);
      return { count: roles.length, roles };
    },
  },
  {
    name: "create_role",
    description: "Create a role with optional color, hoist, mentionable, and permissions.",
    schema: objectSchema(
      {
        name: STR("Role name."),
        color: STR("Hex color like #5865f2 (optional)."),
        hoist: BOOL("Show separately in the member list (optional)."),
        mentionable: BOOL("Allow anyone to mention it (optional)."),
        permissions: STR_ARR("Permission names to grant, e.g. [\"ManageMessages\"]."),
      },
      ["name"],
    ),
    write: true,
    requires: PermissionFlagsBits.ManageRoles,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      ensureBotPermissions(guild, null, [PermissionFlagsBits.ManageRoles], "create roles");
      ensureActorPermissions(ctx, null, [PermissionFlagsBits.ManageRoles], "create roles");
      const role = await guild.roles.create({
        name: String(args.name),
        color: parseColor(args.color),
        hoist: args.hoist === undefined ? undefined : Boolean(args.hoist),
        mentionable: args.mentionable === undefined ? undefined : Boolean(args.mentionable),
        permissions: permissionBits(args.permissions as string[] | undefined),
        reason: `Requested by ${ctx.userName} via M1`,
      });
      return { created: summary(role) };
    },
  },
  {
    name: "edit_role",
    description: "Rename a role or change its color, hoist, mentionable flag, or permissions.",
    schema: objectSchema(
      {
        role: STR("Role name, id, or @mention."),
        name: STR("New name (optional)."),
        color: STR("New hex color (optional)."),
        hoist: BOOL("Show separately (optional)."),
        mentionable: BOOL("Mentionable (optional)."),
        permissions: STR_ARR("Replace the entire permission set with these names (optional)."),
        add_permissions: STR_ARR("Grant these permissions, keeping the rest (optional)."),
        remove_permissions: STR_ARR("Revoke these permissions (optional)."),
      },
      ["role"],
    ),
    write: true,
    requires: PermissionFlagsBits.ManageRoles,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const role = resolveRole(guild, String(args.role));
      ensureBotPermissions(guild, null, [PermissionFlagsBits.ManageRoles], "edit roles");
      ensureActorPermissions(ctx, null, [PermissionFlagsBits.ManageRoles], "edit roles");
      ensureRoleHierarchy(guild, role);

      const patch: Record<string, unknown> = { reason: `Requested by ${ctx.userName} via M1` };
      if (args.name !== undefined) patch.name = String(args.name);
      if (args.color !== undefined) patch.color = parseColor(args.color);
      if (args.hoist !== undefined) patch.hoist = Boolean(args.hoist);
      if (args.mentionable !== undefined) patch.mentionable = Boolean(args.mentionable);

      let bits: bigint | undefined;
      if (args.permissions !== undefined) bits = permissionBits(args.permissions as string[]);
      if (args.add_permissions !== undefined) bits = (bits ?? role.permissions.bitfield) | permissionBits(args.add_permissions as string[]);
      if (args.remove_permissions !== undefined) {
        bits = (bits ?? role.permissions.bitfield) & ~permissionBits(args.remove_permissions as string[]);
      }
      if (bits !== undefined) patch.permissions = bits;

      await role.edit(patch);
      return { updated: summary(role) };
    },
  },
  {
    name: "delete_role",
    description: "Permanently delete a role. Destructive: requires confirmation.",
    schema: objectSchema({ role: STR("Role name, id, or @mention.") }, ["role"]),
    write: true,
    destructive: true,
    requires: PermissionFlagsBits.ManageRoles,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const role = resolveRole(guild, String(args.role));
      if (role.id === guild.id) throw new ToolError("The @everyone role cannot be deleted.");
      ensureBotPermissions(guild, null, [PermissionFlagsBits.ManageRoles], "delete roles");
      ensureActorPermissions(ctx, null, [PermissionFlagsBits.ManageRoles], "delete roles");
      ensureRoleHierarchy(guild, role);
      const name = role.name;
      await role.delete(`Deleted by ${ctx.userName} via M1`);
      return { deleted: name, id: role.id };
    },
  },
  {
    name: "set_role_position",
    description: "Move a role up or down in the hierarchy. 0 is the lowest position.",
    schema: objectSchema(
      { role: STR("Role name or id."), position: INT("Target position (0 = bottom).", { minimum: 0, maximum: 500 }) },
      ["role", "position"],
    ),
    write: true,
    requires: PermissionFlagsBits.ManageRoles,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const role = resolveRole(guild, String(args.role));
      ensureBotPermissions(guild, null, [PermissionFlagsBits.ManageRoles], "move roles");
      ensureActorPermissions(ctx, null, [PermissionFlagsBits.ManageRoles], "move roles");
      ensureRoleHierarchy(guild, role);
      const updated = await role.setPosition(Number(args.position));
      return { role: updated.name, position: updated.position };
    },
  },
  {
    name: "add_role_to_member",
    description: "Give a role to a member.",
    schema: objectSchema({ member: STR("Member name, id, or mention."), role: STR("Role name or id.") }, ["member", "role"]),
    write: true,
    requires: PermissionFlagsBits.ManageRoles,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const role = resolveRole(guild, String(args.role));
      const member = await resolveMember(guild, String(args.member));
      ensureBotPermissions(guild, null, [PermissionFlagsBits.ManageRoles], "assign roles");
      ensureActorPermissions(ctx, null, [PermissionFlagsBits.ManageRoles], "assign roles");
      ensureRoleHierarchy(guild, role);
      await member.roles.add(role, `Added by ${ctx.userName} via M1`);
      return { member: member.user.username, role: role.name, added: true };
    },
  },
  {
    name: "remove_role_from_member",
    description: "Remove a role from a member.",
    schema: objectSchema({ member: STR("Member name, id, or mention."), role: STR("Role name or id.") }, ["member", "role"]),
    write: true,
    requires: PermissionFlagsBits.ManageRoles,
    execute: async (ctx, args) => {
      const guild = requireGuild(ctx);
      const role = resolveRole(guild, String(args.role));
      const member = await resolveMember(guild, String(args.member));
      ensureBotPermissions(guild, null, [PermissionFlagsBits.ManageRoles], "remove roles");
      ensureActorPermissions(ctx, null, [PermissionFlagsBits.ManageRoles], "remove roles");
      ensureRoleHierarchy(guild, role);
      await member.roles.remove(role, `Removed by ${ctx.userName} via M1`);
      return { member: member.user.username, role: role.name, removed: true };
    },
  },
];

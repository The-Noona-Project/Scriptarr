/** Scoped Discord edits. No raw bitfields, role assignment or deletion from the web. */
import {createHash} from "node:crypto";
const digest = (x) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const check = (ok, msg) => {
  if (!ok) throw Error(msg);
};
const types = [0, 2, 4, 5];
const fields = ["ViewChannel", "SendMessages", "ReadMessageHistory", "Connect", "Speak"];
const permission = (bits, k) => bits?.has(k, false);
const mask = (bits) => Object.fromEntries(fields.map((k) => [k, !!permission(bits, k)]));

export async function guildSnapshot(g) {
  const [roles, channels, me] = await Promise.all([
    g.roles.fetch(),
    g.channels.fetch(),
    g.members.fetchMe({force: true}),
  ]);
  const list = [...channels.values()]
    .filter((c) => c && types.includes(c.type))
    .sort((a, b) => a.id.localeCompare(b.id));
  const server = {
    guild: g.id,
    channels: list.map((c) => ({
      id: c.id,
      name: c.name,
      type: c.type,
      parent: c.parentId,
      position: c.rawPosition,
      overwrites: [...c.permissionOverwrites.cache.values()]
        .map((o) => ({id: o.id, allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString()}))
        .sort((a, b) => a.id.localeCompare(b.id)),
    })),
    roles: [...roles.values()]
      .map((r) => ({
        id: r.id,
        name: r.name,
        position: r.position,
        permissions: r.permissions.bitfield.toString(),
        managed: r.managed,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
  return {
    revision: digest(server),
    guild: g.id,
    roles: [...roles.values()].map((r) => ({
      id: r.id,
      name: r.name,
      editable: r.editable && !r.managed && r.id !== g.id,
      permissions: mask(r.permissions),
      position: r.position,
    })),
    channels: list.map((c) => ({
      id: c.id,
      name: c.name,
      parent: c.parentId,
      type: c.type,
      position: c.rawPosition,
      access: Object.fromEntries([...roles.values()].map((r) => [r.id, mask(c.permissionsFor(r))])),
      editable: c.permissionsFor(me)?.has("ManageChannels") === true,
    })),
  };
}

export async function editServer(g, body) {
  const before = await guildSnapshot(g);
  if (body.phase === "read") return before;
  check(body.revision === before.revision, "Server changed. Refresh before editing.");
  const {op, id, parent, roleId, field, value} = body,
    name = String(body.name || "").trim();
  const me = g.members.me,
    role = g.roles.cache.get(roleId),
    channel = g.channels.cache.get(id);
  const reason = "Pax-Kun owner change " + body.requestId;
  const needsName = ["role", "text", "voice", "category", "rename", "renameRole"].includes(op);
  if (needsName)
    check(name.length > 0 && name.length <= 90 && !/[\\/@<>\x00-\x1f]/.test(name), "Enter a valid name.");
  let apply, summary;
  if (["role", "text", "voice", "category"].includes(op)) {
    const isRole = op === "role";
    check(me.permissions.has(isRole ? "ManageRoles" : "ManageChannels"), "Bot permission missing.");
    check(
      !(isRole ? before.roles : before.channels).some((x) => x.name.toLowerCase() === name.toLowerCase()),
      "Name already in use.",
    );
    if (!isRole && op !== "category")
      check(
        before.channels.some((x) => x.type === 4 && x.id === parent),
        "Choose an existing category.",
      );
    summary =
      "Create " +
      op +
      " · " +
      name +
      (isRole
        ? " without permissions"
        : op === "category"
          ? " · hidden from everyone except admins and the bot"
          : " · inherit access from " + g.channels.cache.get(parent).name);
    apply = () =>
      isRole
        ? g.roles.create({name, permissions: [], reason})
        : g.channels.create({
            type: {text: 0, voice: 2, category: 4}[op],
            name,
            reason,
            ...(op === "category"
              ? {
                  permissionOverwrites: [
                    {id: g.id, deny: ["ViewChannel"]},
                    {id: me.id, allow: ["ViewChannel", "ManageChannels", "ManageRoles"]},
                  ],
                }
              : {parent}),
          });
  } else if (["renameRole", "moveRole", "rolePermission"].includes(op)) {
    check(
      role?.editable && !role.managed && role.id !== g.id && me.permissions.has("ManageRoles"),
      "Role protected by Discord hierarchy.",
    );
    if (op === "renameRole") {
      summary = "Rename " + role.name + " → " + name;
      apply = () => role.setName(name, reason);
    } else if (op === "moveRole") {
      const position = Number(body.position);
      check(
        Number.isInteger(position) && position > 0 && position < me.roles.highest.position,
        "Invalid role position.",
      );
      summary = "Move " + role.name + " from " + role.position + " to " + position;
      apply = () => role.setPosition(position, {reason});
    } else {
      check(
        fields.includes(field) &&
          typeof value === "boolean" &&
          me.permissions.has(field) &&
          !role.permissions.has("Administrator"),
        "Permission unavailable.",
      );
      const perm = new role.permissions.constructor(role.permissions.bitfield);
      summary =
        role.name + " · " + field + " " + permission(role.permissions, field) + " → " + value + " across the server";
      apply = () => role.setPermissions(value ? perm.add(field) : perm.remove(field), reason);
    }
  } else {
    check(
      channel && types.includes(channel.type) && channel.permissionsFor(me)?.has("ManageChannels"),
      "Channel unavailable or protected.",
    );
    if (op === "rename") {
      summary = "Rename " + channel.name + " → " + name;
      apply = () => channel.setName(name, reason);
    } else if (op === "move") {
      check(channel.type !== 4 && before.channels.some((x) => x.id === parent && x.type === 4), "Invalid category.");
      summary = "Move " + channel.name + " to " + g.channels.cache.get(parent).name + " · keep existing permissions";
      apply = () => channel.setParent(parent, {lockPermissions: false, reason});
    } else {
      check(
        op === "access" &&
          role &&
          (role.id === g.id || role.editable) &&
          !role.managed &&
          fields.includes(field) &&
          [true, false, null].includes(value) &&
          channel.permissionsFor(me).has(["ManageRoles", field]) &&
          !role.permissions.has("Administrator"),
        "Permission unavailable.",
      );
      const old = channel.permissionOverwrites.cache.get(role.id);
      const current = permission(old?.allow, field) ? "Allow" : permission(old?.deny, field) ? "Deny" : "Inherit";
      summary =
        channel.name +
        " · " +
        role.name +
        " · " +
        field +
        " " +
        current +
        " → " +
        (value === null ? "Inherit" : value ? "Allow" : "Deny");
      if (channel.type === 4) {
        const children = [...g.channels.cache.values()].filter(
          (c) => c.parentId === channel.id && c.permissionsLocked === true,
        );
        summary += " · includes " + children.length + " synchronized channels";
      }
      apply = () => channel.permissionOverwrites.edit(role, {[field]: value}, {reason});
    }
  }
  const token = digest([
    before.revision,
    body.requestId,
    op,
    id,
    parent,
    roleId,
    field,
    value,
    name,
    body.position,
    summary,
  ]);
  if (body.phase === "preview") return {summary, token};
  check(body.phase === "apply" && body.token === token, "Preview this exact change first.");
  await apply();
  return {summary, applied: true};
}

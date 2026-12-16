/** @file Managed notification roles and one persistent self-service panel. */
import {createHash} from "node:crypto";

export const NOTIFICATION_TYPES = Object.freeze({manga: "Manga", manhwa: "Manhwa", manhua: "Manhua", oel: "OEL"});
const checked = response => {if (!response?.ok) throw new Error("Notification-role setup could not be saved."); return response.payload;};
const reconciliations = new WeakMap();

/** Render stateless role controls; membership is private and never encoded in the shared panel.
 * @returns {object} Discord panel message.
 */
export const notificationRolePanel = () => ({content: "🔔 **Choose your notification roles**\nChoose library types for new-title and chapter alerts, or Trivia for round-start pings. Click a role again to remove it. Follow individual titles for private chapter DMs. Clear alerts keeps your Reader role and title follows.",
  allowedMentions: {parse: []}, components: [
    {type: 1, components: Object.entries({...NOTIFICATION_TYPES, trivia: "Trivia"}).map(([type, label]) => ({type: 2, style: 2, label, custom_id: `reader-role:${type}`}))},
    {type: 1, components: [
      {type: 2, style: 2, label: "My selections", custom_id: "reader-role:status"},
      {type: 2, style: 2, label: "Clear alerts", custom_id: "reader-role:clear"},
      {type: 2, style: 2, label: "Help", custom_id: "reader-help:panel"}]}]});

/** Reconcile only explicitly managed, permission-free roles and a reader-visible panel.
 * @param {object} options Connected Discord client, settings and Sage journal.
 * @returns {Promise<object>} Published panel and role identities.
 */
export const reconcileNotificationRoles = options => {
  const previous = reconciliations.get(options.client) || Promise.resolve();
  const next = previous.catch(() => {}).then(() => reconcile(options));
  reconciliations.set(options.client, next);
  void next.finally(() => {if (reconciliations.get(options.client) === next) reconciliations.delete(options.client);}).catch(() => {});
  return next;
};

const reconcile = async ({client, settings, sage}) => {
  if(sage.community){
    const config=checked(await sage.community("config"));
    if(config.enabled){
      const p=config.policy;
      if(p.guild!==settings.guildId || !p.panel)throw new Error("Check the community roles panel.");
      return {...settings.notifications,notificationRoleChannelId:p.channels.roles,notificationRoleMessageId:p.panel};
    }
  }
  const guild = await client.guilds.fetch(settings.guildId), me = await guild.members.fetchMe();
  const roles = await guild.roles.fetch();
  // Repair a journaled settings projection before any Discord mutations.
  let record = checked(await sage.notificationRoleSetup({}));
  const ids = {...record.settings.notificationRoleIdsByLibraryType};
  for (const [type, label] of Object.entries(NOTIFICATION_TYPES)) {
    let role = ids[type] ? roles.get(ids[type]) : null;
    if (!role) {
      const candidates = [...roles.values()].filter(r => r.name === `~${label}~`);
      if (candidates.length > 1) throw new Error(`Multiple ${label} notification roles need reconciliation.`);
      role = candidates[0] || await guild.roles.create({name: `~${label}~`, permissions: 0n, mentionable: false, reason: "Reader notification opt-in"});
    }
    if (role.managed || role.permissions.bitfield !== 0n || role.position >= me.roles.highest.position || role.name !== `~${label}~`) throw new Error(`The ${label} notification role is not safely manageable.`);
    ids[type] = role.id;
    record = checked(await sage.notificationRoleSetup({notificationRoleIdsByLibraryType: ids}));
  }
  let triviaRole = record.settings.triviaRoleId ? roles.get(record.settings.triviaRoleId) : null;
  if (!triviaRole) {
    const matches = [...roles.values()].filter(r => r.name === "~Trivia~");
    if (matches.length > 1) throw new Error("Multiple Trivia roles need reconciliation.");
    triviaRole = matches[0] || await guild.roles.create({name: "~Trivia~", permissions: 0n, mentionable: false, reason: "Trivia notification opt-in"});
  }
  if (triviaRole.managed || triviaRole.permissions.bitfield !== 0n || triviaRole.position >= me.roles.highest.position || triviaRole.name !== "~Trivia~") throw new Error("Trivia role is not safely manageable.");
  record = checked(await sage.notificationRoleSetup({triviaRoleId: triviaRole.id}));
  const channels = await guild.channels.fetch();
  const feed = channels.get(settings.notifications.releaseChannelIdsByLibraryType?.manga || settings.notifications.releaseChannelId);
  if (!feed) throw new Error("A reader release channel is required to establish visibility.");
  const visibility = candidate => [...candidate.permissionOverwrites.cache.values()].map(o =>
    [o.id, o.type, o.allow.bitfield.toString(), o.deny.bitfield.toString()]).sort((a, b) => a[0].localeCompare(b[0]));
  let channel = record.settings.notificationRoleChannelId ? channels.get(record.settings.notificationRoleChannelId) : null;
  if (!channel) {
    const matches = [...channels.values()].filter(c => c?.name === "get-roles" && c.parentId === feed.parentId);
    if (matches.length > 1) throw new Error("Multiple get-roles channels need reconciliation.");
    channel = matches[0] || await guild.channels.create({name: "get-roles", type: 0, parent: feed.parentId,
      topic: "Choose Pax-Kun notification roles. Follow titles for private chapter updates.",
      permissionOverwrites: [...feed.permissionOverwrites.cache.values()].map(o => ({id: o.id, type: o.type, allow: o.allow.bitfield, deny: o.deny.bitfield}))});
    record = checked(await sage.notificationRoleSetup({notificationRoleChannelId: channel.id}));
  }
  if (channel.parentId !== feed.parentId || JSON.stringify(visibility(channel)) !== JSON.stringify(visibility(feed))) {
    throw new Error("The get-roles channel visibility must match the reader release channel before publishing the panel.");
  }
  const payload = notificationRolePanel();
  let message;
  if (record.settings.notificationRoleMessageId) {
    message = await channel.messages.fetch(record.settings.notificationRoleMessageId).catch(error => {if (error.code !== 10008) throw error; return null;});
    if (message && message.author.id !== client.user.id) throw new Error("The configured panel belongs to another author.");
    if (!message) record = checked(await sage.notificationRoleSetup({notificationRoleMessageId: "", panelAttemptedAt: ""}));
  }
  if (!message) {
    const history = [...(await channel.messages.fetch({limit: 100})).values()];
    const matches = history.filter(m => m.author.id === client.user.id && m.content === payload.content);
    if (matches.length > 1) throw new Error("Multiple role panels need reconciliation.");
    message = matches[0];
    if (!message) {
      const start = record.setup.panelAttemptedAt;
      if (start && Date.now() - Date.parse(start) >= 120000) throw new Error("The previous panel send needs reconciliation before retrying.");
      if (!start) record = checked(await sage.notificationRoleSetup({panelAttemptedAt: new Date().toISOString()}));
      const nonce = createHash("sha256").update(`roles:${settings.guildId}:${channel.id}:${record.setup.panelAttemptedAt}`).digest("hex").slice(0, 25);
      message = await channel.send({...payload, nonce, enforceNonce: true});
    }
  }
  await message.edit(payload);
  const result = {notificationRoleIdsByLibraryType: ids, notificationRoleChannelId: channel.id, notificationRoleMessageId: message.id,
    notificationRolesEnabledAt: record.settings.notificationRolesEnabledAt || new Date().toISOString()};
  checked(await sage.notificationRoleSetup(result));
  return result;
};

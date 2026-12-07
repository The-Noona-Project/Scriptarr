/** @file New-human Reader access with durable receipts and offline reconciliation. */
import {createHash, randomUUID} from "node:crypto";

const checked = result => {if (!result?.ok) throw new Error("Onboarding receipt unavailable."); return result.payload;};

/** Create an onboarding runtime, with no existing-member backfill.
 * @param {object} options Discord connection, Sage and live settings.
 * @returns {object} Member event, reconciliation and shutdown hooks.
 */
export const createOnboardingRuntime = ({discord, sage, getSettings, publicBaseUrl, getBrandName, logger}) => {
  const gates = new Map(); let timer, stopped = false, scanning;
  const processMember = async (member, isUpdate = false, screeningCompleted = false) => {
    const settings = getSettings(), onboarding = settings.onboarding || {};
    const joinedAt = member?.joinedAt?.toISOString?.() || (member?.joinedTimestamp ? new Date(member.joinedTimestamp).toISOString() : "");
    if (member?.user?.bot || member?.guild?.id !== settings.guildId || !joinedAt || member.pending || stopped) return;
    if (onboarding.autoReaderRoleEnabled) {
      if (!onboarding.readerRoleEnabledAt || Date.parse(joinedAt) < Date.parse(onboarding.readerRoleEnabledAt)) return;
    } else if (isUpdate && !screeningCompleted || !onboarding.channelId) return;
    const body = {guildId: settings.guildId, discordUserId: member.user.id, joinedAt, bot: false};
    const save = async patch => checked(await sage.onboarding({...body, patch}));
    let receipt = await save({});
    if (receipt.ignored) return;
    if (!receipt.roleHandled) {
      const me = await member.guild.members.fetchMe(), role = await member.guild.roles.fetch(receipt.roleId);
      if (!role || role.managed || role.position >= me.roles.highest.position || !me.permissions.has("ManageRoles")) throw new Error("Reader role cannot be managed; check role hierarchy and Manage Roles.");
      if (!member.roles.cache.has(role.id)) {
        // An unknown previous add may have succeeded and then been removed by a moderator.
        if (receipt.roleAttemptedAt && !receipt.roleRetryable) return;
        const roleAttemptId = randomUUID();
        receipt = await save({roleAttemptedAt: new Date().toISOString(), roleAttemptId});
        if (receipt.roleAttemptId !== roleAttemptId) return;
        try {await member.roles.add(role.id, "Automatic Reader access for a new join"); member = await member.guild.members.fetch({user: member.user.id, force: true});}
        catch (error) {await save({roleRetryable: [50013, 50001].includes(error.code)}); throw error;}
      }
      receipt = await save({roleHandled: true});
    }
    if (!onboarding.channelId || receipt.messageId || (receipt.roleRequired !== false && !member.roles.cache.has(receipt.roleId))) return;
    const channel = await member.guild.channels.fetch(onboarding.channelId);
    let message;
    const nonce = createHash("sha256").update(receipt.key).digest("hex").slice(0, 25);
    if (receipt.welcomeAttemptedAt) {
      const history = await channel.messages.fetch({limit: 100});
      message = [...history.values()].find(m => m.author.id === discord.client.user.id && (m.nonce === nonce || m.components?.some(row => row.components?.some(c => c.customId === `reader-help:welcome:${nonce}`))));
      if (!message && Date.now() - Date.parse(receipt.welcomeAttemptedAt) >= 120000) return;
    } else receipt = await save({welcomeAttemptedAt: new Date().toISOString()});
    if (!message) {
      const values = {siteName: getBrandName?.() || member.guild.name, username: member.user.username, user_mention: `<@${member.user.id}>`, guild_name: member.guild.name, guild_id: member.guild.id, moon_url: publicBaseUrl};
      const content = (onboarding.template || "Welcome, {user_mention}!").replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match);
      const base = publicBaseUrl.replace(/\/+$/, "");
      message = await channel.send({content, nonce, enforceNonce: true, allowedMentions: {users: [member.user.id], parse: []}, components: [{type: 1, components: [
        {type: 2, style: 5, label: "Start reading", url: `${base}/library`},
        ...(settings.notifications.notificationRoleChannelId ? [{type: 2, style: 5, label: "Get notification roles", url: `https://discord.com/channels/${settings.guildId}/${settings.notifications.notificationRoleChannelId}`}] : []),
        {type: 2, style: 2, label: "Help", custom_id: `reader-help:welcome:${nonce}`}]}]});
    }
    await save({messageId: message.id, channelId: channel.id});
  };
  const member = (value, isUpdate = false, screeningCompleted = false) => {
    const key = value?.user?.id || "unknown";
    const next = (gates.get(key) || Promise.resolve()).catch(() => {}).then(() => processMember(value, isUpdate, screeningCompleted));
    gates.set(key, next); void next.finally(() => {if (gates.get(key) === next) gates.delete(key);}).catch(() => {}); return next;
  };
  const reconcile = () => {
    if (scanning) return scanning;
    scanning = (async () => {
      const settings = getSettings();
      if (!settings.onboarding?.autoReaderRoleEnabled || stopped) return;
      const guild = await discord.client.guilds.fetch(settings.guildId); let after;
      for (let page = 0; page < 1000 && !stopped; page++) {
        const members = await guild.members.list({limit: 1000, ...(after ? {after} : {})});
        for (const entry of members.values()) {if (stopped) break; await member(entry).catch(error => logger?.warn?.("Reader join needs retry or inspection.", {userId: entry.user?.id, error}));}
        if (members.size < 1000) break;
        const next = [...members.keys()].at(-1); if (!next || next === after) throw new Error("Incomplete onboarding member pagination."); after = next;
      }
    })().finally(() => {scanning = null;}); return scanning;
  };
  return {member, reconcile,
    async start() {stopped = false; await reconcile().catch(error => logger?.warn?.("Onboarding reconciliation deferred.", {error})); timer = setInterval(() => {void reconcile().catch(error => logger?.warn?.("Onboarding retry deferred.", {error}));}, 300000); timer.unref?.();},
    stop() {stopped = true; clearInterval(timer);}
  };
};

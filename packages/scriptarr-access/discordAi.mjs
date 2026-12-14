/** @file Shared, bounded Discord AI settings and role checks. */
const ids = value => [...new Set((Array.isArray(value) ? value : []).filter(v => typeof v === "string" && /^\d{5,25}$/.test(v)))].slice(0, 50);
const integer = (value, fallback, min, max) => Number.isFinite(Number(value)) ? Math.max(min, Math.min(max, Math.trunc(Number(value)))) : fallback;
/** Normalize additive conversation controls.
 * @param {object} source Saved settings.
 * @returns {object} Bounded conversation policy.
 */
export const discordConversationPolicy = (source = {}) => ({activeChannelIds: ids(source.activeChannelIds), readerRoleIds: ids(source.readerRoleIds)});
/** Normalize additive staff and moderation controls; fresh installs observe only.
 * @param {object} source Saved Appa settings.
 * @returns {object} Bounded moderation policy.
 */
export const discordModerationPolicy = (source = {}) => ({adminRoleIds: ids(source.adminRoleIds), moderation: {
  enabled: source.moderation?.enabled === true,
  mode: source.moderation?.mode === "enforce" ? "enforce" : "observe",
  approvalPolicy: source.moderation?.approvalPolicy === "limited-auto" ? "limited-auto" : "staff",
  staffRoleIds: ids(source.moderation?.staffRoleIds ?? source.adminRoleIds),
  channelIds: ids(source.moderation?.channelIds), reportChannelId: ids([source.moderation?.reportChannelId])[0] || "",
  strikesBeforeTimeout: integer(source.moderation?.strikesBeforeTimeout, 3, 2, 10),
  timeoutMinutes: integer(source.moderation?.timeoutMinutes, 10, 1, 60)
}});
/** Verify an authenticated Portal actor against saved staff role IDs.
 * @param {object} actor Actor from a fresh Discord member lookup.
 * @param {object} settings Guild settings.
 * @returns {boolean} Staff authorization.
 */
export const isDiscordAiStaff = (actor, settings) => Boolean(actor?.discordUserId && actor.guildId === settings.guildId
  && (actor.discordUserId === settings.superuserId || (settings.appa?.adminRoleIds || []).some(id => actor.roleIds?.includes(id))));

/** Authorize moderation staff without granting unrelated Appa administrator powers.
 * @param {object} actor Fresh Discord member identity.
 * @param {object} settings Guild policy.
 * @returns {boolean} Whether this member can review and approve moderation cases.
 */
export const isDiscordModerator = (actor, settings) => isDiscordAiStaff(actor, settings) || Boolean(actor?.discordUserId
  && actor.guildId === settings.guildId && (settings.appa?.moderation?.staffRoleIds || []).some(id => actor.roleIds?.includes(id)));

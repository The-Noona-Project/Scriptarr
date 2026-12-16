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

/** Authorize operational reads without granting administrator or mutation privileges.
 * @param {object} actor Freshly verified Discord identity.
 * @param {object} settings Saved guild settings.
 * @returns {boolean} Whether staff may read operational reports.
 */
export const canReadDiscordOperations = (actor, settings) => Boolean(settings?.guildId && isDiscordModerator(actor, settings));

/** Detect operational questions before invoking generative chat or action proposals.
 * @param {string} message Plain message without bot mentions.
 * @returns {boolean} Whether the message concerns private operations.
 */
export const isDiscordOperationalPrompt = message => /\b(download(?:ing|s|ed|all)?|convert(?:ing|s|ed|er|ers)?|conversion(?:s)?|workers?|webp|bulk|queues?|ingest(?:ing|ion)?|etas?|capacity|slots?|parity|paused?|resum(?:e|ing)|retry|fail(?:ed|ures?)?)\b|\b(?:system|server|stack|computer|localai|oracle|raven|warden|vault|sage)\b.*\b(?:status|health|doing|working|offline|online|ready|load|running)\b/i.test(String(message || ""));

/** Recognize bounded follow-ups only after an authorized operational exchange.
 * @param {string} message Plain message.
 * @returns {boolean} Whether the message is a short status follow-up.
 */
export const isDiscordOperationalFollowup = message => /^(?:(?:and |what about |how about )?(?:now|progress|an? update|status|them|those|that one)|how (?:are|is) (?:they|it) doing)[?!. ]*$/i.test(String(message || "").trim());

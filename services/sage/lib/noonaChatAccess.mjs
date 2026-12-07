/** @file Shared authorization for Noona conversation and private reader controls. */
import {hasPermission} from "./auth.mjs";
import {NOONA_CHAT_CAPABILITY} from "@scriptarr/access";
/** Apply one capability-or-verified-role policy for every Noona interaction.
 * @param {object|null} account Current Vault account.
 * @param {object} settings Saved guild policy.
 * @param {object} payload Fresh Portal actor and guild.
 * @returns {boolean} Whether Noona access is allowed.
 */
export const isNoonaChatAllowed = (account, settings, payload) => hasPermission(account, NOONA_CHAT_CAPABILITY)
  || Boolean(settings && settings.guildId === payload.guildId && [...(settings.noonaChat?.readerRoleIds || []), ...(settings.appa?.adminRoleIds || [])].some(id => payload.user?.roleIds?.includes(id)));

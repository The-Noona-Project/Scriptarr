/** @file Public Discord destinations and personalized Reader access guidance. */
const paxGuild = "1042600881905999893";

/** Allow only canonical HTTPS invites, without redirects, tracking or credentials. */
export function inviteUrl(raw, guild) {
  const url = typeof raw === "string" ? raw.trim() : "";
  if (!url) return guild === paxGuild ? "https://discord.gg/HMYHT8KD5v" : "";
  return /^https:\/\/(?:discord\.gg\/|discord\.com\/invite\/)[A-Za-z0-9_-]{2,100}$/.test(url) ? url : "";
}

/** Preserve a saved invite on partial edits to the same guild. */
export function invitePatch(patch, previous) {
  if (patch.inviteUrl === undefined) {
    return patch.guildId === undefined || patch.guildId === previous.guildId ? previous.inviteUrl : "";
  }
  if (typeof patch.inviteUrl !== "string" || (patch.inviteUrl.trim() && !inviteUrl(patch.inviteUrl))) return null;
  return patch.inviteUrl.trim();
}

/** Publish only the three onboarding destinations for the active guild. */
export function publicHelp(state, settings) {
  if (!state?.enabled) return {enabled:false};
  const {guild, channels} = state.policy;
  const valid = value => typeof value === "string" && /^\d{16,20}$/.test(value);
  const channel = id => valid(guild) && valid(id) ? "https://discord.com/channels/"+guild+"/"+id : "";
  return {enabled:true, inviteUrl:settings.guildId === guild ? inviteUrl(settings.inviteUrl,guild) : "",
    rulesUrl:channel(channels?.rules), rolesUrl:channel(channels?.roles)};
}

/** Explain the current restriction without exposing membership, roles or other users. */
export function readerDecision(state,id,now=Date.now()) {
  if (!state.enabled) return {access:"allowed"};
  if (state.bans[id]?.active) return {access:"banned"};
  const member=state.members[id], policy=state.policy;
  if (id===policy.owner || member?.staff) return {access:"allowed"};
  if (!Number.isFinite(state.syncedAt) || now-state.syncedAt>900000) return {access:"reader",reason:"sync"};
  if (!member) return {access:"reader",reason:"join"};
  const accepted=state.accepted[id]?.version===policy.rules;
  if (member.reader && accepted) return {access:"allowed"};
  if (member.reader && policy.existing.includes(id) && now<policy.deadline) {
    return {access:"allowed", graceUntil:policy.deadline, rolesUrl:publicHelp(state,{}).rolesUrl};
  }
  return {access:"reader",reason:accepted?"role":"rules"};
}

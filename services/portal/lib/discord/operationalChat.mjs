/** @file Private operational mention/DM delivery, independent of the model queue. */
import {canReadDiscordOperations, isDiscordOperationalPrompt, isDiscordOperationalFollowup} from "@scriptarr/access";
import {sendPublicAiReply} from "./aiChatMessages.mjs";

const rolesOf = member => [...(member?.roles?.cache?.keys?.() || member?._roles || [])];
const actorOf = (message, member, guildId) => ({discordUserId: message.author.id, guildId, roleIds: rolesOf(member), username: message.author.username});
const VIEW = 1024n;

/** Verify effective channel visibility rather than trusting a channel name or allowlist alone.
 * @param {object} channel Fresh Discord channel or thread.
 * @param {object} guild Discord guild.
 * @param {object} settings Saved settings.
 * @returns {Promise<boolean>} Whether every human viewer is staff.
 */
export const isVerifiedStaffChannel = async (channel, guild, settings) => {
  try {
    const parent = channel.isThread?.() ? await guild.channels.fetch(channel.parentId, {force: true}) : channel;
    if (!(settings.appa?.adminMentionChannelIds || []).includes(parent.id)) return false;
    const roles = await guild.roles.fetch();
    if (!roles?.values || !parent.permissionsFor) return false;
    const staffIds = new Set([...(settings.appa?.adminRoleIds || []), ...(settings.appa?.moderation?.staffRoleIds || [])]);
    for (const role of roles.values()) {
      if (staffIds.has(role.id) || role.tags?.botId) continue;
      if (parent.permissionsFor(role)?.has(VIEW) !== false) return false;
    }
    const overwrites = [...(parent.permissionOverwrites?.cache?.values?.() || [])].filter(o => o.type === 1 && o.allow?.has(VIEW));
    if (overwrites.length > 50) return false;
    for (const overwrite of overwrites) {
      const member = await guild.members.fetch({user: overwrite.id, force: true});
      if (!member.user?.bot && !canReadDiscordOperations({discordUserId: member.id, guildId: guild.id, roleIds: rolesOf(member)}, settings)) return false;
    }
    if (channel.type === 12) {
      const members = await channel.members.fetch();
      if (!members?.values || members.size >= 100) return false;
      for (const threadMember of members.values()) {
        const member = await guild.members.fetch({user: threadMember.id, force: true});
        if (!member.user?.bot && !canReadDiscordOperations({discordUserId: member.id, guildId: guild.id, roleIds: rolesOf(member)}, settings)) return false;
      }
    }
    return true;
  } catch {return false;}
};

/** Create read-only handling shared by guild mentions and DMs for one bot identity.
 * @param {object} dependencies Settings, Sage client, persona and optional clock.
 * @returns {Function} Handler returning true for operational questions.
 */
export const createOperationalChatHandler = ({getSettings, sage, persona = "Noona", clock = Date.now, directMessagesOnly = false}) => {
  const followups = new Map();
  return async (message, prompt = message?.content || "") => {
    if (message?.author?.bot || !message?.author?.id) return false;
    if (directMessagesOnly && (message.guildId || message.inGuild?.())) return false;
    if (/^\/?downloadall\b/i.test(prompt.trim())) return false;
    const settings = getSettings() || {}, dm = !message.guildId && !message.inGuild?.();
    const conversationKey = [settings.guildId, message.channelId || message.channel?.id, message.author.id].join(":");
    for (const [id, at] of followups) if (clock() - at > 300000) followups.delete(id);
    while (followups.size > 500) followups.delete(followups.keys().next().value);
    if (!isDiscordOperationalPrompt(prompt) && !(isDiscordOperationalFollowup(prompt) && followups.has(conversationKey))) return false;
    const send = reply => sendPublicAiReply(message, reply, {userId: message.author.id});
    try {
      const guild = dm ? await message.client.guilds.fetch(settings.guildId) : message.guild;
      if (!settings.guildId || guild?.id !== settings.guildId) throw new Error("Wrong guild");
      const verify = async () => {
        const current = getSettings() || {};
        const member = await guild.members.fetch({user: message.author.id, force: true});
        const actor = actorOf(message, member, guild.id);
        if (!canReadDiscordOperations(actor, current)) throw new Error("Staff access unavailable");
        const channel = dm ? null : await guild.channels.fetch(message.channelId, {force: true});
        const privateChannel = dm || await isVerifiedStaffChannel(channel, guild, current);
        return {actor, channel, privateChannel};
      };
      const verified = await verify();
      if (!verified.privateChannel) {
        followups.delete(conversationKey);
        await send(`Please ask in an approved staff channel or DM ${persona} for a private operational report.`);
        return true;
      }
      const method = persona === "Appa" ? sage.appaChat : sage.noonaChat;
      const response = await method.call(sage, {message: prompt, guildId: guild.id,
        channelId: message.channelId || message.channel?.id, parentChannelId: verified.channel?.isThread?.() ? verified.channel.parentId : "",
        messageId: message.id, user: verified.actor, operationalRequest: true,
        operationalAccess: {memberVerified: true, isDirectMessage: dm, staffChannelVerified: !dm}}, {timeoutMs: 12000});
      const latest = await verify();
      if (!latest.privateChannel) throw new Error("Channel privacy changed");
      if (response.ok && response.payload?.operational === true) followups.set(conversationKey, clock());
      const reply = response.payload?.operational === true ? response.payload.reply : "Live operational status is temporarily unavailable. Existing jobs have not been changed.";
      await send(reply);
    } catch {
      followups.delete(conversationKey);
      await send("I couldn’t verify staff access or retrieve a private operational report. Existing jobs have not been changed.");
    }
    return true;
  };
};

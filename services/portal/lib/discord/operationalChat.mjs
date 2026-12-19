/** @file Private operational mention/DM delivery, independent of the model queue. */
import {canReadDiscordOperations, isDiscordOperationalPrompt, isDiscordOperationalFollowup} from "@scriptarr/access";
import {operationsDashboard} from "./operationsDashboard.mjs";

const rolesOf = member => [...(member?.roles?.cache?.keys?.() || member?._roles || [])];
const actorOf = (user, member, guildId) => ({discordUserId: user.id, guildId, roleIds: rolesOf(member), username: user.username});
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

const unavailable = "Live operational status is temporarily unavailable. Existing jobs have not been changed.";
const denied = "I couldn’t verify staff access here. Use an approved staff channel or a verified DM.";
const noPing = {parse: [], repliedUser: false};
const isDm = event => !event.guildId && !event.inGuild?.();
const blockedDm = error => [50007, 50278].includes(error?.code);
const asksAboutFailures = prompt => /\b(?:fail(?:ed|ing|ures?)?|unresolved (?:tasks?|errors?)|task errors?|download errors?|conversion errors?)\b/i.test(prompt);
const asksForExplanation = prompt => /^(?:please )?(?:elaborate|explain(?: that| those| them)?|what went wrong|which ones|which ones failed|why|why is that happening|what can we do about it|tell me more)(?: please)?[?!. ]*$/i.test(prompt.trim());

// Match whole questions only. Ordinary conversation still belongs to the chat handlers.
function casualIntent(prompt) {
  const text = prompt.toLowerCase().replace(/’/g, "'").replace(/[?!.,]+/g, " ").trim()
    .replace(/\s+/g, " ").replace(/^(?:hey )?(?:noona(?: ai)?|appa) /, "").replace(/ (?:noona(?: ai)?|appa|please)$/, "");
  if (/^(?:how (?:are )?we doing|how(?:'s| is) (?:the )?[a-z] run(?: going)?|(?:is )?anything stuck)$/.test(text)) return "report";
  if (/^(?:give me an update|(?:can i get )?an update|any updates?|status|progress|how(?:'s| is) it going)$/.test(text)) return "offer";
  return "";
}

// The component clicker, never the original request author, must pass both checks.
async function collect({getSettings, sage, persona}, event, user, prompt, offer = false) {
  const dm = isDm(event), settings = getSettings() || {};
  const guild = dm ? await event.client.guilds.fetch(settings.guildId) : event.guild;
  if (!settings.guildId || guild?.id !== settings.guildId) throw new Error("Wrong guild");
  const verify = async () => {
    const current = getSettings() || {};
    const member = await guild.members.fetch({user: user.id, force: true});
    const actor = actorOf(user, member, guild.id);
    if (!canReadDiscordOperations(actor, current)) throw new Error("Staff access unavailable");
    const channel = dm ? null : await guild.channels.fetch(event.channelId, {force: true});
    return {actor, channel, privateChannel: dm || await isVerifiedStaffChannel(channel, guild, current)};
  };
  const verified = await verify();
  if (!verified.privateChannel) return {status: "restricted", text: "Please ask in an approved staff channel or DM " + persona + " for a private operational report."};
  if (offer) return {status: "offer"};
  const method = persona === "Appa" ? sage.appaChat : sage.noonaChat;
  let response;
  try {
    response = await method.call(sage, {message: prompt, guildId: guild.id,
      channelId: event.channelId || event.channel?.id, parentChannelId: verified.channel?.isThread?.() ? verified.channel.parentId : "",
      messageId: event.id, user: verified.actor, operationalRequest: true,
      operationalAccess: {memberVerified: true, isDirectMessage: dm, staffChannelVerified: !dm}}, {timeoutMs: 12000});
  } catch {return {status: "source-unavailable", text: unavailable};}
  const latest = await verify();
  if (!latest.privateChannel || latest.channel?.parentId !== verified.channel?.parentId) throw new Error("Channel privacy changed");
  if (!response?.ok || response.payload?.operational !== true) {
    return response?.status === 403 ? {status: "restricted", text: denied} : {status: "source-unavailable", text: unavailable};
  }
  return {status: "verified", report: response.payload.operationalReport, text: response.payload.reply,
    plain: !dm && !!event.client?.user && latest.channel?.permissionsFor?.(event.client.user)?.has?.(16384n) === false};
}

async function deliver(send, result, options = {}) {
  if (result.status === "offer") {
    await send({content: "Looking for download and conversion progress?", allowedMentions: noPing,
      components: [{type: 1, components: [{type: 2, style: 1, label: "Open dashboard", custom_id: "ops:overview:0"}]}]});
    return;
  }
  if (!result.report) {
    await send({content: (result.text || unavailable).slice(0, 1950), allowedMentions: noPing});
    return;
  }
  const render = plain => operationsDashboard(result.report, {...options, plain});
  try {await send(render(result.plain));}
  catch (error) {
    // Retry only a definitive payload/permission rejection. A timeout may have succeeded.
    if (result.plain || ![50013, 50035].includes(error?.code)) throw error;
    await send(render(true));
  }
}

/** Create the shared private operations handler for one bot identity. */
export const createOperationalChatHandler = ({getSettings, sage, persona = "Noona", clock = Date.now, directMessagesOnly = false, onRuntimeEvent}) => {
  const followups = new Map();
  return async (message, prompt = message?.content || "") => {
    if (message?.author?.bot || !message?.author?.id) return false;
    const dm = isDm(message);
    if (directMessagesOnly && !dm) return false;
    if (/^\/?downloadall\b/i.test(prompt.trim())) return false;
    const conversationKey = [getSettings()?.guildId, message.channelId || message.channel?.id, message.author.id].join(":");
    for (const [id, context] of followups) if (clock() - context.at > 300000) followups.delete(id);
    while (followups.size > 500) followups.delete(followups.keys().next().value);
    const previous = followups.get(conversationKey);
    const followup = previous && isDiscordOperationalFollowup(prompt);
    const explain = asksAboutFailures(prompt) || (previous?.issues && asksForExplanation(prompt)) ||
      (followup && previous.view === "failures");
    const direct = explain || isDiscordOperationalPrompt(prompt) || followup;
    const casual = direct ? "" : casualIntent(prompt);
    if (!direct && !casual) return false;
    const record = status => onRuntimeEvent?.({type: "operations-delivery", persona, dm, status});
    const result = await collect({getSettings, sage, persona}, message, message.author, prompt, casual === "offer")
      .catch(() => ({status: "restricted", text: denied}));
    if (casual && result.status === "restricted") return false;
    followups.delete(conversationKey);
    try {
      const view = explain ? "failures" : "overview";
      await deliver(payload => message.reply(payload), result, {view});
      if (result.status === "verified") followups.set(conversationKey, {at: clock(), view,
        issues: explain || result.report?.counts?.unresolvedFailures > 0 ||
          result.report?.bulkRuns?.some(run => run.failed || run.missing || ["paused", "failed"].includes(run.status))});
      record(["verified", "offer"].includes(result.status) ? "delivered" : result.status);
    } catch (error) {
      record(dm && blockedDm(error) ? "discord-dm-rejected" : "delivery-unconfirmed");
    }
    return true;
  };
};

/** Handle only this bot's read-only dashboard buttons. Guild drill-downs are ephemeral. */
export async function handleOperationsButton(interaction, dependencies) {
  if (!interaction.customId?.startsWith("ops:")) return false;
  const match = /^ops:(overview|details|waiting|failures):(\d{1,3})$/.exec(interaction.customId);
  const original = interaction.message;
  const dm = isDm(interaction);
  const privateReply = text => ({content: text, allowedMentions: noPing, ...(dm ? {} : {flags: 64})});
  if (!match || !interaction.user?.id || interaction.user.bot || !interaction.client?.user?.id ||
      original?.author?.id !== interaction.client.user.id || original.channelId !== interaction.channelId ||
      !Number.isFinite(original.createdTimestamp) || (Date.now() - original.createdTimestamp > 900000 && !dependencies.companion?.isDashboard(original))) {
    await interaction.reply(privateReply("This dashboard expired. Ask for a new status report."));
    return true;
  }
  const [, view, page] = match;
  const separate = !dm && (dependencies.companion?.isDashboard(original) || ( !original.flags?.has?.(64) && (view !== "overview" || page !== "0")));
  try {
    if (separate) await interaction.deferReply({flags: 64});
    else await interaction.deferUpdate();
    const result = await collect(dependencies, interaction, interaction.user, "What is currently downloading and converting?")
      .catch(() => ({text: denied}));
    if (!result.report) {
      if (separate) await interaction.editReply({content: result.text || unavailable, allowedMentions: noPing});
      else await interaction.followUp(privateReply(result.text || unavailable));
      return true;
    }
    await deliver(payload => interaction.editReply(payload), result, {view, page: Number(page)});
  } catch {
    dependencies.onRuntimeEvent?.({type: "operations-delivery", persona: dependencies.persona, dm, status: "interaction-unconfirmed"});
  }
  return true;
}

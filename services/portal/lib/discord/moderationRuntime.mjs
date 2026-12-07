/** @file Appa moderation gateway. Sage owns policy, decisions and delivery receipts. */
import {createHash} from "node:crypto";
import {isDiscordAiStaff} from "@scriptarr/access";
const checked = r => {if (!r?.ok) throw new Error("Moderation broker unavailable."); return r.payload;};
const nonce = (id, action) => createHash("sha256").update(`${id}:${action}`).digest("hex").slice(0, 25);
const actorFor = async (user, guild) => {const member = await guild.members.fetch({user: user.id, force: true});
  return {discordUserId: user.id, guildId: guild.id, roleIds: [...member.roles.cache.keys()]};};

/** Read bounded Discord-hosted attachments only, without arbitrary URL fetching.
 * @param {object} message Discord message.
 * @returns {Promise<object>} Local classifier payload and unsupported-media indicator.
 */
export const moderationMedia = async message => {
  const images = []; let unsupportedMedia = false, bytes = 0;
  const media = [...(message.attachments?.values?.() || [])];
  for (const embed of message.embeds || []) if (embed.image || embed.thumbnail || embed.video) media.push({url: embed.image?.proxyURL || embed.thumbnail?.proxyURL || "", contentType: embed.video ? "video/*" : "image/*"});
  for (const item of media) {
    if (images.length >= 4 || bytes >= 4_000_000) {unsupportedMedia = true; continue;}
    try {
      const url = new URL(item.url);
      if (url.protocol !== "https:" || !["cdn.discordapp.com", "media.discordapp.net"].includes(url.hostname) || url.port && url.port !== "443"
        || (item.contentType && !item.contentType.startsWith("image/"))) throw new Error("Unsupported media");
      const r = await fetch(url, {redirect: "error", signal: AbortSignal.timeout(4000)});
      if (!r.ok || !/^image\/(?:png|jpeg|webp|gif)(?:;|$)/.test(r.headers.get("content-type") || "")) {await r.body?.cancel(); throw new Error("Unsupported image");}
      let size = 0; const chunks = [];
      for await (const c of r.body) {size += c.length; if (size > 1_000_000) throw new Error("Image too large"); chunks.push(c);}
      bytes += size; images.push({data: Buffer.concat(chunks).toString("base64")});
    } catch {unsupportedMedia = true;}
  }
  return {images, unsupportedMedia};
};

/** Connect one Appa delivery owner to the existing gateway clients.
 * @param {object} options Broker and live settings/gateway providers.
 * @returns {object} Message screening, case controls, reconciliation and lifecycle.
 */
export const createModerationRuntime = ({sage, getSettings, getDiscord, logger}) => {
  let timer = null, busy = false;
  const request = async (action, body) => checked(await sage.moderation(action, body));
  const deliver = async (job, action, work) => {
    const claim = await request("claim", {caseId: job.jobId, action});
    if (!claim.claimed) return;
    let result, accepted = false;
    const record = () => request("receipt", {caseId: job.jobId, action, phase: result?.skipped ? "skipped" : "accepted", messageId: result?.id || "", channelId: result?.channelId || "", timeoutUntil: result?.timeoutUntil});
    try {result = await work(); accepted = true; await record();}
    catch (error) {
      if (accepted) {try {await record();} catch {logger?.warn?.("Appa accepted-action receipt needs reconciliation.");}}
      else await request("receipt", {caseId: job.jobId, action, phase: [403, 404, 50007, 50013, 10008].includes(error.status || error.code) ? "failed" : "ambiguous", reason: "Discord action was not confirmed."});
    }
  };
  const process = async id => {
    const discord = getDiscord(); if (!discord?.client?.isReady?.()) return;
    const plan = await request("plan", {caseId: id}); if (!plan.job) return;
    const {job} = plan, settings = getSettings(), guild = await discord.client.guilds.fetch(settings.guildId);
    if (job.payload.guildId !== guild.id || !settings.appa.moderation.channelIds.includes(job.payload.channelId) && !job.payload.parentChannelId) return;
    const member = await guild.members.fetch({user: job.payload.discordUserId, force: true}).catch(() => null);
    for (const action of plan.actions) await deliver(job, action, async () => {
      const latest = getSettings(); if (latest.appa?.moderation?.mode !== "enforce") return {skipped: true};
      const channel = await guild.channels.fetch(job.payload.channelId);
      if (action === "remove") {const m = await channel.messages.fetch(job.payload.messageId).catch(e => e.code === 10008 ? null : Promise.reject(e)); if (m) await m.delete(); return {};}
      if (action === "warning-dm") return discord.sendDirectMessage(job.payload.discordUserId, {content: "Please keep the server SFW and treat others respectfully. A message was removed. Contact a Pax-Kun moderator if you think this was a mistake.", nonce: nonce(id, action), enforceNonce: true, allowedMentions: {parse: []}, embeds: [{footer: {text: `Appa notice ${nonce(id, action)}`}}]});
      if (action === "warning-public") return discord.sendChannelMessage(job.payload.channelId, {content: "A message was removed for breaking the server’s SFW or respectful-conduct rules. Moderators have been notified.", nonce: nonce(id, action), enforceNonce: true, allowedMentions: {parse: []}, embeds: [{footer: {text: `Appa notice ${nonce(id, action)}`}}]});
      if (!member?.moderatable || isDiscordAiStaff({discordUserId: member.id, guildId: guild.id, roleIds: [...member.roles.cache.keys()]}, settings)) return {skipped: true};
      if (action === "untimeout" && (!job.result.actions?.timeout?.timeoutUntil || Math.abs(member.communicationDisabledUntilTimestamp - job.result.actions.timeout.timeoutUntil) > 1000)) return {skipped: true};
      const updated = await member.timeout(action === "untimeout" ? null : plan.timeoutMinutes * 60000, "Appa: confirmed moderation case");
      return {timeoutUntil: updated.communicationDisabledUntilTimestamp};
    });
  };
  const report = async job => {
    const discord = getDiscord(), settings = getSettings(), channelId = settings.appa?.moderation?.reportChannelId;
    if (!channelId || !discord?.client?.isReady?.()) return;
    const channel = await discord.client.channels.fetch(channelId), guild = channel.guild;
    const everyone = guild.roles.everyone, readers = settings.noonaChat?.readerRoleIds || [];
    if (channel.permissionsFor(everyone)?.has("ViewChannel") || readers.some(id => channel.permissionsFor(id)?.has("ViewChannel"))) throw new Error("Moderation reports require a private staff channel.");
    const receipt = job.result.actions?.report;
    if (receipt && receipt.phase !== "accepted") {
      // An old unknown send is reconciled, never blindly resent.
      const found = [...(await channel.messages.fetch({limit: 100})).values()].find(m => m.author.id === discord.client.user.id && m.embeds?.some(e => e.footer?.text === job.jobId));
      if (found) await request("receipt", {caseId: job.jobId, action: "report", phase: "accepted", messageId: found.id, channelId});
      return;
    }
    if (receipt) return;
    await deliver(job, "report", () => discord.sendChannelMessage(channelId, {content: "", allowedMentions: {parse: []}, nonce: nonce(job.jobId, "report"), enforceNonce: true,
      embeds: [{title: `Appa: ${job.result.decision.verdict === "block" ? "violation detected" : "review needed"}`, color: 0xc88932,
        description: `[Open message](https://discord.com/channels/${job.payload.guildId}/${job.payload.channelId}/${job.payload.messageId})\n${job.result.decision.reason || "Review the original context."}`,
        fields: [{name: "Mode", value: job.result.mode}, {name: "Category", value: job.result.decision.category || "review"}], footer: {text: job.jobId}}],
      components: [{type: 1, components: ["confirm", "dismiss", "undo-strike", "timeout", "untimeout"].map((a, i) => ({type: 2, style: i === 0 ? 4 : 2, label: ["Confirm violation", "Dismiss", "Undo strike", "Timeout", "Remove timeout"][i], custom_id: `appa:${a}:${job.jobId}`}))}]}));
  };
  const reconcileUnknown = async job => {
    const discord = getDiscord();
    for (const action of ["warning-dm", "warning-public"]) {
      if (!["sending", "ambiguous"].includes(job.result.actions?.[action]?.phase)) continue;
      try {
        const channel = action === "warning-public" ? await discord.client.channels.fetch(job.payload.channelId)
          : await (await discord.client.users.fetch(job.payload.discordUserId)).createDM();
        const found = [...(await channel.messages.fetch({limit: 100})).values()].find(m => m.author.id === discord.client.user.id && m.embeds?.some(e => e.footer?.text === `Appa notice ${nonce(job.jobId, action)}`));
        if (found) await request("receipt", {caseId: job.jobId, action, phase: "accepted", messageId: found.id, channelId: channel.id});
      } catch { /* Preserve evidence when an old delivery cannot be established. */ }
    }
  };
  const reconcile = async () => {
    if (busy || !getSettings().appa?.moderation?.enabled || !getDiscord()?.client?.isReady?.()) return;
    busy = true;
    try {const result = await request("pending", {}); for (const job of result.cases || []) {await reconcileUnknown(job); await report(job); await process(job.jobId);}}
    catch {logger?.warn?.("Appa moderation reconciliation needs attention.");}
    finally {busy = false;}
  };
  return {
    async screen(message, output = null) {
      const settings = getSettings(), m = settings.appa?.moderation;
      if (!m?.enabled || message.guildId !== settings.guildId || !m.channelIds.includes(message.channel?.parentId) && !m.channelIds.includes(message.channelId) || message.author?.bot && output == null) return {allowed: true};
      const media = output == null ? await moderationMedia(message) : {};
      const result = await request("assess", {guildId: message.guildId, channelId: message.channelId,
        parentChannelId: m.channelIds.includes(message.channelId) ? "" : message.channel?.parentId,
        messageId: message.id, message: output ?? message.content, direction: output == null ? "input" : "output", user: {discordUserId: message.author.id}, ...media});
      if (result.caseId) {void reconcile();}
      return {allowed: result.decision?.verdict === "allow", verdict: result.decision?.verdict};
    },
    async component(interaction) {
      if (!interaction.customId?.startsWith("appa:")) return false;
      await interaction.deferReply({flags: 64});
      const settings = getSettings(), discord = getDiscord();
      if (interaction.guildId !== settings.guildId || interaction.channelId !== settings.appa?.moderation?.reportChannelId || interaction.message?.author?.id !== discord?.client?.user?.id || interaction.user.bot) throw new Error("Invalid staff control.");
      const actor = await actorFor(interaction.user, interaction.guild);
      if (!isDiscordAiStaff(actor, settings)) {await interaction.editReply({content: "Appa is restricted to Pax-Kun staff."}); return true;}
      const [, action, caseId] = interaction.customId.split(":");
      await request("decide", {caseId, action, actor}); await process(caseId);
      await interaction.editReply({content: "Case decision saved. Enforcement uses the current policy and Discord permissions."}); return true;
    },
    start() {if (!timer) {timer = setInterval(reconcile, 30000); timer.unref?.(); void reconcile();}},
    stop() {clearInterval(timer); timer = null;}, reconcile
  };
};

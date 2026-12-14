/** @file Appa moderation gateway. Sage owns policy, decisions and delivery receipts. */
import {moderationCard, moderationPreview, moderationActionOutcome} from "./moderationCards.mjs";
import {createHash} from "node:crypto";
import {isDiscordModerator} from "@scriptarr/access";
import {createModerationContext} from "./moderationContext.mjs";
const checked = r => {if (!r?.ok) throw Object.assign(new Error(r?.status < 500 ? r.payload?.error || "Case action unavailable." : "Moderation broker unavailable. No action was confirmed."), {status: r?.status}); return r.payload;};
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
  const contextFor = createModerationContext({getSettings});
  let timer = null, busy = false;
  const request = async (action, body) => checked(await sage.moderation(action, body));
  const deliver = async (job, action, work, target) => {
    const claim = await request("claim", {caseId: job.jobId, action, target});
    if (!claim.claimed) return;
    let result, accepted = false;
    const record = () => request("receipt", {caseId: job.jobId, action, phase: result?.skipped ? "skipped" : "accepted", messageId: result?.id || "", channelId: result?.channelId || "", timeoutUntil: result?.timeoutUntil, reason: result?.reason});
    try {result = await work(); accepted = true; await record();}
    catch (error) {
      if (accepted) {try {await record();} catch {logger?.warn?.("Appa accepted-action receipt needs reconciliation.");}}
      else await request("receipt", {caseId: job.jobId, action, phase: [403, 404, 50007, 50013, 10008].includes(error.status || error.code) ? "failed" : "ambiguous", reason: [403, 50013].includes(error.status || error.code) ? "Appa lacks the required Discord permission." : error.code === 50007 ? "Member DMs are closed." : "Discord action was not confirmed."});
    }
  };
  const process = async id => {
    const discord = getDiscord(); if (!discord?.client?.isReady?.()) return {note: "Appa is disconnected; no action was applied."};
    const snapshot = await request("snapshot", {caseId: id}), settings = getSettings(), guild = await discord.client.guilds.fetch(settings.guildId);
    const source = snapshot.job;
    if (source.payload.caseType === "health" || source.view?.health) return {};
    if (source.payload.guildId !== guild.id || !settings.appa.moderation.channelIds.includes(source.payload.channelId) && !settings.appa.moderation.channelIds.includes(source.payload.parentChannelId)) return {note: "The source channel is no longer moderated."};
    // Do not auto-confirm or warn from an assessment of an older message version.
    if (!source.result.dismissed && source.result.manualTimeout !== "untimeout" && !source.result.actions?.remove) {
      const channel = await guild.channels.fetch(source.payload.channelId);
      const original = await channel.messages.fetch(source.payload.messageId).catch(error => error.code === 10008 ? null : Promise.reject(error));
      if (original?.editedTimestamp && original.editedTimestamp > Date.parse(source.createdAt)) await request("changed", {caseId: id});
      if (!original || original.editedTimestamp && original.editedTimestamp > Date.parse(source.createdAt)) return {note: "The source message is missing or changed. Review its current version; no new penalties were applied."};
    }
    let member = await guild.members.fetch({user: source.payload.discordUserId, force: true}).catch(() => null);
    if (!member) return {note: "Current member roles are unavailable. No penalties were applied."};
    const target = {discordUserId: member.id, guildId: guild.id, roleIds: [...member.roles.cache.keys()]};
    const plan = await request("plan", {caseId: id, target}); if (!plan.job) return {};
    const {job} = plan;
    let sourceChanged = false;
    for (const action of plan.actions) {
      member = await guild.members.fetch({user: job.payload.discordUserId, force: true});
      const currentTarget = {discordUserId: member.id, guildId: guild.id, roleIds: [...member.roles.cache.keys()]};
      await deliver(job, action, async () => {
        const latest = getSettings(); if (latest.appa?.moderation?.mode !== "enforce") return {skipped: true, reason: "Report-only mode is active."};
        if (job.result.confirmationSource !== "staff" && ((latest.appa?.moderation?.approvalPolicy || "staff") !== "limited-auto" || !["remove", "warning-dm"].includes(action))) return {skipped: true, reason: "Staff approval is required."};
        if (action !== "untimeout" && isDiscordModerator(currentTarget, latest) && job.result.confirmationSource !== "staff") return {skipped: true, reason: "Staff messages require human approval."};
        const channel = await guild.channels.fetch(job.payload.channelId);
        if (action === "remove") {
          const message = await channel.messages.fetch(job.payload.messageId).catch(error => error.code === 10008 ? null : Promise.reject(error));
          if (!message) return {skipped: true, reason: "The message is already absent."};
          if (message.editedTimestamp && message.editedTimestamp > Date.parse(job.createdAt)) {sourceChanged = true; await request("changed", {caseId: id}); return {skipped: true, reason: "The message changed after assessment; review it again."};}
          await message.delete(); return {};
        }
        if (action === "warning-dm") return discord.sendDirectMessage(job.payload.discordUserId, {content: `${job.result.confirmationSource === "staff" ? "A staff member approved action on" : "Appa automatically flagged"} a message for the server’s SFW or respectful-conduct rules. Contact a server moderator if you think this was a mistake.`, nonce: nonce(id, action), enforceNonce: true, allowedMentions: {parse: []}, embeds: [{footer: {text: `Appa notice ${nonce(id, action)}`}}]});
        if (action === "warning-public") return discord.sendChannelMessage(job.payload.channelId, {content: "Moderators reviewed a message for the server’s SFW or respectful-conduct rules. Please keep the conversation considerate.", nonce: nonce(id, action), enforceNonce: true, allowedMentions: {parse: []}, embeds: [{footer: {text: `Appa notice ${nonce(id, action)}`}}]});
        if (!member.moderatable) return {skipped: true, reason: "Discord role hierarchy prevents this timeout action."};
        if (action === "untimeout" && (!job.result.actions?.timeout?.timeoutUntil || Math.abs(member.communicationDisabledUntilTimestamp - job.result.actions.timeout.timeoutUntil) > 1000)) return {skipped: true, reason: "The timeout changed or belongs to another moderator."};
        const updated = await member.timeout(action === "untimeout" ? null : plan.timeoutMinutes * 60000, "Appa: confirmed moderation case");
        return {timeoutUntil: updated.communicationDisabledUntilTimestamp};
      }, currentTarget);
      if (sourceChanged) return {note: "The source message changed. Remaining warnings and timeout were stopped."};
    }
    return {};
  };
  const report = async job => {
    const discord = getDiscord(), settings = getSettings(), channelId = settings.appa?.moderation?.reportChannelId;
    if (!channelId || !discord?.client?.isReady?.()) return;
    const channel = await discord.client.channels.fetch(channelId), guild = channel.guild;
    const everyone = guild.roles.everyone, readers = settings.noonaChat?.readerRoleIds || [];
    if (channel.permissionsFor(everyone)?.has("ViewChannel") || readers.some(id => channel.permissionsFor(id)?.has("ViewChannel"))) throw new Error("Moderation reports require a private staff channel.");
    const receipt = job.result.actions?.report;
    if (receipt?.phase === "skipped") {
      if (job.view?.revision) await request("rendered", {caseId: job.jobId, revision: job.view.revision});
      return;
    }
    if (receipt && receipt.phase !== "accepted") {
      const found = [...(await channel.messages.fetch({limit: 100})).values()].find(message => message.author.id === discord.client.user.id && message.embeds?.some(embed => embed.footer?.text === job.jobId));
      if (found) await request("receipt", {caseId: job.jobId, action: "report", phase: "accepted", messageId: found.id, channelId});
      return;
    }
    if (receipt) {
      if (!job.view?.revision || job.result.renderedRevision === job.view.revision) return;
      const original = await discord.fetchChannelMessage(receipt.channelId || channelId, receipt.messageId);
      if (original.author.id !== discord.client.user.id || original.channelId !== channelId) throw new Error("The saved report no longer belongs to this staff channel.");
      await original.edit(moderationCard(job, settings));
      await request("rendered", {caseId: job.jobId, revision: job.view.revision}); return;
    }
    await deliver(job, "report", () => discord.sendChannelMessage(channelId, {...moderationCard(job, settings), nonce: nonce(job.jobId, "report"), enforceNonce: true}));
    if (job.view?.revision) await request("rendered", {caseId: job.jobId, revision: job.view.revision});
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
      const media = output == null ? await moderationMedia(message) : {}, context = await contextFor(message);
      const roleIds = [...(message.member?.roles?.cache?.keys?.() || [])];
      let result;
      try {result = await request("assess", {guildId: message.guildId, channelId: message.channelId,
        parentChannelId: m.channelIds.includes(message.channelId) ? "" : message.channel?.parentId,
        messageId: message.id, message: output ?? message.content, direction: output == null ? "input" : "output", context, user: {discordUserId: message.author.id, roleIds}, ...media});}
      catch {logger?.warn?.("Appa checks unavailable; human input preserved and unverified generated replies withheld."); return {allowed: output == null, degraded: true};}
      if (result.caseId || result.healthCaseId) {void reconcile();}
      return {allowed: result.decision?.verdict === "allow" || output == null && (result.degraded === true || result.decision?.verdict === "review"), verdict: result.decision?.verdict};
    },
    async component(interaction) {
      if (!interaction.customId?.startsWith("appa:")) return false;
      await interaction.deferReply({flags: 64});
      try {
        const settings = getSettings(), discord = getDiscord();
        if (interaction.guildId !== settings.guildId || interaction.channelId !== settings.appa?.moderation?.reportChannelId || interaction.message?.author?.id !== discord?.client?.user?.id || interaction.user.bot) throw new Error("Invalid staff control.");
        const actor = await actorFor(interaction.user, interaction.guild);
        if (!isDiscordModerator(actor, settings)) throw new Error("Appa is restricted to configured moderation staff.");
        const [, action, caseId, version] = interaction.customId.split(":");
        if (action === "cancel-preview") {await interaction.editReply({content: "Preview cancelled. No actions applied.", components: []}); return true;}
        if (action === "health") {
          const result = await request("healthcheck", {actor}); await reconcile();
          await interaction.editReply({content: result.degraded ? "Checks are still unavailable. No member penalty was created." : "Local checks passed. The health alert has been updated."}); return true;
        }
        const current = (await request("snapshot", {caseId})).job;
        if (!version) {await report(current); await interaction.editReply({content: "This older card was refreshed. Review its current controls; no action was applied."}); return true;}
        if (action.startsWith("apply-")) {
          const decision = action.slice(6);
          const result = await request("decide", {caseId, actor, action: decision, previewId: version, expectedRevision: current.view.revision, requestId: interaction.id});
          const processed = await process(caseId), latest = (await request("snapshot", {caseId})).job;
          await report(latest); await interaction.editReply({content: `${result.replayed ? "Already handled.\n" : ""}${moderationActionOutcome(latest, decision)}${processed.note ? "\n" + processed.note : ""}`, components: []}); return true;
        }
        if (["confirm", "timeout"].includes(action)) {
          const result = await request("preview", {caseId, actor, action, expectedRevision: version, requestId: interaction.id});
          await interaction.editReply(moderationPreview(caseId, result.preview)); return true;
        }
        const result = await request("decide", {caseId, actor, action, expectedRevision: version, requestId: interaction.id});
        const processed = await process(caseId), latest = (await request("snapshot", {caseId})).job;
        await report(latest); await interaction.editReply({content: `${result.replayed ? "Already handled.\n" : ""}${moderationActionOutcome(latest, action)}${processed.note ? "\n" + processed.note : ""}`});
      } catch (error) {
        await interaction.editReply({content: `${error.message || "Could not confirm this action."} No additional action was confirmed.`, components: []});
      }
      return true;
    },
    start() {if (!timer) {timer = setInterval(reconcile, 30000); timer.unref?.(); void reconcile();}},
    stop() {clearInterval(timer); timer = null;}, reconcile
  };
};

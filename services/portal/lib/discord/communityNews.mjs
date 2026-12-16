import {canReadDiscordOperations} from "@scriptarr/access";
import {isVerifiedStaffChannel} from "./operationalChat.mjs";

const allowedMentions = {parse: [], repliedUser: false};
export function buildUpdateChannelPayload(notification = {}, publicBaseUrl = "", brandName = "Noona") {
  const name = brandName || "Noona";
  const description = notification.notes?.map(line => "• " + line).join("\n") || notification.summary || "";
  const components = [];
  if (/^https?:\/\//i.test(publicBaseUrl)) {
    const base = new URL(publicBaseUrl).origin;
    components.push({type: 1, components: [
      {type: 2, style: 5, label: ("Open " + name).slice(0, 80), url: base + "/"},
      {type: 2, style: 5, label: "Browse library", url: base + "/library"}
    ]});
  }
  return {content: "", allowedMentions, embeds: [{
    title: "What’s new on " + name, description: description.slice(0, 1600), color: 0x8b5cf6, fields: [],
    footer: {text: "Site news • Noona"}
  }], components};
}

function staffCard(item) {
  const resolved = item.status === "resolved";
  const actions = item.editable ? ["preview", "edit", "approve", "maintenance"] : ["preview", "retry"];
  const labels = {preview: "Preview", edit: "Edit", approve: "Approve for next window", maintenance: "Maintenance only", retry: "Retry"};
  return {allowedMentions, embeds: [{
    title: resolved ? "Site news • Resolved" : "Site news • Attention needed",
    color: resolved ? 0x35ae81 : 0xeab34d,
    description: [item.reason, ...item.notes.slice(0, 3).map(s => "• " + s)].join("\n"),
    footer: {text: "Announcement review • " + item.id}
  }], components: resolved ? [] : [{type: 1, components: actions.map(action => ({
    type: 2, style: action === "approve" ? 3 : 2, label: labels[action],
    custom_id: ["news", item.id, item.version, action].join(":")
  }))}]};
}

async function request(sage, action, input) {
  const result = await sage.announcementAction(action, input);
  if (!result.ok) throw new Error("Announcement action unavailable.");
  return result.payload;
}

async function verifyChannel(guild, channelId, settings) {
  if (!guild || guild.id !== settings.guildId || settings.notifications.announcementStaffChannelId !== channelId) return false;
  return isVerifiedStaffChannel(await guild.channels.fetch(channelId, {force: true}), guild, settings);
}

export async function deliverNews({sage, discord, getSettings, publicBaseUrl, getBrandName, canContinue, logger}) {
  const response = await sage.listAnnouncements();
  if (!response.ok) throw new Error("Announcements unavailable.");
  for (const row of response.payload.items) {
    if (!canContinue()) return;
    let receipt, sending = false, attempted = false;
    try {
      const claim = await request(sage, "claim", row);
      if (claim.blocked) continue;
      const item = {...row, ...claim};
      const {channelId, messageId, nonce, attemptedAt, phase} = item;
      receipt = {...row, firstAttempt: phase === "send", channelId, messageId, claim: item.claim};
      const staff = row.kind === "staff";
      if (phase !== "ack") {
        const settings = getSettings();
        const guild = await discord.client.guilds.fetch(item.guildId);
        if (staff ? !await verifyChannel(guild, channelId, settings) :
          guild.id !== settings.guildId || (phase === "send" && channelId !== settings.notifications.updateChannelId) ||
          !(await guild.channels.fetch(channelId, {force: true}))) throw new Error("Channel not verified.");
        const payload = staff ? staffCard(item) : buildUpdateChannelPayload(item, publicBaseUrl, getBrandName());
        if (!canContinue()) throw new Error("Connection changed.");
        let message;
        if (phase === "reconcile") {
          message = await discord.reconcileChannelMessage(channelId, {nonce, attemptedAt, payload,
            marker: staff ? payload.embeds[0].footer.text : undefined});
          receipt.reconciled = true;
        } else if (phase === "edit") {
          message = await (await discord.fetchChannelMessage(channelId, messageId)).edit(payload);
        } else {
          attempted = sending = true;
          message = await discord.sendChannelMessage(channelId, {...payload, nonce, enforceNonce: true});
          sending = false;
        }
        if (!message?.id) throw new Error("Missing confirmation.");
        receipt.messageId = message.id;
        await request(sage, "record", receipt);
      }
      if (!staff) await request(sage, "ack", receipt);
    } catch (error) {
      if (receipt) {
        const rejected = !attempted && !receipt.messageId && !receipt.reconciled && receipt.firstAttempt ||
          sending && [400, 401, 403, 404, 429].includes(error.status);
        await request(sage, "failed", {...receipt, rejected: Boolean(rejected),
          forbidden: [401, 403, 404].includes(error.status) || Boolean(rejected && !attempted),
          retryAfterMs: Number(error.rawError?.retry_after || 0) * 1000}).catch(() => {});
      }
      logger?.warn?.("Announcement delivery deferred. Check Community announcements.");
    }
  }
}

export async function handleNewsInteraction(interaction, {sage, getSettings}) {
  const [prefix, id, version, action] = (interaction.customId || "").split(":");
  if (prefix !== "news") return false;
  const modal = action === "edit" && interaction.isButton?.();
  if (!modal) await interaction.deferReply({flags: 64});
  const reply = content => interaction.deferred ? interaction.editReply({content, allowedMentions}) :
    interaction.reply({content, flags: 64, allowedMentions});
  try {
    const settings = getSettings(), guild = interaction.guild;
    if (!await verifyChannel(guild, interaction.channelId, settings)) throw new Error("Restricted.");
    const member = await guild.members.fetch({user: interaction.user.id, force: true});
    const actor = {discordUserId: member.id, guildId: guild.id, roleIds: [...member.roles.cache.keys()]};
    if (!canReadDiscordOperations(actor, settings)) throw new Error("Restricted.");
    const result = await request(sage, "review", {id, version: Number(version), actor, channelId: interaction.channelId,
      messageId: interaction.message?.id, action: modal ? "preview" : action,
      notes: !modal && action === "edit" ? interaction.fields.getTextInputValue("notes").split(/\r?\n/).filter(s => s.trim()) : undefined});
    if (modal) {
      await interaction.showModal({title: "Edit site news", custom_id: interaction.customId,
        components: [{type: 1, components: [{type: 4, custom_id: "notes", style: 2, label: "One to three highlights, one per line",
          max_length: 962, required: true, value: result.notes.slice(0, 3).join("\n")}]}]});
    } else if (action === "preview") await reply(result.notes.map(s => "• " + s).join("\n").slice(0, 1900) || result.reason);
    else await reply(({edit: "Draft saved. Review the refreshed card before approving.", approve: "Approved for the next announcement window.",
      maintenance: "Recorded as maintenance. No public post will be sent.", retry: "Retry requested. Existing receipts will be checked first."})[action]);
  } catch {
    await reply("Couldn’t save that action. Check your staff access, the latest review card and the wording of any edits.");
  }
  return true;
}

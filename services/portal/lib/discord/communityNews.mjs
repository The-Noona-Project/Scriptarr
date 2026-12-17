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
    footer: {text: "Site news • Noona" + (notification.parts ? " · Part " + notification.part + " of " + notification.parts : "")}
  }], components};
}

const bullets = notes => notes.map(note => "• " + note).join("\n");
const row = (...buttons) => ({type: 1, components: buttons});
const button = (item, action, label, style = 2) => ({
  type: 2, style, label, custom_id: ["news", item.id, item.version, action].join(":")
});

function staffCard(item) {
  const resolved = item.status === "resolved", count = item.notes.length;
  const parts = Math.ceil(count / 3), multi = parts > 1;
  const compact = multi && item.combined?.length;
  const description = [item.reason];
  const controls = [button(item, "preview", multi ? "Review highlights" : "Preview")];
  if (item.editable) {
    if (multi) {
      description.push("**" + count + " highlights** · " + (compact ? "One combined post or " : "") +
        parts + " separate posts, starting next window. One post per window. Review highlights to edit each group.");
    }
    if (!count) description.push("Add at least one highlight with Edit before approving.");
    controls.push(button(item, "edit", multi ? "Edit first 3" : "Edit"));
    if (count && (!multi || compact)) controls.push(button(item, "approve", multi ? "Approve 1 post" : "Approve for next window", 3));
    if (multi) controls.push(button(item, "split", "Approve " + parts + " posts", compact ? 1 : 3));
    controls.push(button(item, "maintenance", "Maintenance only"));
  } else controls.push(button(item, "retry", "Retry"));
  if (compact) description.push("**Combined preview**");
  const preview = bullets(compact ? item.combined : item.notes);
  if (preview.length <= 3600) description.push(preview);
  else description.push("First 3 of " + count + " · Open Review highlights for all pages.", bullets(item.notes.slice(0, 3)));
  return {allowedMentions, embeds: [{
    title: resolved ? "Site news • Resolved" : "Site news • Attention needed",
    color: resolved ? 0x35ae81 : 0xeab34d,
    description: description.join("\n\n"),
    footer: {text: "Announcement review • " + item.id}
  }], components: resolved ? [] : controls.length > 3 ? [row(...controls.slice(0, 2)), row(...controls.slice(2))] : [row(...controls)]};
}

function reviewPage(item, page, messageId) {
  const total = Math.max(1, Math.ceil(item.notes.length / 3));
  if (page >= total) throw new Error("This review has changed.");
  const notes = item.notes.slice(page * 3, page * 3 + 3);
  const controls = [];
  const add = (action, label, index) => controls.push(button(item, [action, index, messageId].join(":"), label));
  if (page) add("preview", "Previous", page - 1);
  if (item.editable) add("edit", "Edit this group", page);
  if (page + 1 < total) add("preview", "Next", page + 1);
  const heading = total > 1 ? "**Separate post " + (page + 1) + " of " + total + "** · " + item.notes.length + " highlights in total\n" : "";
  return {content: heading + (bullets(notes) || item.reason), components: controls.length ? [row(...controls)] : []};
}

const errors = new Map([
  ["Staff access required.", "This action requires staff access in the configured private review channel."],
  ["This review has changed.", "This draft changed. Open the latest review card and try again."],
  ["No editable draft.", "This draft is no longer open for edits or approval."],
  ["Add highlights before approving.", "Choose Edit to add a highlight before approving."],
  ["Use one to three highlights.", "Enter one to three highlights in this group, one per line."],
  ["Each highlight needs 10 to 320 characters.", "Each highlight must be 10–320 characters long."],
  ["Use plain, reader-facing wording without technical details, links or mentions.", "Use plain wording without technical details, links or mentions."],
  ["Try again later.", "Delivery is already in progress or waiting for a rate limit. Try again later."],
  ["Review the draft first.", "Review the draft before retrying delivery."],
  ["Announcement changed. Refresh and try again.", "The review changed while saving. Check the latest card."]
]);

async function request(sage, action, input) {
  const result = await sage.announcementAction(action, input);
  if (!result.ok) throw new Error(result.payload?.error || "Announcement action unavailable.");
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
  const [prefix, id, version, action, index = "0", source] = (interaction.customId || "").split(":");
  if (prefix !== "news") return false;
  const modal = action === "edit" && interaction.isButton?.();
  const paging = action === "preview" && !!source;
  if (paging) await interaction.deferUpdate();
  else if (!modal) await interaction.deferReply({flags: 64});
  const reply = body => interaction.deferred ? interaction.editReply({...body, allowedMentions}) :
    interaction.reply({...body, flags: 64, allowedMentions});
  try {
    const settings = getSettings(), guild = interaction.guild;
    if (!await verifyChannel(guild, interaction.channelId, settings)) throw new Error("Staff access required.");
    const member = await guild.members.fetch({user: interaction.user.id, force: true});
    const actor = {discordUserId: member.id, guildId: guild.id, roleIds: [...member.roles.cache.keys()]};
    if (!canReadDiscordOperations(actor, settings)) throw new Error("Staff access required.");
    const page = Number(index);
    if (!Number.isSafeInteger(page) || page < 0 || (source && !["preview", "edit"].includes(action))) throw new Error("This review has changed.");
    const messageId = source || interaction.message?.id;
    const result = await request(sage, "review", {id, version: Number(version), actor, channelId: interaction.channelId,
      messageId, page, action: modal ? "preview" : action,
      notes: !modal && action === "edit" ? interaction.fields.getTextInputValue("notes").split(/\r?\n/).filter(s => s.trim()) : undefined});
    if (modal) {
      const value = result.notes.slice(page * 3, page * 3 + 3).join("\n");
      await interaction.showModal({title: "Edit site news · Group " + (page + 1), custom_id: interaction.customId,
        components: [{type: 1, components: [{type: 4, custom_id: "notes", style: 2, label: "One to three highlights, one per line",
          max_length: 962, required: true, value}]}]});
    } else if (action === "preview") await reply(reviewPage({...result, id, version}, page, messageId));
    else {
      const approved = result.postCount > 1 ? "Approved " + result.postCount + " posts, one per scheduled window." :
        "Approved for the next announcement window.";
      await reply({content: ({edit: "Group saved. Review the refreshed card before approving.", approve: approved, split: approved,
        maintenance: "Recorded as maintenance. No public post will be sent.", retry: "Retry requested. Existing receipts will be checked first."})[action]});
    }
  } catch (error) {
    await reply({content: errors.get(error.message) || "Couldn’t confirm that action. Check the latest review card before trying again.", components: []});
  }
  return true;
}

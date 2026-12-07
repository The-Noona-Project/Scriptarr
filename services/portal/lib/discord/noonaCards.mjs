/** @file Safe recommendation cards and actor-bound private follow-up controls. */
import {randomUUID} from "node:crypto";
const rows = new Map();
const text = v => typeof v === "string" ? v.trim() : "";
const markdown = v => text(v).replace(/([\\*_`~|<>])/g, "\\$1").replace(/@/g, "＠");
/** Clear ephemeral personal-note controls when a user forgets saved facts.
 * @param {string} id Discord actor ID.
 * @returns {void} Personal note controls are removed.
 */
export const clearNoonaCardNotes = id => {for (const [key, row] of rows) if (row.owner === id && row.privateNotes) rows.delete(key);};
/** Render catalog-backed recommendations, with no private reasoning in public payloads.
 * @param {object} options Current message, broker result, site and Sage client.
 * @returns {Promise<void>} Cards sent.
 */
export const sendNoonaCards = async ({message, recommendations, privateNotes, publicBaseUrl, sage}) => {
  for (const [id, row] of rows) if (Date.now() - row.at > 30 * 60000) rows.delete(id);
  while (rows.size > 300) rows.delete(rows.keys().next().value);
  if (Array.isArray(privateNotes)) {
    const key = randomUUID().slice(0, 18);
    rows.set(key, {at: Date.now(), owner: message.author.id, guildId: message.guildId, privateNotes: true});
    await message.channel.send({content: "Only you can use these note controls.", allowedMentions: {parse: []}, components: [{type: 1, components: [
      {type: 2, style: 2, label: "View my notes (private)", custom_id: `noona:notes:${key}`},
      {type: 2, style: 2, label: "Forget my notes", custom_id: `noona:forget:${key}`}]}]});
    return;
  }
  if (!recommendations?.cards?.length || !/^https:\/\//.test(publicBaseUrl || "")) return;
  const owner = message.author.id, key = randomUUID().slice(0, 18);
  rows.set(key, {at: Date.now(), owner, guildId: message.guildId, recommendations});
  for (const card of recommendations.cards.slice(0, 3)) {
    const type = encodeURIComponent(card.type), id = encodeURIComponent(card.id), titleUrl = `${publicBaseUrl}/title/${type}/${id}`;
    const readerUrl = `${publicBaseUrl}/reader/${type}/${id}/${encodeURIComponent(card.readerTarget.chapterId)}`;
    let artwork = null; try {artwork = await sage.getNoonaArtwork?.(card.id);} catch { /* Cards remain usable without art. */ }
    if (artwork && sage.moderation) {
      try {const checked = await sage.moderation("assess", {guildId: message.guildId, channelId: message.channelId || message.channel?.id,
        parentChannelId: message.channel?.parentId || "", messageId: message.id, direction: "output", message: card.title + " " + card.summary,
        user: {discordUserId: owner}, images: [{data: artwork.buffer.toString("base64")}]});
        if (!checked.ok || checked.payload?.decision?.verdict !== "allow") artwork = null;
      } catch {artwork = null;}
    }
    const filename = `cover.${artwork?.contentType === "image/png" ? "png" : artwork?.contentType === "image/jpeg" ? "jpg" : "webp"}`;
    await message.channel.send({content: "", allowedMentions: {parse: []}, embeds: [{title: markdown(card.title).slice(0, 250), url: titleUrl,
      description: markdown(card.summary).slice(0, 280) || "Ready to read in the library.", color: 0x9365ef,
      fields: card.tags?.length ? [{name: "Tags", value: card.tags.map(markdown).join(" · ").slice(0, 800)}] : [],
      ...(artwork ? {thumbnail: {url: `attachment://${filename}`}} : {})}],
      ...(artwork ? {files: [{attachment: artwork.buffer, name: filename}]} : {}),
      components: [{type: 1, components: [{type: 2, style: 5, label: "Open title", url: titleUrl}, {type: 2, style: 5, label: card.readerTarget.kind === "continue" || card.readerTarget.kind === "next-unread" ? "Continue reading" : "Start reading", url: readerUrl}]}]});
  }
  await message.channel.send({content: "Want another set, or the private reasons behind these picks?", allowedMentions: {parse: []},
    components: [{type: 1, components: [{type: 2, style: 1, label: "More suggestions", custom_id: `noona:more:${key}`},
      {type: 2, style: 2, label: "Why these? (private)", custom_id: `noona:why:${key}`}]}]});
};
/** Handle recommendation buttons, revalidating membership and actor binding.
 * @param {object} options Fresh interaction, gateway, settings and broker.
 * @returns {Promise<boolean>} Whether the control belongs to Noona.
 */
export const handleNoonaCard = async ({interaction, discord, settings, sage, publicBaseUrl}) => {
  if (!interaction.customId?.startsWith("noona:")) return false;
  await interaction.deferReply({flags: 64});
  const [, action, key] = interaction.customId.split(":"), row = rows.get(key), user = interaction.user;
  if (!row || Date.now() - row.at > 30 * 60000 || user.bot || row.owner !== user.id || interaction.guildId !== row.guildId
    || interaction.message?.author?.id !== discord?.client?.user?.id) {await interaction.editReply({content: "These controls expired or belong to another reader."}); return true;}
  const member = await interaction.guild.members.fetch({user: user.id, force: true});
  const roleIds = [...member.roles.cache.keys()];
  const access = await sage.noonaAccess({guildId: interaction.guildId, user: {discordUserId: user.id, roleIds}});
  if (!access.ok || access.payload?.allowed !== true) {await interaction.editReply({content: "Reader access is required."}); return true;}
  if (action === "notes") {
    const result = await sage.noonaChat({message: "what do you remember about me?", guildId: interaction.guildId, channelId: interaction.channelId, user: {discordUserId: user.id, username: user.username, roleIds}});
    const notes = result.payload?.privateNotes || [];
    await interaction.editReply({content: result.ok ? notes.length ? notes.map(markdown).join("\n") : "No personal notes saved." : "Notes are unavailable right now.", allowedMentions: {parse: []}}); return true;
  }
  if (action === "forget") {
    const result = await sage.noonaChat({message: "forget me", guildId: interaction.guildId, channelId: interaction.channelId, messageId: interaction.id, user: {discordUserId: user.id, username: user.username, roleIds}});
    if (result.ok) clearNoonaCardNotes(user.id);
    await interaction.editReply({content: result.payload?.reply || "Could not clear notes right now."}); return true;
  }
  if (action === "why") {await interaction.editReply({content: row.recommendations.privateReasons.map(r => `${markdown(r.title)}: ${r.reason}`).join("\n"), allowedMentions: {parse: []}}); return true;}
  if (action !== "more") {await interaction.editReply({content: "Unknown control."}); return true;}
  const result = await sage.noonaChat({message: "more suggestions", guildId: interaction.guildId, channelId: interaction.channelId,
    messageId: interaction.id, excludeIds: row.recommendations.excludedIds || row.recommendations.cards.map(c => c.id), user: {discordUserId: user.id, username: user.username, roleIds}});
  await interaction.editReply({content: result.payload?.reply || "Recommendations are unavailable."});
  if (result.ok) await sendNoonaCards({message: {id: interaction.id, author: user, guildId: interaction.guildId, channelId: interaction.channelId, channel: interaction.channel}, recommendations: result.payload.recommendations, publicBaseUrl, sage});
  return true;
};

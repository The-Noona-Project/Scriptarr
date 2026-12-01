/** @file In-place removal of source fields from recorded, bot-owned release cards. */

/** Rebind retained cover files so editing resolved CDN URLs does not duplicate visible art.
 * @param {object} message Discord API message and retained attachment metadata.
 * @param {object[]} [embeds] Embeds to preserve or edit.
 * @returns {object | null} Existing-file PATCH body; no upload or file replacement.
 */
export const releaseArtworkBinding = (message, embeds = message.embeds || []) => {
  let changed = false;
  const bound = embeds.map(embed => {
    if (!embed.image?.url) return embed;
    const file = (message.attachments || []).find(a => a.url && a.url.split("?")[0] === embed.image.url.split("?")[0]);
    if (!file) return embed;
    changed = true;
    return {...embed, image: {url: `attachment://${file.filename}`}};
  });
  return changed ? {embeds: bound, attachments: message.attachments.map(a => ({id: a.id, filename: a.filename}))} : null;
};

/** Build a source-only edit, retaining all artwork, components and message content.
 * Callers must verify the recorded channel/message identity and bot author before applying it.
 * @param {object} message Discord API message.
 * @param {string} publicBaseUrl Trusted first-party website URL.
 * @returns {object | null} PATCH body, or null when already clean.
 */
export const releaseSourceRedaction = (message, publicBaseUrl) => {
  const origin = new URL(publicBaseUrl).origin;
  const external = value => {try {return new URL(value).origin !== origin;} catch {return true;}};
  const cleanText = value => typeof value === "string" ? value
    .replace(/\[([^\]]*)\]\((https?:\/\/[^)]+)\)/gi, (link, label, url) => external(url) ? label : link)
    .replace(/https?:\/\/[^\s<>"')]+/gi, url => external(url) ? "" : url) : value;
  let changed = false;
  const content = cleanText(message.content);
  if (content !== message.content) changed = true;
  const embeds = (message.embeds || []).map(embed => {
    const fields = embed.fields?.filter(field => {
      const source = /^(?:(?:download|metadata)\s+)?source(?:\s+(?:url|link))?$/i.test(String(field.name || "").trim());
      if (source) changed = true;
      return !source;
    });
    const description = cleanText(embed.description);
    if (description !== embed.description) changed = true;
    return {...embed, ...(fields ? {fields} : {}), ...(description !== undefined ? {description} : {})};
  });
  return changed ? {...(releaseArtworkBinding(message, embeds) || {embeds}), ...(content !== message.content ? {content} : {}), allowed_mentions: {parse: [], roles: [], users: [], replied_user: false}} : null;
};

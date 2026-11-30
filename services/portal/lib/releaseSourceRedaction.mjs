/** @file In-place removal of source fields from recorded, bot-owned release cards. */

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
  return changed ? {embeds, ...(content !== message.content ? {content} : {}), allowed_mentions: {parse: [], roles: [], users: [], replied_user: false}} : null;
};

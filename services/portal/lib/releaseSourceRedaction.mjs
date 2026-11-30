/** @file In-place removal of source fields from recorded, bot-owned release cards. */

/** Build a source-only edit, retaining all artwork, components and message content.
 * Callers must verify the recorded channel/message identity and bot author before applying it.
 * @param {object} message Discord API message.
 * @returns {object | null} PATCH body, or null when already clean.
 */
export const releaseSourceRedaction = message => {
  let changed = false;
  const embeds = (message.embeds || []).map(embed => {
    const fields = embed.fields?.filter(field => {
      const source = /^(?:(?:download|metadata)\s+)?source(?:\s+(?:url|link))?$/i.test(String(field.name || "").trim());
      if (source) changed = true;
      return !source;
    });
    return {...embed, ...(fields ? {fields} : {})};
  });
  return changed ? {embeds, allowed_mentions: {parse: [], roles: [], users: [], replied_user: false}} : null;
};

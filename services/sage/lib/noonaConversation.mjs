/** @file Short-lived, isolated conversation context. No transcripts are persisted. */
const text = value => typeof value === "string" ? value.trim() : "";

/** Create bounded conversation memory and per-user admission limits.
 * @param {Function} clock Millisecond clock.
 * @returns {object} Conversation operations.
 */
export const createNoonaConversation = (clock = Date.now) => {
  const sessions = new Map(), admissions = new Map();
  const key = p => [p.guildId, p.channelId, p.user?.discordUserId || p.user?.id].map(text).join(":");
  const prune = () => {
    for (const [id, row] of sessions) if (clock() - row.at > 30 * 60000) sessions.delete(id);
    while (sessions.size > 500) sessions.delete(sessions.keys().next().value);
    for (const [id, at] of admissions) if (clock() - at > 60000) admissions.delete(id);
  };
  return {
    admit(p, choice = false) {
      prune();
      const id = text(p.user?.discordUserId || p.user?.id), last = admissions.get(id);
      if (last != null && clock() - last < 5000 && !choice) return false;
      admissions.set(id, clock()); return true;
    },
    read(p) {prune(); const turns = [...(sessions.get(key(p))?.turns || [])]; while (JSON.stringify(turns).length > 4800) turns.shift(); return turns;},
    // A single short-lived choice is separate from model history. Only the
    // same reader in the same room can consume it, even during the cooldown.
    takeChoice(p) {
      const row = sessions.get(key(p));
      if (!row?.choice) return;
      const choice = row.choice;
      delete row.choice;
      if (clock() - row.at < 90000) return choice;
    },
    append(p, prompt, reply, choice) {
      prune(); const id = key(p), turns = sessions.get(id)?.turns || [];
      sessions.set(id, {at: clock(), choice, turns: [...turns, {role: "user", content: text(prompt).slice(0, 1200)},
        {role: "assistant", content: text(reply).slice(0, 1600)}].slice(-8)});
    },
    forget(p) {const suffix = ":" + text(p.user?.discordUserId || p.user?.id); for (const id of sessions.keys()) if (id.endsWith(suffix)) sessions.delete(id);}
  };
};

/** @file Uncapped score totals and Pacific leaderboard periods independent of recent history. */

/** Resolve Pacific calendar period keys without depending on the container timezone.
 * @param {Date|string} at Event timestamp.
 * @returns {object} Calendar period keys.
 */
export const triviaPeriods = (at = new Date()) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit"}).formatToParts(new Date(at)).map(p => [p.type, p.value]));
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  const week = new Date(`${day}T12:00:00Z`); week.setUTCDate(week.getUTCDate() - week.getUTCDay());
  return {all: "all", daily: day, weekly: week.toISOString().slice(0, 10), monthly: day.slice(0, 7)};
};

/** Fold one previously uncounted event into lifetime and current period totals.
 * @param {object} totals Existing aggregates.
 * @param {object} event Accepted score event.
 * @returns {object} Updated aggregates.
 */
export const addTriviaScore = (totals, event) => {
  const next = structuredClone(totals || {}), keys = triviaPeriods(event.createdAt);
  for (const [window, key] of Object.entries(keys)) {
    const current = next[window];
    if (current && current.key > key) continue;
    const bucket = current?.key === key ? current : {key, users: {}};
    const user = bucket.users[event.discordUserId] || {discordUserId: event.discordUserId, xp: 0, wins: 0, bestStreak: 0};
    bucket.users[event.discordUserId] = {...user, username: event.username, xp: user.xp + event.xp, wins: user.wins + 1, bestStreak: Math.max(user.bestStreak, event.streak), lastWinAt: event.createdAt};
    next[window] = bucket;
  }
  return next;
};

/** Migrate legacy score history once, preserving every available event.
 * @param {object} state Legacy or current state.
 * @returns {object} Score aggregates.
 */
export const triviaTotals = state => state.totals || (state.scoreEvents || []).reduce(addTriviaScore, {});

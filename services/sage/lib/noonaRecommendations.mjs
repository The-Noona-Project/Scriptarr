/** @file Private reading signals and deterministic, reader-ready recommendations. */
import {normalizeTagPreferenceStore} from "./moonUserState.mjs";
import {publicCard} from "./aiKnowledge.mjs";
const array = value => Array.isArray(value) ? value : [];
const text = value => typeof value === "string" ? value.trim() : "";
const tags = row => array(row.tags || row.genres).map(t => text(t?.name || t).toLowerCase()).filter(Boolean);
const titleId = row => text(row.titleId || row.mediaId || row.id);
const personalKey = id => `portal.noona.preferences.${id}`;

/** Identify reading recommendation requests, including contextual follow-ups.
 * @param {string} message Current prompt.
 * @returns {boolean} Whether to use the catalog recommendation path.
 */
export const isRecommendationPrompt = message => /\b(recommend|recommendation|suggest|what (?:should|can|could) i read|read next|more suggestions|different (?:mood|picks)|more like (?:this|that))\b/i.test(message);

/** Build trustworthy cards without exposing personal reading signals publicly.
 * @param {{vault: object, discordUserId: string, excludeIds?: string[], query?: string}} options Vault client, actor identity, and previous exclusions.
 * @returns {Promise<object>} Safe public cards and private reasoning.
 */
export const recommendNoonaTitles = async ({vault, discordUserId, excludeIds = [], query = "",hits=[]}) => {
  const load = async key => (await vault.getSetting(key))?.value;
  const optedOut = (await load(personalKey(discordUserId)))?.personalization === false;
  const [progress, state, follows, saves, preferences] = optedOut ? [[], {}, [], [], {}] : await Promise.all([
    vault.getProgress?.(discordUserId) || [], vault.getReadState?.(discordUserId) || {},
    load(`moon.following.${discordUserId}`), load(`moon.savedTitles.${discordUserId}`), load(`moon.tag-preferences.${discordUserId}`)
  ]);
  const pref = normalizeTagPreferenceStore(preferences), likes = new Set(pref.likedTags.map(t => t.toLowerCase())),
    dislikes = new Set(pref.dislikedTags.map(t => t.toLowerCase()));
  const completed = new Set(array(state?.titleStates).filter(r => r.state === "read" || r.status === "completed" || r.completed === true || Boolean(r.completedAt)).map(titleId));
  const interested = new Set([...array(progress), ...array(follows), ...array(saves)].map(titleId));
  const excluded = new Set([...completed, ...excludeIds]);
  const rows = [], cursors = new Set(); let cursor = "";
  // Bound discovery without ever hydrating full chapter arrays for the catalogue.
  const ranked = new Map(hits.filter(hit=>/^[\w.-]{1,128}$/.test(hit.id)).map((hit,i)=>[hit.id,Math.max(0,1-i/60)*10]));
  if (ranked.size) {
    const ids = [...new Set([...ranked.keys(),...interested])].slice(0,100);
    const [matches, exact] = await Promise.all([
      vault.listRavenTitleCards({view:"card",ids:ids.join(","),pageSize:100}),
      vault.listRavenTitleCards({view:"card",q:query.slice(0,80),pageSize:12}).catch(()=>null)
    ]);
    rows.push(...array(matches?.titles),...array(exact?.titles));
  }
  for (let page = 0; page < 20 && (!ranked.size || !rows.length); page++) {
    const batch = await vault.listRavenTitleCards({view: "card", pageSize: 100, ...(cursor ? {cursor} : {})});
    rows.push(...array(batch?.titles || batch?.items));
    const next = text(batch?.pageInfo?.nextCursor || batch?.nextCursor); if (!next || cursors.has(next)) break;
    cursors.add(next); cursor = next;
  }
  const affinity = new Map();
  for (const row of rows) if (interested.has(titleId(row))) for (const tag of tags(row)) affinity.set(tag, (affinity.get(tag) || 0) + 1);
  const types = new Set(query.toLowerCase().match(/\b(manga|manhwa|manhua|oel)\b/g) || []);
  const under = Number(query.match(/\b(?:under|less than|fewer than)\s+(\d+)\s+chapters/i)?.[1]);
  const candidates = [...new Map(rows.map(r => [titleId(r), r])).values()].filter(r => publicCard(r) && !excluded.has(titleId(r))
    && (!types.size || types.has((r.libraryTypeSlug || r.mediaType)?.toLowerCase()))
    && (!under || Number(r.chapterCount) < under)
    && (!/\b(?:completed|finished)\b/i.test(query) || /^(?:completed|finished)$/i.test(r.status))
    && r.nsfw !== true && r.isAdult !== true && !tags(r).some(t => dislikes.has(t) || /^(adult|hentai|18\+|mature|ecchi)$/.test(t)));
  const score = r => (ranked.get(titleId(r)) || 0) + tags(r).reduce((n, t) => n + (likes.has(t) ? 6 : 0) + Math.min(3, affinity.get(t) || 0)
    - (query.toLowerCase().includes("less " + t) ? 10 : 0), 0)
    + (/\b(comedy|romance|action|fantasy|drama|horror|adventure|sci-fi)\b/i.test(query) && tags(r).some(t => query.toLowerCase().includes(t)) ? 5 : 0);
  candidates.sort((a, b) => score(b) - score(a) || text(a.title).localeCompare(text(b.title)));
  const cards = [], privateReasons = [];
  // Reader targets are the authority for current chapter readiness and authorization.
  for (let i = 0; i < candidates.length && cards.length < 3; i += 25) {
    const group = candidates.slice(i, i + 25), result = await vault.listReaderTargets(discordUserId, group.map(titleId));
    const targets = result?.targets || result?.items || result || {};
    for (const row of group) {
      const target = Array.isArray(targets) ? targets.find(t => t.titleId === titleId(row))?.readerTarget : targets[titleId(row)]?.readerTarget || targets[titleId(row)];
      if (!target?.chapterId || cards.length === 3) continue;
      cards.push({id: titleId(row), title: text(row.title), type: text(row.libraryTypeSlug || row.mediaType || "manga"),
        summary: text(row.summary || row.description).slice(0, 280), tags: tags(row).slice(0, 6),
        coverUrl: text(row.coverUrl), readerTarget: target});
      const matched = tags(row).filter(tag => likes.has(tag) || affinity.has(tag)).slice(0,2);
      privateReasons.push({title: text(row.title), reason: matched.length ? "Matches your interest in " + matched.join(" and ") + "."
        : ranked.has(titleId(row)) ? "A readable match for your search." : "A fresh, readable choice from the library."});
    }
  }
  return {cards, privateReasons, excludedIds: [...excludeIds, ...cards.map(c => c.id)].slice(-100), personalized: !optedOut, incompleteCatalog: Boolean(cursor && rows.length >= 2000)};
};

/** Persist only the actor's personalization choice.
 * @param {object} vault Vault client.
 * @param {string} id Verified Discord actor.
 * @param {boolean} enabled Personalization preference.
 * @returns {Promise<unknown>} Saved setting.
 */
export const setNoonaPersonalization = (vault, id, enabled) => vault.setSetting(personalKey(id), {personalization: enabled});

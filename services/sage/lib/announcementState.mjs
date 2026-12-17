/** Shared, revision-fenced state for the scheduler, deployments and Discord receipts. */
import {createHash} from "node:crypto";
import {GITHUB_UPDATE_DIGEST_SETTING_KEY as KEY, validateGithubUpdateSummary} from "./githubUpdateDigest.mjs";

/** Reject an invalid or stale news operation. */
export const fail = (message, status = 409) => {throw Object.assign(new Error(message), {status});};
/** Derive a stable Discord-safe identifier. */
export const identity = key => createHash("sha256").update(key).digest("hex").slice(0, 24);
/** Respect both service backoff and upstream retry limits. */
export const retryTime = (now, attempts, minimum = 0) =>
  new Date(now + Math.max(minimum, [5, 10, 20, 30][Math.min(3, attempts - 1)] * 60000)).toISOString();
/** Read the latest processed commit, including silent maintenance. */
export const baseline = state => state.lastBaselineSha || state.lastPostedSha || state.lastSeenSha || "";

/** Validate highlights before saving or approving. */
export function checkedNotes(notes) {
  if (!Array.isArray(notes) || !notes.length || notes.length > 3) fail("Use one to three highlights.", 400);
  return notes.map(value => {
    const text = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
    if (text.length < 10 || text.length > 320) fail("Each highlight needs 10 to 320 characters.", 400);
    if (/[<>@\x60]|https?:|www\.|\[[^\]]*\]\(|\b(?:[0-9a-f]{7,40}|docker|github|scriptarr|moon|raven|sage|vault|portal|warden|oracle|localai|sha|commit|localhost|telemetry|firewall|webhook|token|api key)\b|\d+\.\d+\.\d+\.\d+/i.test(text)
      || !validateGithubUpdateSummary("**What changed**\n- " + text).ok) fail("Use plain, reader-facing wording without technical details, links or mentions.", 400);
    return text;
  });
}

/** Find three balanced bullets without rewriting, dropping or reordering any text.
 * @param {string[]} notes Validated individual highlights.
 * @returns {string[]|null} Exact combined preview or null when separate posts are required.
 */
export function combinedNotes(notes) {
  if (notes.length <= 3) return notes;
  if (notes.length > 87 || notes.join(" ").length > 962) return null;
  let best = null, limit = 321;
  for (let i = 1; i < notes.length - 1; i++) {
    for (let j = i + 1; j < notes.length; j++) {
      const groups = [notes.slice(0, i), notes.slice(i, j), notes.slice(j)].map(group => group.join(" "));
      const longest = Math.max(...groups.map(line => line.length));
      if (longest >= limit) continue;
      try {
        best = checkedNotes(groups);
        limit = longest;
      } catch (error) {
        if (error.status !== 400) throw error;
      }
    }
  }
  return best;
}

/** Load a detached copy of the shared state. */
export async function readNews(vault) {
  const state = structuredClone((await vault.getSetting(KEY))?.value || {});
  state.news ||= {releases: [], receipts: [], decisions: []};
  return state;
}

// Callbacks are synchronous and side-effect free. Never repeat an external action on a conflict.
/** Retry a pure transition after a concurrent write. */
export async function mutate(vault, change) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const state = await readNews(vault);
    const result = change(state.news, state);
    if (result === undefined) return;
    state.updatedAt = new Date().toISOString();
    try {
      const saved = await vault.commitPortalState(KEY, state.revision || 0, state);
      if (saved.committed) return result;
    } catch (error) {
      if (error.status !== 409 && error.statusCode !== 409) throw error;
    }
  }
  fail("Announcement changed. Refresh and try again.");
}

/** Open or revise the staff card for this incident. */
export function incident(news, reason, now) {
  const current = news.incident;
  if (!current || current.status === "resolved" && current.sentVersion === current.version) {
    news.incident = {id: identity(reason + ":" + now), version: 0, status: "open"};
  }
  const item = news.incident;
  if (item.reason === reason && item.status === "open") return;
  item.status = "open";
  item.reason = reason;
  item.version++;
}

/** Schedule a final edit removing review controls. */
export function resolveIncident(news) {
  if (news.incident?.status === "open") {
    news.incident.status = "resolved";
    news.incident.version++;
  }
}

/** Consume the verified prefix after delivery or a maintenance decision. */
export function complete(news, state, draft, now, skipped = false) {
  const at = new Date(now).toISOString();
  const receipt = {id: draft.id, baseFullSha: draft.base, latestFullSha: draft.sha, latestSha: draft.sha.slice(0, 12),
    channelId: draft.channelId, messageId: draft.messageId, commitCount: draft.count, updatedAt: at,
    status: skipped ? "maintenance" : "posted", compareUrl: draft.compareUrl};
  const series = draft.series;
  if (series) Object.assign(receipt, {part: series.part, parts: series.total, notes: draft.notes});
  if (skipped) state.latestSkipped = {...receipt, skippedAt: at};
  else {
    if (!draft.messageId) fail("A Discord receipt is required.");
    if (!series?.remaining.length) state.lastPostedSha = draft.sha;
    state.lastPostedAt = at;
    state.latestPosted = {...receipt, postedAt: at, summary: draft.notes.join("\n")};
  }
  news.receipts.push(receipt);
  if (series?.remaining.length) {
    const [notes, ...remaining] = series.remaining;
    const part = series.part + 1;
    // Start a new delivery with its own nonce and no inherited send or lease evidence.
    news.draft = {id: series.root + ":" + part, channelId: draft.channelId, sha: draft.sha, base: draft.base,
      count: draft.count, compareUrl: draft.compareUrl, createdAt: draft.createdAt, version: 1,
      phase: "approved", approvedAt: at, notes, series: {...series, part, remaining}};
    resolveIncident(news);
    return;
  }
  state.lastBaselineSha = draft.sha;
  const end = news.releases.findIndex(r => r.sha === draft.sha);
  if (end < 0) fail("Unknown deployment.");
  news.releases.splice(0, end + 1);
  news.draft = null;
  news.status = news.releases.length ? "verified" : state.lastSeenSha === draft.sha ? "current" : "awaiting-deployment";
  resolveIncident(news);
}

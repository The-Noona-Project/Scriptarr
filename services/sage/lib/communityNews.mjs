/** Verified production ranges are the only source of public news. */
import {randomUUID} from "node:crypto";
import {fetchGithubJson} from "./githubUpdateDigest.mjs";
import {sageFetch} from "./httpTransport.mjs";
import {readPortalDiscordSettings} from "./portalDiscordSettings.mjs";
import {baseline, checkedNotes, complete, fail, identity, incident, mutate, resolveIncident, retryTime} from "./announcementState.mjs";

const repo = "/repos/The-Noona-Project/Scriptarr";
const shaPattern = /^[a-f0-9]{40}$/;
const privateAudiences = ["maintenance", "staff"];
const iso = ms => new Date(ms).toISOString();

/** Record an operator-attested deployment, never a GitHub push or a successful image build alone. */
export async function recordDeployment(vault, input, actor, now = Date.now()) {
  const {base, sha, audience = "review", verified, features} = input;
  if (!shaPattern.test(base) || !shaPattern.test(sha) || base === sha || verified !== true ||
      !["reader", "community", "review", ...privateAudiences].includes(audience) ||
      !Array.isArray(features) || !features.length || features.length > 30 ||
      features.some(f => typeof f !== "string" || !f.trim() || f.length > 120)) fail("Invalid verified deployment range.", 400);
  const notes = !privateAudiences.includes(audience) && input.notes?.length ? checkedNotes(input.notes) : [];
  const fingerprint = identity(JSON.stringify({base, sha, audience, features, notes}));
  return mutate(vault, (news, state) => {
    const existing = news.releases.find(r => r.sha === sha) || news.decisions.find(d => d.sha === sha && d.action === "verified");
    if (existing) {
      if (existing.fingerprint !== fingerprint) fail("Deployment already recorded with different notes.");
      return {sha, duplicate: true};
    }
    if ((news.releases.at(-1)?.sha || baseline(state)) !== base) fail("Deployment must start at the last recorded SHA.");
    const row = {base, sha, features, audience, notes, fingerprint, actor, at: iso(now)};
    news.releases.push(row);
    news.decisions.push({...row, action: "verified"});
    return {sha, verified: true};
  });
}

async function compare(request, base, sha) {
  if (!shaPattern.test(base) || !shaPattern.test(sha)) fail("Invalid comparison range.");
  const commits = new Set();
  let count;
  for (let page = 1; ;page++) {
    const data = await request("/compare/" + base + "..." + sha + "?per_page=100&page=" + page);
    count ??= data.ahead_by;
    if (data.status !== "ahead" || !Number.isSafeInteger(count) || data.ahead_by !== count ||
        !data.commits?.length || data.commits.some(c => !shaPattern.test(c.sha) || commits.has(c.sha))) fail("Incomplete GitHub range.");
    for (const c of data.commits) {
      if (commits.has(c.sha)) fail("Repeated commit.");
      commits.add(c.sha);
    }
    if (commits.size >= count) break;
  }
  if (commits.size !== count || !commits.has(sha)) fail("GitHub comparison incomplete.");
  return count;
}

// Allow Oracle to order verified highlights. Never use generated facts or raw commit text.
async function arrange(notes, serviceJson, config) {
  if (notes.length < 2 || notes.length > 3) return notes;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await serviceJson(config.oracleBaseUrl, "/api/chat", {method: "POST", timeoutMs: 12000,
        body: {message: "Order these verified site improvements by usefulness to readers. Return only a JSON array of their zero-based indices. " + JSON.stringify(notes),
          context: {source: "community-highlight-order"}}});
      if (!result.ok || result.payload?.degraded) break;
      const order = JSON.parse(result.payload.reply);
      if (Array.isArray(order) && order.length === notes.length && new Set(order).size === notes.length &&
          order.every(i => Number.isInteger(i) && i >= 0 && i < notes.length)) return order.map(i => notes[i]);
    } catch { /* Keep the verified wording when the provider is offline or returns prose. */ }
  }
  return notes;
}

/** Build a deployment-aware, independent announcement job. */
export function createCommunityNews({vaultClient: vault, config, serviceJson, clock = Date.now, fetchImpl = sageFetch,
  token = process.env.SCRIPTARR_GITHUB_TOKEN || process.env.GITHUB_TOKEN || ""}) {
  const request = path => fetchGithubJson({fetchImpl, token, path: repo + path});
  const check = async ({scheduledAt, retryOnly = false} = {}) => {
    const now = clock(), key = randomUUID();
    const work = await mutate(vault, (news, state) => {
      if (Date.parse(news.lease?.until) > now || (scheduledAt && scheduledAt <= news.window && !retryOnly)) return;
      if (retryOnly && !state.pending && !(Date.parse(news.nextRetryAt || news.lease?.until) <= now)) return;
      if (Date.parse(news.rateLimitUntil) > now) return;
      if (scheduledAt) news.window = scheduledAt;
      if (news.draft && news.nextRetryAt) news.nextRetryAt = "";
      if (news.draft) {
        if (news.draft.phase === "approved" && scheduledAt && scheduledAt > news.draft.approvedAt) {
          news.draft.phase = "ready";
          resolveIncident(news);
        }
        return {status: news.draft.phase};
      }
      news.lease = {key, until: iso(now + 300000)};
      return {base: baseline(state), releases: news.releases.slice(), legacy: !!state.pending};
    });
    if (!work || work.status) return work || {status: "already-running"};
    try {
      const settings = await readPortalDiscordSettings(vault);
      const channelId = settings.notifications.updateChannelId;
      if (!channelId) fail("destination");
      const branch = (await request("")).default_branch;
      const head = (await request("/commits/" + encodeURIComponent(branch))).sha;
      if (!shaPattern.test(head)) fail("Invalid head.");
      const count = head === work.base || !work.base ? 0 : await compare(request, work.base, head);
      let draft, maintenance = false, review = false;
      if (work.releases.length) {
        const sha = work.releases.at(-1).sha;
        if (sha !== head) await compare(request, sha, head);
        let covered = 0;
        for (const release of work.releases) {
          covered += release.base === work.base && release.sha === head ? count : await compare(request, release.base, release.sha);
        }
        if (!covered || covered > count) fail("Unverified range.");
        const publicRows = work.releases.filter(r => !privateAudiences.includes(r.audience));
        maintenance = publicRows.length === 0;
        const notes = [...new Set(publicRows.flatMap(r => r.notes))];
        review = publicRows.some(r => !r.notes.length || r.audience === "review") || notes.length > 3;
        const id = "update:" + identity([work.base, sha, channelId].join(":"));
        draft = {id, sha, base: work.base, channelId, count: covered, version: 1, phase: review ? "review" : "ready",
          notes: review ? notes : await arrange(notes, serviceJson, config), createdAt: iso(now),
          compareUrl: "https://github.com/The-Noona-Project/Scriptarr/compare/" + work.base + "..." + sha};
      }
      return await mutate(vault, (news, state) => {
        if (news.lease?.key !== key) fail("Expired discovery lease.");
        Object.assign(news, {lease: null, attempts: 0, reason: "", nextRetryAt: "", discovered: count,
          status: count ? "awaiting-deployment" : "current"});
        state.lastCheckedAt = iso(clock());
        state.lastSeenSha = head;
        state.repository = {owner: "The-Noona-Project", repo: "Scriptarr", branch};
        if (!work.base) state.lastBaselineSha = head;
        else if (!state.lastBaselineSha) state.lastBaselineSha = work.base;
        if (draft || !count) news.waitingSince = "";
        if (draft) {
          if (work.legacy) {news.previousDraft = state.pending; state.pending = null;}
          news.draft = draft;
          if (maintenance) complete(news, state, draft, clock(), true);
          else if (review) incident(news, "Release notes need staff review", clock());
          else resolveIncident(news);
        } else if (work.legacy) incident(news, "Previous draft needs deployment verification", clock());
        else if (count && !news.releases.length) {
          news.waitingSince ||= iso(now);
          if (now - Date.parse(news.waitingSince) >= 86400000) incident(news, "Changes are awaiting deployment verification", clock());
        }
        else resolveIncident(news);
        return {status: news.draft?.phase || news.status, count, message: "Announcement check completed."};
      });
    } catch (error) {
      return mutate(vault, news => {
        if (news.lease?.key !== key) fail("Expired discovery lease.");
        news.lease = null;
        news.attempts = (news.attempts || 0) + 1;
        news.reason = error.message === "destination" ? "Announcement channel missing" : "GitHub discovery unavailable or incomplete";
        if (error.retryAfterMs) news.rateLimitUntil = iso(clock() + error.retryAfterMs);
        news.nextRetryAt = retryTime(clock(), news.attempts, error.retryAfterMs);
        if (news.attempts >= 3 || error.message === "destination") incident(news, news.reason, clock());
        return {status: "blocked", reason: news.reason, nextRetryAt: news.nextRetryAt};
      });
    }
  };
  return {checkForNewCommits: check, retryPendingSummary: () => check({retryOnly: true})};
}

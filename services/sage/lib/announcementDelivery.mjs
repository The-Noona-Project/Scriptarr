/** Private review and Discord delivery share the discovery record's revision fence. */
import {randomUUID} from "node:crypto";
import {canReadDiscordOperations} from "@scriptarr/access";
import {checkedNotes, combinedNotes, complete, fail, identity, incident, mutate, readNews, resolveIncident, retryTime} from "./announcementState.mjs";
import {readPortalDiscordSettings} from "./portalDiscordSettings.mjs";

function due(item, now) {
  return item && !(Date.parse(item.lease?.until) > now || Date.parse(item.nextRetryAt) > now);
}

/** List eligible delivery identifiers without claiming work. */
export async function listAnnouncements(vault, now = Date.now()) {
  const {news} = await readNews(vault);
  const items = [];
  for (const [kind, item] of [["post", news.draft], ["staff", news.incident]]) {
    if (!due(item, now)) continue;
    if (kind === "post" ? item.phase !== "ready" : item.sentVersion === item.version) continue;
    items.push({kind, id: item.id, version: item.version});
  }
  return {items};
}

function review(news, state, settings, input, now) {
  const alert = news.incident, draft = news.draft;
  const {actor, action} = input;
  if (!actor?.discordUserId || !canReadDiscordOperations(actor, settings) || actor.guildId !== settings.guildId ||
      !settings.appa?.adminMentionChannelIds?.includes(input.channelId) ||
      settings.notifications.announcementStaffChannelId !== input.channelId) fail("Staff access required.", 403);
  if (!alert || alert.status !== "open" || alert.id !== input.id || alert.version !== input.version ||
      alert.channelId !== input.channelId || !alert.messageId || alert.messageId !== input.messageId ||
      alert.sentVersion !== input.version) fail("This review has changed.");
  const notes = draft?.notes || [];
  if (action === "preview") return {notes, combined: combinedNotes(notes), reason: alert.reason, editable: draft?.phase === "review"};
  let posts;
  if (action === "retry") {
    if (draft && draft.phase !== "ready") fail("Review the draft first.");
    const target = draft || news;
    if (Date.parse(target.lease?.until) > now || Date.parse(target.rateLimitUntil) > now) fail("Try again later.");
    target.nextRetryAt = new Date(now).toISOString();
    alert.version++;
  } else {
    if (draft?.phase !== "review" || draft.attemptedAt || draft.messageId) fail("No editable draft.");
    if (action === "maintenance") complete(news, state, draft, now, true);
    else if (action === "edit") {
      const page = input.page ?? 0;
      if (!Number.isSafeInteger(page) || page < 0 || page >= Math.max(1, Math.ceil(notes.length / 3))) fail("This review has changed.");
      // A modal can only replace the three lines it actually displayed.
      draft.notes.splice(page * 3, 3, ...checkedNotes(input.notes));
      draft.version++;
      alert.version++;
    } else if (action === "approve" || action === "split") {
      if (!notes.length) fail("Add highlights before approving.", 400);
      const parts = [];
      for (let i = 0; i < notes.length; i += 3) parts.push(checkedNotes(notes.slice(i, i + 3)));
      const combined = action === "approve" && combinedNotes(notes);
      posts = combined ? [checkedNotes(combined)] : parts;
      draft.notes = posts[0];
      if (posts.length > 1) draft.series = {root: draft.id, part: 1, total: posts.length, remaining: posts.slice(1)};
      draft.phase = "approved";
      draft.approvedAt = new Date(now).toISOString();
      resolveIncident(news);
    } else fail("Unknown action.", 400);
  }
  news.decisions.push({id: alert.id, version: input.version, actor: actor.discordUserId, action,
    at: new Date(now).toISOString(), sha: draft?.sha, notes, posts});
  return {saved: true, postCount: posts?.length};
}

/** Apply one versioned review or fenced delivery transition. */
export async function announcementAction(vault, action, input, now = Date.now()) {
  const settings = await readPortalDiscordSettings(vault);
  if (action === "review" && input.action === "preview") {
    const state = await readNews(vault);
    return review(state.news, state, settings, input, now);
  }
  return mutate(vault, (news, state) => {
    if (action === "review") return review(news, state, settings, input, now);
    const staff = input.kind === "staff";
    const item = staff ? news.incident : news.draft;
    if (action === "ack" && !staff && news.receipts.some(r => r.id === input.id &&
        r.messageId && r.messageId === input.messageId && r.channelId === input.channelId)) return {saved: true};
    if (!item || item.id !== input.id || (!staff && item.phase !== "ready")) fail("No pending delivery.");
    if (action === "claim") {
      if (item.version !== input.version || !due(item, now) || (staff && item.sentVersion === item.version)) fail("Delivery changed.");
      // A corrected destination is safe until the first possible send. Reconcile or acknowledge
      // any existing attempt in its original channel, even after a settings change.
      const configured = staff ? settings.notifications.announcementStaffChannelId : settings.notifications.updateChannelId;
      const channelId = item.attemptedAt || item.messageId ? item.channelId : configured;
      if (!channelId || (staff && (channelId !== configured || !settings.appa?.adminMentionChannelIds?.includes(channelId)))) {
        item.deliveryError = "Check the configured channel";
        item.nextRetryAt = retryTime(now, 1);
        if (!staff) incident(news, item.deliveryError, now);
        return {blocked: true};
      }
      const phase = item.messageId ? (staff ? "edit" : "ack") : item.attemptedAt ? "reconcile" : "send";
      item.channelId = channelId;
      item.lease = {key: randomUUID(), version: item.version, until: new Date(now + 180000).toISOString()};
      item.attemptedAt ||= new Date(now).toISOString();
      return {channelId, guildId: settings.guildId, messageId: item.messageId, claim: item.lease.key,
        phase, nonce: identity(item.id + ":" + channelId), attemptedAt: item.attemptedAt,
        status: item.status, reason: item.reason, editable: staff && news.draft?.phase === "review",
        combined: staff && news.draft?.phase === "review" ? combinedNotes(news.draft.notes) : undefined,
        part: item.series?.part, parts: item.series?.total,
        notes: (staff ? news.draft?.notes : item.notes) || []};
    }
    if (!item.lease || item.lease.key !== input.claim || item.lease.version !== input.version ||
        item.channelId !== input.channelId) fail("Stale delivery.");
    if (action === "failed") {
      item.lease = null;
      item.attempts = (item.attempts || 0) + 1;
      if (input.rejected && !item.messageId) item.attemptedAt = "";
      item.deliveryError = input.rejected ? "Discord channel or permissions unavailable" : "Checking Discord delivery receipt";
      const delay = Number(input.retryAfterMs);
      if (delay > 0 && Number.isFinite(delay)) item.rateLimitUntil = new Date(now + Math.min(delay, 86400000)).toISOString();
      item.nextRetryAt = retryTime(now, item.attempts, Math.max(0, Date.parse(item.rateLimitUntil) - now || 0));
      if (!staff && (input.forbidden || item.attempts >= 3)) incident(news, item.deliveryError, now);
      return {saved: true};
    }
    if (!/^\d{15,22}$/.test(input.messageId) || (item.messageId && input.messageId !== item.messageId)) fail("Invalid receipt.");
    if (action === "record") {
      item.messageId = input.messageId;
      if (staff) {
        Object.assign(item, {sentVersion: input.reconciled ? 0 : input.version, lease: null,
          deliveryError: "", attempts: 0, nextRetryAt: ""});
      }
      return {saved: true};
    }
    if (action !== "ack" || staff || !item.messageId) fail("Missing receipt.");
    complete(news, state, item, now);
    return {saved: true};
  });
}

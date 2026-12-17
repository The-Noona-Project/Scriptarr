import assert from "node:assert/strict";
import test from "node:test";
import {createCommunityNews, recordDeployment} from "../lib/communityNews.mjs";
import {announcementAction, listAnnouncements} from "../lib/announcementDelivery.mjs";
import {githubAnnouncementStatus} from "../lib/githubUpdateDigest.mjs";

const base = "a".repeat(40), sha = "b".repeat(40);
const release = {base, sha, verified: true, features: ["reader"], audience: "reader",
  notes: ["Opening a chapter takes fewer requests.", "Browsing is smoother during busy periods."]};
const settings = {guildId: "1042600881905999893", notifications: {updateChannelId: "1204304613247819786",
  announcementStaffChannelId: "1582844817099071488"}, appa: {adminMentionChannelIds: ["1582844817099071488"],
  adminRoleIds: ["1000000000000000001"]}};
const messageId = "1300000000000000001";
function setup() {
  let stored = {lastBaselineSha: base}, now = Date.now();
  const config = structuredClone(settings);
  const vault = {
    async getSetting(key) {return {value: structuredClone(key === "portal.discord" ? config : stored)};},
    async commitPortalState(key, rev, next) {
      if ((stored.revision || 0) !== rev) return {committed: false};
      stored = {...structuredClone(next), revision: rev + 1};
      return {committed: true};
    }
  };
  const fetchImpl = async url => Response.json(url.includes("/compare/") ? {status: "ahead", ahead_by: 101,
    commits: url.endsWith("page=1") ? Array.from({length: 100}, (_, i) => ({sha: String(i).padStart(40, "0")})) : [{sha}]} :
    url.includes("/commits/") ? {sha} : {default_branch: "master"});
  return {vault, config, state: () => stored, advance: ms => now += ms, clock: () => now,
    check: (options, overrides) => createCommunityNews({vaultClient: vault, config: {}, fetchImpl, clock: () => now,
      serviceJson: async () => {throw new Error("offline");}, ...overrides}).checkForNewCommits(options),
    list: async () => (await listAnnouncements(vault, now)).items,
    act: (action, payload) => announcementAction(vault, action, payload, now)};
}

test("full GitHub range is gated by deployment, AI outage retains only verified highlights", async () => {
  const t = setup();
  assert.equal((await t.check()).status, "awaiting-deployment");
  assert.deepEqual(await t.list(), []);
  await assert.rejects(recordDeployment(t.vault, {...release, notes: ["try @everyone now"]}, "owner"));
  await recordDeployment(t.vault, release, "owner");
  assert.equal((await recordDeployment(t.vault, release, "owner")).duplicate, true);
  await Promise.all([t.check(), t.check()]);
  assert.equal(t.state().news.draft.count, 101);
  assert.deepEqual(t.state().news.draft.notes, release.notes);
  const [post] = await t.list();
  const results = await Promise.allSettled([t.act("claim", post), t.act("claim", post)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.deepEqual(await t.list(), []);
  t.advance(181000);
  const found = {...post, ...await t.act("claim", post), messageId};
  assert.equal(found.phase, "reconcile");
  await t.act("record", found);
  assert.equal(t.state().lastBaselineSha, base);
  t.advance(181000);
  const receipt = {...post, ...await t.act("claim", post)};
  assert.equal(receipt.phase, "ack");
  await t.act("ack", receipt);
  await t.act("ack", receipt);
  assert.equal(t.state().lastBaselineSha, sha);
  assert.equal(t.state().news.receipts.length, 1);
});

test("moderators need a fresh card, valid wording and current access, approval waits for a later window", async () => {
  const t = setup();
  await recordDeployment(t.vault, {...release, audience: "review"}, "owner");
  await t.check();
  const review = async () => {
    const [staff] = await t.list();
    assert.equal(staff.kind, "staff");
    const card = {...staff, ...await t.act("claim", staff), messageId};
    await t.act("record", card);
    return {...card, actor: {guildId: settings.guildId, discordUserId: "123", roleIds: settings.appa.adminRoleIds}};
  };
  const card = await review();
  await assert.rejects(t.act("review", {...card, action: "approve", actor: {...card.actor, roleIds: []}}));
  await t.act("review", {...card, action: "edit", notes: [release.notes[0]]});
  await assert.rejects(t.act("review", {...card, action: "approve"}));
  const edited = await review();
  assert.equal(edited.phase, "edit");
  await t.act("review", {...edited, action: "approve"});
  await t.check();
  assert.equal(t.state().news.draft.phase, "approved");
  await t.check({scheduledAt: new Date(t.advance(3600000)).toISOString()});
  assert.equal(t.state().news.draft.phase, "ready");
});

test("maintenance is silent, incomplete comparisons and rate limits never advance the baseline", async () => {
  const t = setup();
  await recordDeployment(t.vault, {...release, audience: "maintenance"}, "owner");
  const blocked = await t.check({}, {fetchImpl: async () => Response.json({}, {status: 429, headers: {"Retry-After": "1800"}})});
  assert.equal(Date.parse(blocked.nextRetryAt), t.clock() + 1800000);
  assert.equal(githubAnnouncementStatus(t.state(), t.advance(1800000)).retryDue, true);
  await t.check({retryOnly: true}, {fetchImpl: async url => Response.json(url.includes("compare") ?
    {status: "ahead", ahead_by: 2, commits: []} : {sha, default_branch: "master"})});
  assert.equal(t.state().lastBaselineSha, base);
  t.advance(1800000);
  await t.check();
  assert.equal(t.state().lastBaselineSha, sha);
  assert.equal(t.state().lastPostedSha, undefined);
  assert.deepEqual(await t.list(), []);
});

test("a channel correction moves unsent work but cannot redirect an uncertain send or its receipt", async () => {
  const t = setup();
  await recordDeployment(t.vault, release, "owner");
  await t.check();
  const [post] = await t.list();
  const corrected = "1500000000000000001";
  t.config.notifications.updateChannelId = corrected;
  const send = await t.act("claim", post);
  assert.equal(send.channelId, corrected);
  assert.equal(send.phase, "send");
  t.config.notifications.updateChannelId = settings.notifications.updateChannelId;
  t.advance(181000);
  const reconcile = await t.act("claim", post);
  assert.equal(reconcile.channelId, corrected);
  assert.equal(reconcile.phase, "reconcile");
  await t.act("record", {...post, ...reconcile, messageId});
  t.advance(181000);
  const ack = await t.act("claim", post);
  assert.equal(ack.phase, "ack");
  assert.equal(ack.channelId, corrected);
});

// Model an existing, versioned review card produced by multiple verified releases.
async function pendingReview(notes) {
  const t = setup();
  await recordDeployment(t.vault, {...release, audience: "review"}, "owner");
  await t.check();
  t.state().news.draft.notes = notes;
  const [staff] = await t.list();
  const card = {...staff, ...await t.act("claim", staff), messageId};
  await t.act("record", card);
  const actor = {guildId: settings.guildId, discordUserId: "123", roleIds: settings.appa.adminRoleIds};
  const review = (action, extra) => t.act("review", {...card, action, actor, ...extra});
  return {...t, review, card};
}

const highlights = [
  "Search the library from the top of any page outside the reader.",
  "See your recent covers and reading history on your profile.",
  "Choose your reader defaults and chapter alerts in one place.",
  "Find the Discord invite, rules and Reader role directly on the sign-in screen.",
  "Return to your chapter after claiming Reader in Discord.",
  "Choose Guess the Title, Guess the Cover or Multiple Choice in #roles to get an alert when that game starts. Choose All games for all three."
];

test("six original highlights match the combined preview and need exactly one staff decision", async () => {
  const t = await pendingReview(highlights);
  const preview = await t.review("preview");
  assert.deepEqual(preview.notes, highlights);
  assert.equal(preview.combined.length, 3);
  assert.equal(preview.combined.join(" "), highlights.join(" "));
  assert.deepEqual(preview.combined, t.card.combined);
  assert.deepEqual(await t.list(), []);
  const approvals = await Promise.allSettled([t.review("approve"), t.review("split")]);
  assert.equal(approvals.filter(a => a.status === "fulfilled").length, 1);
  const news = t.state().news;
  assert.equal(news.draft.phase, "approved");
  assert.deepEqual(news.decisions.at(-1).notes, highlights);
  assert.deepEqual(news.draft.notes, preview.combined);
  assert.equal(news.draft.series, undefined);
  assert.equal((await t.list()).some(i => i.kind === "post"), false);
});

test("editing a page retains unseen notes and rejects stale or invalid changes", async () => {
  const t = await pendingReview(highlights);
  await assert.rejects(t.review("edit", {page: 2, notes: release.notes}), /changed/);
  await assert.rejects(t.review("edit", {page: 1, notes: ["Go to https://example.org"]}), /plain/);
  await t.review("edit", {page: 1, notes: release.notes});
  assert.deepEqual(t.state().news.draft.notes, [...highlights.slice(0, 3), ...release.notes]);
  await assert.rejects(t.review("approve"), /changed/);
  await assert.rejects(t.review("edit", {notes: release.notes}), /changed/);
  const unsafe = await pendingReview([...highlights, "Surprise @everyone"]);
  await assert.rejects(unsafe.review("split"), /plain/);
  await assert.rejects(unsafe.review("approve"), /plain/);
  assert.equal(unsafe.state().news.draft.phase, "review");
});

test("split approval uses distinct receipts and later windows, advancing the range only once", async () => {
  const t = await pendingReview(highlights);
  assert.equal((await t.review("split")).postCount, 2);
  const [resolved] = await t.list();
  await t.act("record", {...resolved, ...await t.act("claim", resolved)});
  const next = () => t.check({scheduledAt: new Date(t.advance(21600000)).toISOString()});
  await next();
  const [first] = await t.list();
  const send = await t.act("claim", first);
  assert.deepEqual(send.notes, highlights.slice(0, 3));
  t.advance(181000);
  const found = {...first, ...await t.act("claim", first), messageId: "1500000000000000001"};
  assert.equal(found.phase, "reconcile");
  assert.equal(found.nonce, send.nonce);
  await t.act("record", found);
  await t.act("ack", found);
  await t.act("ack", found);
  assert.equal(t.state().lastBaselineSha, base);
  assert.equal(t.state().news.releases.length, 1);
  await t.check();
  assert.deepEqual(await t.list(), []);
  await next();
  const [second] = await t.list();
  const last = {...second, ...await t.act("claim", second)};
  assert.equal(last.phase, "send");
  assert.notEqual(last.nonce, send.nonce);
  assert.deepEqual(last.notes, highlights.slice(3));
  await assert.rejects(t.act("record", found));
  last.messageId = "1500000000000000002";
  await t.act("record", last);
  await t.act("ack", last);
  assert.equal(t.state().lastBaselineSha, sha);
  assert.deepEqual(t.state().news.receipts.flatMap(r => r.notes), highlights);
  assert.deepEqual(t.state().news.releases, []);
});

test("oversized highlights stay intact across as many windows as needed", async () => {
  const long = Array.from({length: 8}, (_, i) => ("Reading update " + i).padEnd(320, "!"));
  const t = await pendingReview(long);
  assert.equal(t.card.combined, null);
  assert.equal((await t.review("approve")).postCount, 3);
  assert.deepEqual(t.state().news.decisions.at(-1).posts.flat(), long);
});

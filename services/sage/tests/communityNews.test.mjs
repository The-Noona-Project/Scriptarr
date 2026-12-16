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

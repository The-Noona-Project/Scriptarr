/** @file Reader membership, canonical chapter checkpoints and durable delivery recovery. */
import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {getReaderEngagement} from "../lib/readerEngagement.mjs";

const chapter = id => ({id, chapterNumber: id, available: true, pageCount: 2, ingestStatus: "ready",
  ingestRevision: "webp-0123456789abcdef", ingestedPageCount: 2, sourcePageCount: 2,
  expectedSegmentCount: 2, ingestedSegmentCount: 2, segmentsReady: true});
const fixture = () => {
  const settings = new Map(), jobs = new Map(), requests=new Map(); let time = Date.parse("2026-11-29T00:00:00Z"), fault, identityRead, deleted = false;
  const account = {discordUserId: "1", createdAt: "2026-11-01T00:00:00Z"};
  const book = {id: "title", title: "Canonical title", libraryTypeSlug: "manga", ingestStatus: "ready", chapters: [chapter("1")]};
  const vault = {
    async listUsers() {return deleted ? [] : [structuredClone(account)];},
    async getUserByDiscordId(id) {await identityRead?.(); return !deleted && id === "1" ? structuredClone(account) : null;},
    async getSetting(id) {return {value: structuredClone(settings.get(id))};},
    async setSetting(id, value) {settings.set(id, structuredClone(value));},
    async getJob(id) {return structuredClone(jobs.get(id));},
    async listJobs({kind}) {return structuredClone([...jobs.values()].filter(j => j.kind === kind));},
    async upsertJob(id, value) {if (fault?.(id, value)) throw Error("injected storage failure"); jobs.set(id, structuredClone(value)); return structuredClone(value);},
    async getRavenTitle(id) {return id === book.id ? structuredClone(book) : null;},
    async getRequest(id) {return structuredClone(requests.get(id));}
  };
  const make = () => getReaderEngagement({...vault}, {publicBaseUrl: "https://pax-kun.com"}, () => time);
  return {book, settings, jobs, requests, make, account, interceptIdentity: fn => {identityRead = fn;}, removeAccount: () => {deleted = true;}, restoreAccount: () => {deleted = false; account.createdAt = "2026-11-29T00:00:00Z";}, fail: fn => {fault = fn;}, advance: ms => {time += ms;}};
};

test("DM preferences preserve follows, suppress muted backlog and retain ambiguous receipts",async()=>{
  const f=fixture(),r=f.make();await r.preferences("1","",{enabled:false});await r.action("1","title","follow");
  assert.equal((await r.state("1","title")).dmEnabled,false);
  f.book.chapters.push(chapter("2"));await r.prepare();assert.equal((await r.list()).length,0);
  await r.preferences("1","title",{enabled:true});await r.prepare();assert.equal((await r.list()).length,0);
  f.book.chapters.push(chapter("3"));await r.prepare();const event=(await r.list())[0];
  assert.deepEqual(event.chapters.map(c=>c.id),["3"]);await r.begin(event.id);
  f.advance(120001);await r.begin(event.id);await r.preferences("1","title",{enabled:false});
  assert.equal((await r.state("1","title")).following,true);assert.equal((await r.list()).length,0);
  assert.equal(f.jobs.get(event.id).result.phase,"ambiguous");
});

test("request auto-follow baselines once and never recreates an explicitly removed follow",async()=>{
  const f=fixture(),r=f.make(),request={id:42,requestedBy:"1",status:"completed",details:{titleId:"title",readerPreferences:{generation:"g1",followWhenReady:true}}};
  f.requests.set(42,request);await Promise.all([r.autoFollow(request),r.autoFollow(request)]);
  assert.equal((await r.state("1","title")).following,true);await r.prepare();assert.equal((await r.list()).length,0);
  await r.action("1","title","unfollow");await f.make().autoFollow(request);assert.equal((await r.state("1","title")).following,false);
  const optedOut={...request,id:43,details:{...request.details,readerPreferences:{generation:"g2",followWhenReady:false}}};f.requests.set(43,optedOut);
  await r.autoFollow(optedOut);assert.equal((await r.state("1","title")).following,false);
});

test("subscribe and legacy migration baseline readable chapters; saves stay independent", async () => {
  const f = fixture(); f.settings.set("moon.following.1", [{titleId: "missing"}, {titleId: "title"}]);
  const reader = f.make(); await reader.prepare(); assert.deepEqual(await reader.list(), []);
  assert.ok([...f.jobs.values()].some(j => j.kind === "reader-follow-problem"));
  await reader.action("1", "title", "save"); assert.equal((await reader.saved("1")).total, 1);
  await reader.action("1", "title", "unfollow"); assert.equal((await reader.saved("1")).total, 1);
  assert.equal((await reader.state("1", "title")).following, false);
  await reader.action("1", "title", "unsave"); assert.equal((await reader.saved("1")).total, 0);
  assert.equal(f.settings.has("moon.progress.1"), false);
});

test("incomplete chapters are withheld, grouped for ten minutes, then frozen through restart and interrupted materialization", async () => {
  const f = fixture(), r = f.make(); await r.action("1", "title", "follow");
  f.book.ingestStatus = "pending"; f.book.chapters.push({...chapter("2"), segmentsReady: false});
  await r.prepare(); assert.equal((await r.list()).length, 0);
  f.book.chapters[1].segmentsReady = true; await r.prepare(); f.advance(599999);
  await f.make().prepare(); assert.equal((await r.list()).length, 0);
  f.advance(1); f.fail((_id, value) => value.kind === "reader-follow-delivery");
  await assert.rejects(r.prepare(), /storage failure/);
  f.book.chapters.push(chapter("3")); f.fail(null); await f.make().prepare();
  const event = (await r.list())[0]; assert.deepEqual(event.chapters.map(c => c.id), ["2"]);
  await assert.rejects(r.acknowledge(event.id), /accepted message/);
  const claim = await r.begin(event.id); assert.ok(claim.nonce.length <= 25);
  f.advance(120001); assert.equal((await f.make().begin(event.id)).phase, "ambiguous");
  await r.record(event.id, {messageId: "100", channelId: "10"});
  await assert.rejects(r.record(event.id, {messageId: "101", channelId: "10"}), /different message/);
  f.fail((_id, value) => value.kind === "reader-follow-delivery" && value.result.phase === "acknowledged");
  await assert.rejects(r.acknowledge(event.id), /storage failure/); f.fail(null);
  await f.make().acknowledge(event.id); await r.acknowledge(event.id);
  f.book.ingestStatus = "ready"; await r.prepare(); assert.deepEqual((await r.list())[0].chapters.map(c => c.id), ["3"]);
});

test("unfollow invalidates pending generations; explicit follow retries definite blocked DMs without replaying accepted sends", async () => {
  const f = fixture(), r = f.make(); await r.action("1", "title", "follow"); f.book.chapters.push(chapter("2")); await r.prepare();
  const old = (await r.list())[0]; await r.begin(old.id); await r.block(old.id); assert.deepEqual(await r.list(), []);
  await r.action("1", "title", "follow", "retry"); assert.equal((await r.list())[0].id, old.id);
  await r.begin(old.id);
  await r.action("1", "title", "unfollow"); assert.deepEqual(await r.list(), []);
  await assert.rejects(r.begin(old.id), /subscription changed/);
  await r.record(old.id, {messageId: "10", channelId: "11"}); await r.acknowledge(old.id);
  await r.action("1", "title", "follow"); await r.prepare(); assert.deepEqual(await r.list(), []);
});

test("concurrent action retries, conflicting keys and reaction input removal preserve the last explicit decision", async () => {
  const f = fixture(), r = f.make();
  await Promise.all([r.action("1", "title", "follow", "same"), r.action("1", "title", "follow", "same")]);
  assert.equal([...f.jobs.values()].filter(j => j.kind === "reader-follow").length, 1);
  await assert.rejects(r.action("1", "title", "unfollow", "same"), /different options/);
  f.jobs.set("portal_release_message_100", {payload: {titleId: "title", channelId: "10"}});
  const input = {titleId: "title", channelId: "10", messageId: "100", emoji: "🔔"};
  await r.reaction("1", input); await r.action("1", "title", "unfollow", "newer");
  await r.reaction("1", input); assert.equal((await r.state("1", "title")).following, false);
  await r.reaction("1", {...input, removed: true}); assert.equal((await r.state("1", "title")).following, false);
  await r.reaction("1", input); assert.equal((await r.state("1", "title")).following, true);
  await assert.rejects(r.reaction("1", {...input, titleId: "wrong"}), /not found/);
});

test("more than 500 terminal receipts remain durable and observational polling never advances checkpoints", async () => {
  const f = fixture(), r = f.make(); await r.action("1", "title", "follow");
  for (let i = 2; i <= 505; i++) {
    f.book.chapters.push(chapter(String(i))); await r.prepare();
    const event = (await r.list())[0]; await r.begin(event.id);
    await r.record(event.id, {messageId: String(1000 + i), channelId: "10"}); await r.acknowledge(event.id);
  }
  assert.equal([...f.jobs.values()].filter(j => j.kind === "reader-follow-delivery").length, 504);
  const before = JSON.stringify([...f.jobs]); await f.make().list(); await r.list(); assert.equal(JSON.stringify([...f.jobs]), before);
  await f.make().prepare(); assert.deepEqual(await r.list(), []);
});

test("deleted and recreated accounts cannot receive old subscription deliveries", async () => {
  const f = fixture(), r = f.make(); await r.action("1", "title", "follow"); f.book.chapters.push(chapter("2")); await r.prepare();
  const event = (await r.list())[0]; f.removeAccount(); assert.deepEqual(await r.list(), []);
  await assert.rejects(r.begin(event.id), /subscription changed/);
  f.restoreAccount(); assert.deepEqual(await r.list(), []);
  await r.prepare(); assert.deepEqual(await r.list(), []);
  await r.action("1", "title", "follow", "new-account-approval"); await r.prepare(); assert.deepEqual(await r.list(), []);
});

test("uncertain sends rotate without starving fresh pending notifications", async () => {
  const f = fixture(), r = f.make(); await r.action("1", "title", "follow"); f.book.chapters.push(chapter("2")); await r.prepare();
  const original = [...f.jobs.values()].find(j => j.kind === "reader-follow-delivery"), id = original.jobId;
  for (let i = 0; i < 60; i++) {
    const clone = structuredClone(original); clone.jobId = `reader_dm_${createHash("sha256").update(String(i)).digest("hex")}`;
    clone.payload.event.id = clone.jobId; clone.result = {phase: "ambiguous"}; clone.updatedAt = new Date(1000 * i).toISOString();
    f.jobs.set(clone.jobId, clone);
  }
  f.jobs.delete(id); f.jobs.set(id, original);
  const first = await r.list(); assert.equal(first.length, 50); assert.ok(first.some(e => e.id === id));
  const oldest = first.find(e => e.delivery.phase === "ambiguous"); await r.begin(oldest.id);
  const second = await r.list(); assert.equal(second.some(e => e.id === oldest.id), false); assert.ok(second.some(e => e.id === id));
});

test("durable unfollow remains authoritative across notification disable and re-enable", async () => {
  const f = fixture(), r = f.make(); assert.equal(await r.hasStarted(), false); await r.action("1", "title", "follow");
  assert.equal(await r.hasStarted(), true); assert.equal(await r.owns("1", "title"), true);
  f.settings.set("portal.discord", {notifications: {readerActionsEnabled: false}});
  await r.action("1", "title", "unfollow"); f.settings.set("portal.discord", {notifications: {readerActionsEnabled: true}});
  await r.prepare(); assert.equal((await r.state("1", "title")).following, false); assert.deepEqual(await r.list(), []);
});

test("an interrupted older request cannot override a later ID-less web unfollow", async () => {
  const f = fixture(), r = f.make(); f.fail((_id, job) => job.kind === "reader-action" && job.result.response);
  await assert.rejects(r.action("1", "title", "follow", "older"), /storage failure/); f.fail(null);
  await r.action("1", "title", "unfollow");
  await assert.rejects(r.action("1", "title", "follow", "older"), /superseded/);
  assert.equal((await r.state("1", "title")).following, false);
});

test("DM controls bind both their recipient and their original subscription generation", async () => {
  const f = fixture(), r = f.make(); await r.action("1", "title", "follow"); f.book.chapters.push(chapter("2")); await r.prepare();
  const old = (await r.list())[0]; await assert.rejects(r.notificationAction("2", old.id, "other-owner"), /another reader/);
  await r.action("1", "title", "unfollow"); await r.action("1", "title", "follow");
  await assert.rejects(r.notificationAction("1", old.id, "stale-dm"), /follow changed/); assert.equal((await r.state("1", "title")).following, true);
  f.book.chapters.push(chapter("3")); await r.prepare(); const fresh = (await r.list())[0];
  await r.notificationAction("1", fresh.id, "current-dm"); assert.equal((await r.state("1", "title")).following, false);
});

test("blocked delivery rearm serializes behind an in-flight claim without deadlocking acknowledgement", async () => {
  const f = fixture(), r = f.make(); await r.action("1", "title", "follow"); f.book.chapters.push(chapter("2")); await r.prepare();
  const event = (await r.list())[0]; await r.begin(event.id); await r.block(event.id);
  let release, entered; const blocked = new Promise(resolve => {release = resolve;}), started = new Promise(resolve => {entered = resolve;}); let first = true;
  f.interceptIdentity(async () => {if (first) {first = false; entered(); await blocked;}});
  const claim = r.begin(event.id); await started; const follow = r.action("1", "title", "follow", "rearm");
  try {assert.equal(await Promise.race([follow.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 20))]), false);}
  finally {release();}
  await Promise.all([claim, follow]); assert.equal((await r.begin(event.id)).phase, "sending");
  await r.record(event.id, {messageId: "10", channelId: "11"}); await r.acknowledge(event.id);
  assert.deepEqual(await r.list(), []);
});


test("explicit retry rearms only definite blocked current follows without touching ambiguous or accepted sends", async () => {
  const f = fixture(), reader = f.make(); await reader.action("1", "title", "follow");
  f.book.chapters.push(chapter("2")); await reader.prepare();
  const event = (await reader.list())[0]; await reader.begin(event.id); await reader.block(event.id);
  assert.equal((await reader.retryDms("2")).retried, 0);
  assert.equal((await reader.retryDms("1")).retried, 1);
  await reader.begin(event.id); f.advance(120001); await reader.begin(event.id);
  assert.equal((await reader.retryDms("1")).retried, 0);
  await reader.record(event.id, {messageId: "100", channelId: "10"});
  assert.equal((await reader.retryDms("1")).retried, 0);
  await reader.acknowledge(event.id); assert.equal((await reader.retryDms("1")).retried, 0);
});

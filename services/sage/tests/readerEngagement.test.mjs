/** @file Reader membership, canonical chapter checkpoints and durable delivery recovery. */
import test from "node:test";
import assert from "node:assert/strict";
import {getReaderEngagement} from "../lib/readerEngagement.mjs";

const chapter = id => ({id, chapterNumber: id, available: true, pageCount: 2, ingestStatus: "ready",
  ingestRevision: "webp-0123456789abcdef", ingestedPageCount: 2, sourcePageCount: 2,
  expectedSegmentCount: 2, ingestedSegmentCount: 2, segmentsReady: true});
const fixture = () => {
  const settings = new Map(), jobs = new Map(); let time = Date.parse("2026-11-29T00:00:00Z"), fault;
  const book = {id: "title", title: "Canonical title", libraryTypeSlug: "manga", ingestStatus: "ready", chapters: [chapter("1")]};
  const vault = {
    async listUsers() {return [{discordUserId: "1"}];},
    async getSetting(id) {return {value: structuredClone(settings.get(id))};},
    async setSetting(id, value) {settings.set(id, structuredClone(value));},
    async getJob(id) {return structuredClone(jobs.get(id));},
    async listJobs({kind}) {return structuredClone([...jobs.values()].filter(j => j.kind === kind));},
    async upsertJob(id, value) {if (fault?.(id, value)) throw Error("injected storage failure"); jobs.set(id, structuredClone(value)); return structuredClone(value);},
    async getRavenTitle(id) {return id === book.id ? structuredClone(book) : null;}
  };
  const make = () => getReaderEngagement({...vault}, {publicBaseUrl: "https://pax-kun.com"}, () => time);
  return {book, settings, jobs, make, fail: fn => {fault = fn;}, advance: ms => {time += ms;}};
};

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

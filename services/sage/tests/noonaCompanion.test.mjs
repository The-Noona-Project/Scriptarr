import test from "node:test";
import assert from "node:assert/strict";
import {companionFor, explicitIntent} from "../lib/noonaCompanion.mjs";
import {readingDesk, identity, findBooks} from "../lib/noonaReading.mjs";
import {createAiWorkerBroker} from "../lib/aiWorkerBroker.mjs";
import {createNoonaChatService} from "../lib/noonaChatService.mjs";
import {createNoonaConversation} from "../lib/noonaConversation.mjs";

const guildId = "123456789123456789",
  channelId = "111111111111111111",
  role = "222222222222222222";
const policy = {guildId, noonaChat: {enabled: true, readerRoleIds: [role], allowedChannelIds: [channelId]}};
const p = {
  guildId,
  channelId,
  user: {discordUserId: "333333333333333333", roleIds: [role]},
  message: "read chapter 1 of Sky",
};
const book = {title: "Sky", id: "sky", ingestStatus: "ready", ingestedChapterCount: 1, libraryTypeSlug: "manga"};
const chapter = {
  id: "one",
  chapterNumber: "1",
  qualityStatus: "clean",
  available: true,
  ingestStatus: "ready",
  ingestRevision: "webp-123456789abcdef0",
  segmentsReady: true,
  sourcePageCount: 1,
  ingestedPageCount: 1,
  pageCount: 1,
  expectedSegmentCount: 2,
  ingestedSegmentCount: 2,
  read: true,
};
const fixture = () => {
  let state = {settings: {reading: true, mode: "readers"}, queue: [], held: [], finished: []},
    jobs = new Map();
  const vault = {
    getSetting: async () => ({value: structuredClone(state)}),
    setSetting: async (_, s) => {
      state = s;
    },
    listRavenTitleCards: async () => ({titles: [book]}),
    listRavenTitleChapters: async (id, q) => {
      assert.equal(q.sort, "number-asc");
      return {chapters: [chapter]};
    },
    ravenIngest: async () => ({payload: {control: {guard: {active: false}}}}),
    getJob: async (k) => structuredClone(jobs.get(k)),
    upsertJob: async (k, v) => jobs.set(k, structuredClone(v)),
  };
  const images = [];
  const deps = {
    vault,
    knowledge: {visionAllowed: () => true, vision: async () => "A blue sky."},
    config: {ravenBaseUrl: "http://internal"},
    read: async () => state,
    change: async (f) => f(state),
    loadImage: async (u) => {
      images.push(u);
      return Buffer.from("bytes");
    },
    serviceJson: async () => ({
      ok: true,
      payload: {title: book, chapter, pages: [{index: 0, segments: [{}, {}]}]},
    }),
  };
  return {deps, vault, jobs, images, desk: readingDesk(deps), state: () => state};
};
test("suggestions resolve the exact original and require confirmation, even for staff", async () => {
  const {vault, state} = fixture();
  const original = {...book, title:"Solo Leveling"};
  const sequel = {...book, title:"Solo Leveling: Ragnarok", id:"sequel"};
  vault.listRavenTitleCards = async () => ({titles:[sequel, original]});
  const c = companionFor({config: {}, vaultClient: vault});
  const staff = {...policy, superuserId:p.user.discordUserId};
  for (const message of ["I think you should read Solo Leveling", "Noona, can you read Solo Leveling?",
    "I'd like you to read Solo Leveling", "Read all of Solo Leveling"]) {
    const out = await c.turn({...p, message}, staff, {}, []);
    assert.match(out.reply, /Solo Leveling\*\* · Whole series/);
    assert.equal(out.confirmation.tool, "read");
  }
  assert.match((await c.turn({...p,message:"How do I get you to read a book?"}, policy, {}, [])).reply, /Add to Noona/);
  assert.equal(state().queue.length, 0);
  assert.equal(explicitIntent("I think I should read Solo Leveling"), null);
});

test("Discord chapter requests accept number words and verify pasted library links before confirmation", async () => {
  const {vault, state} = fixture();
  const original = {...book, title:"Solo Leveling", libraryTypeSlug:"manhwa", id:"542601cc-1901-404d-8df8-6d4db9189e53"};
  const config = {publicBaseUrl:"https://pax-kun.com"};
  const url = config.publicBaseUrl + "/title/manhwa/" + original.id;
  vault.listRavenTitleCards = async ({q, ids}) => ({
    titles: ids === original.id || q?.toLowerCase() === "solo leveling" ? [original] : [],
  });
  const companion = companionFor({config, vaultClient:vault});
  const staff = {...policy, superuserId:p.user.discordUserId};
  const service = createNoonaChatService({config, companion, vaultClient:vault,
    operations:{handle:async()=>null}, readPortalDiscordSettings:async()=>staff});
  for (const message of ["Read chapter one of solo leveling", "Read Chapter 1 of Solo Leveling\n" + url,
    "Read chapter 1 of <" + url + ">", "Read " + url + " chapter one", "Read [Solo Leveling](" + url + ") ch. 1"]) {
    const out = await service.handlePortalMention({...p, message, ambient:true, memoryEnabled:false});
    assert.match(out.reply, /Solo Leveling\*\* · Chapter 1\?/, message);
    assert.equal(out.confirmation.tool, "read");
  }
  for (const message of ["Read chapter one of Solo Leveling: Ragnarok " + url, "Read chapter 1 of " + url + " " + url,
    "Read chapter 1 of " + url.replace("manhwa","manga"), "Read " + url.replace(".com", ".com.example"),
    "Read chapter 1 of " + url + "missing", "Read chapter abc of " + url]) {
    const out = await companion.turn({...p,message},staff,{},[]);
    assert.equal(out.confirmation, undefined, message);
  }
  assert.equal(state().queue.length, 0);
  assert.deepEqual(explicitIntent("Read chapter twenty-one of One Piece"), {tool:"read",title:"One Piece",chapter:"21"});
  assert.deepEqual(explicitIntent("Read Solo Leveling chapter zero"), {tool:"read",title:"Solo Leveling",chapter:"0"});
  assert.equal(explicitIntent("Read chapter #1 of Solo Leveling").chapter, "1");
  assert.equal(explicitIntent("Read the first chapter of Solo Leveling").chapter, "1");
});

test("a numbered suggestion keeps its original edition through a fast chapter follow-up", async () => {
  const {vault, state} = fixture();
  const sequel = {...book, title:"Sky Blue", id:"two"};
  let books = [book, sequel];
  vault.listRavenTitleCards = async ({ids}) => ({titles:books.filter(t => !ids || t.id === ids)});
  const config = {publicBaseUrl:"https://example.org"};
  const companion = companionFor({config, vaultClient:vault});
  const service = createNoonaChatService({config, companion, vaultClient:vault,
    operations:{handle:async()=>null}, readPortalDiscordSettings:async()=>policy});
  const send = async (message, id) => {
    const out = await service.handlePortalMention({...p, message, messageId:id, memoryEnabled:false});
    assert.equal(out.readingOptions, undefined);
    out.rememberTurn?.();
    return out;
  };
  const list = await send("I think you should read Sk", "a");
  assert.match(list.reply, /1\. \[Sky\]/);
  assert.match(list.reply, /2\. \[Sky Blue\]/);
  books.reverse();
  assert.match((await send("The first one", "b")).reply, /Which chapter of \*\*Sky\*\*/);
  const prompt = await send("Chapter one", "c");
  assert.match(prompt.reply, /Sky\*\* · Chapter 1/);
  assert.equal(state().queue.length, 0);
  await companion.act({...p,id:prompt.confirmation.id},policy,{});
  assert.equal(state().queue[0].id, book.id);
});

test("reading choices never cross actors or channels and expire after 90 seconds", () => {
  let now = 0;
  const chat = createNoonaConversation(() => now);
  const choice = {books:[book]};
  chat.append(p,"find Sky","Sky",choice);
  assert.equal(chat.takeChoice({...p,channelId:"different"}),undefined);
  assert.equal(chat.takeChoice({...p,user:{discordUserId:"other"}}),undefined);
  assert.equal(chat.takeChoice(p),choice);
  assert.equal(chat.takeChoice(p),undefined);
  chat.append(p,"find Sky","Sky",choice);
  now = 90001;
  assert.equal(chat.takeChoice(p),undefined);
});

test("personal actions need same Discord actor, room, fresh role and single-use confirmation", async () => {
  const {vault, state} = fixture();
  const c = companionFor({config: {}, vaultClient: vault});
  assert.equal(explicitIntent("could you read Sky chapter 0?").chapter, "0");
  const {confirmation} = await c.turn(p, policy, {}, []);
  assert.equal(state().queue.length, 0);
  const intent = {...p, id: confirmation.id};
  await assert.rejects(c.act({...intent, user: {...p.user, discordUserId: "other"}}, policy, {}));
  await assert.rejects(c.act({...intent, channelId: "elsewhere"}, policy, {}));
  await assert.rejects(c.act({...intent, user: {...p.user, roleIds: []}}, policy, {}));
  await c.act(intent, policy, {});
  await assert.rejects(c.act(intent, policy, {}));
  assert.equal(state().queue.length, 1);
  assert.match((await c.turn({...p, message: "read Sky"}, policy, {}, [])).reply, /Which chapter/);
  assert.match((await c.turn({...p, message: "recap Sky"}, policy, {}, [])).reply, /DM me/);
  await c.control({action: "configure", settings: {mode: "staff"}});
  assert.equal(c.allowed(p, policy, await c.settings()), false);
});
test("journal checkpoint resumes at the next segment and recaps respect gaps and revisions", async () => {
  const {deps, desk, images, state, vault, jobs} = fixture();
  await desk.enqueue(book, "1");
  await desk.enqueue(book, "1");
  assert.equal(state().queue.length, 1);
  await desk.step();
  assert.match(await desk.recap(book, "reader"), /haven’t finished/);
  await readingDesk(deps).step();
  assert.equal(state().finished.length, 1);
  assert.deepEqual(
    images.map((x) => x.split("?")[1]),
    ["segment=0", "segment=1"],
  );
  assert.match(await desk.recap(book, "reader"), /blue sky/);
  assert.equal(jobs.get(identity(book.id, chapter)).payload.notes.length, 2);
  vault.listRavenTitleChapters = async () => ({
    chapters: [{...chapter, id: "zero", chapterNumber: "0", read: false}, chapter],
  });
  assert.match(await desk.recap(book, "reader", "1"), /under wraps/);
  vault.listRavenTitleChapters = async () => ({chapters: [{...chapter, ingestRevision: "webp-cccccccccccccccc"}]});
  assert.match(await desk.recap(book, "reader"), /haven’t finished/);
});
test("manual reads only sample fresh storage contention, back off on slow pages and never bypass other guards", async () => {
  const {deps, vault, images, state} = fixture();
  let now = Date.now();
  const sample = {arrayDeviceErrors:0,arrayDeviceCount:12,availableMemoryBytes:32 * 1024**3,
    arrayQueueDepth:10,arrayReadAwaitMs:140,arrayWriteAwaitMs:130};
  const host = {metrics:sample,sampledAt:new Date(now).toISOString(),receivedAt:new Date(now).toISOString()};
  const guard = {active:true,reason:"storage-pressure:core"};
  vault.ravenIngest = async () => ({payload:{control:{guard},telemetry:{core:host}}});
  const desk = readingDesk({...deps, clock:()=>now});
  await desk.enqueue(book,"1");
  for (const [field,value] of [["arrayDeviceErrors",1],["arrayReadAwaitMs",220],["arrayWriteAwaitMs",300],
    ["arrayQueueDepth",18],["readerTimeouts",1],["readerP95Ms",800],["availableMemoryBytes",0]]) {
    const old = sample[field]; sample[field]=value;
    await desk.step(); sample[field]=old;
  }
  guard.reason = "reader-timeout-pressure:core";
  await desk.step();
  guard.reason = "storage-pressure:core";
  now+=65000; await desk.step();
  now-=65000;
  state().queue[0].whole=true; await desk.step();
  state().queue[0].whole=false;
  assert.equal(images.length,0);
  await desk.step(); await desk.step();
  assert.equal(images.length,1);
  now+=10000; await desk.step();
  assert.equal(state().finished.length,1);
  assert.equal(guard.active,true);
  const slow = fixture();
  slow.vault.ravenIngest=vault.ravenIngest;
  let calls=0;
  const reader=readingDesk({...slow.deps,clock:()=>now,loadImage:async()=>{calls++;now+=1100;return Buffer.from("slow")}});
  await reader.enqueue(book,"1");
  await reader.step(); now+=15000; await reader.step();
  assert.equal(calls,1);
  assert.equal(slow.state().queue[0].checked,undefined);
});
test("parenthesized links and completion wording require confirmation, then one private receipt for the right chapter", async () => {
  const {vault,state} = fixture();
  const original={...book,title:"Solo Leveling",libraryTypeSlug:"manhwa"};
  vault.listRavenTitleCards=async()=>({titles:[original]});
  const api=companionFor({config:{publicBaseUrl:"https://pax-kun.com"},vaultClient:vault});
  for (const link of ["","\n(https://pax-kun.com/title/manhwa/sky)"]) {
    const r=await api.turn({...p,message:"Read chapter one of Solo Leveling"+link+" and let me know when you are done."},policy,{},[]);
    assert.match(r.reply,/Solo Leveling.*Chapter 1/);
    assert.match(r.reply,/DM you/);
    assert.equal(state().notices?.length || 0,link ? 1 : 0);
    await api.act({...p,id:r.confirmation.id},policy,{});
  }
  assert.equal(state().notices.length,1);
  assert.deepEqual(await api.pendingNotices(),[]);
  assert.equal((await api.status()).notices,undefined);
  state().finished.push(state().queue.shift());
  const [{id}]=await api.pendingNotices();
  assert.deepEqual(await api.claimNotice({...p,id,user:{...p.user,roleIds:[]}},policy,{}),{});
  const claims=await Promise.all([1,2].map(()=>api.claimNotice({...p,id},policy,{})));
  assert.equal(claims.filter(x=>x.title===original.title).length,1);
  assert.deepEqual(await api.pendingNotices(),[]);
});
test("a capacity timeout defers reading without consuming any chapter attempts", async () => {
  const {desk, vault, images, state} = fixture();
  await desk.enqueue(book, "1");
  const before = state().queue[0].retries;
  vault.ravenIngest = async () => { throw new Error("pool timeout"); };
  for (let i = 0; i < 4; i++) await desk.step();
  assert.equal(state().held.length, 0);
  assert.equal(state().queue[0].retries, before);
  assert.equal(images.length, 0);
});

test("no restricted material or partial chapters, reduced capacity and stale pages never advance", async () => {
  const {desk, vault, deps, images, state, jobs} = fixture();
  await desk.enqueue(book, "1");
  vault.ravenIngest = async () => ({payload: {control: {guard: {active: true}}}});
  await desk.step();
  assert.equal(images.length, 0);
  vault.ravenIngest = async () => ({payload: {control: {guard: {active: false}}}});
  deps.knowledge.vision = async () => "Unclear";
  for (let i = 0; i < 3; i++) await desk.step();
  assert.equal(state().held.length, 1);
  assert.equal(jobs.size, 0);
  vault.listRavenTitleCards = async () => ({
    titles: [
      {...book, tags: ["Adult"]},
      {...book, restricted: true},
    ],
  });
  assert.deepEqual(await findBooks(vault, "Sky"), []);
  vault.listRavenTitleChapters = async () => ({chapters: [{...chapter, segmentsReady: false}]});
  assert.equal(await desk.enqueue(book, "1"), false);
});
test("private notes never reach public turns, unapproved tools fail closed", async () => {
  const {vault} = fixture(),
    calls = [];
  const c = companionFor({
    config: {},
    vaultClient: vault,
    serviceJson: async (_url, _path, o) => {
      calls.push(o.body.input);
      return {ok: true, payload: {tool: "shell", text: "untrusted"}};
    },
  });
  await c.control({action: "configure", settings: {agent: true}});
  for (const direct of [false, true]) {
    const reply = await c.turn({...p, message: "hey!", direct}, policy, {userFacts: ["private"]}, []);
    assert.doesNotMatch(reply.reply, /untrusted/);
    assert.deepEqual(calls.at(-1).savedPreferences, direct ? ["private"] : []);
  }
});
test("only desktop receives WebP, accepts long valid leases, rejects pressure and stale results", async () => {
  let now = 0;
  const b = createAiWorkerBroker({primary: "x", desktop: "y", publicGpu: "z", clock: () => now});
  b.setPaused(false);
  for (; now <= 300000; now += 60000)
    b.metrics({gpuPercent: 5, gpuFreeMiB: 6000, availableMemoryBytes: 9 * 1024 ** 3});
  now = 300000;
  const ready = {ready: true, visionCapable: true},
    worker = {...ready, vision: true};
  b.poll("primary", ready);
  b.poll("publicGpu", ready);
  b.poll("desktop", ready);
  const image = Buffer.from("RIFF....WEBP");
  assert.throws(() => b.vision(Buffer.from("invalid")));
  const wait = b.vision(image);
  assert.ok(!b.poll("primary", worker).job && !b.poll("publicGpu", worker).job);
  const {job} = b.poll("desktop", worker);
  assert.deepEqual(Object.keys(job.data), ["image"]);
  now += 19000;
  b.metrics({gpuPercent: 5, gpuFreeMiB: 6000, availableMemoryBytes: 9 * 1024 ** 3});
  b.poll("desktop", {...worker, receipt: {...job, ok: true, result: "sky"}});
  assert.equal(await wait, "sky");
  b.poll("primary", ready);
  const pending = b.vision(image);
  const second = b.poll("desktop", worker).job;
  b.setPaused(true);
  b.poll("desktop", {...worker, receipt: {...second, ok: true, result: "late"}});
  await assert.rejects(pending);
  assert.throws(() => b.vision(image));
});
test("weekly draft needs a matching private preview and staff review before publication", async () => {
  const {vault} = fixture();
  const c = companionFor({config: {}, vaultClient: vault});
  await c.control({action: "configure", settings: {club: true, statusId: channelId, clubId: channelId}});
  await c.schedule();
  const {draft} = await c.status();
  assert.ok(draft.key);
  const messageId = "777777777777777777";
  const decision = {...p, id: draft.id, approve: true, messageId, verified: true};
  const d = {...policy, superuserId: p.user.discordUserId};
  await assert.rejects(c.review(decision, d));
  await c.record({kind: "review", messageId, id: draft.id});
  await assert.rejects(c.record({kind: "pick", id: draft.id, messageId}));
  await assert.rejects(c.review(decision, policy));
  await assert.rejects(c.review({...decision, verified: false}, d));
  await c.review(decision, d);
  await assert.rejects(c.review(decision, d));
  await c.record({kind: "pick", id: draft.id, messageId});
  await c.schedule();
  assert.equal((await c.status()).thread.key, draft.key);
  assert.equal((await c.status()).total, 1);
});
test("question wording routes to the journal, comparison and progress gates", () => {
  assert.equal(explicitIntent("What did you think of chapter 12 of Sky?").tool, "discuss");
  assert.equal(explicitIntent("Recap my last chapter").title, undefined);
  assert.equal(explicitIntent("Could you compare Sky and Sea?").secondTitle, "Sea");
  assert.equal(explicitIntent("What are you reading?").tool, "journal");
});

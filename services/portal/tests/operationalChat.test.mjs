import test from "node:test";
import assert from "node:assert/strict";
import {createOperationalChatHandler, handleOperationsButton} from "../lib/discord/operationalChat.mjs";
import {operationsDashboard} from "../lib/discord/operationsDashboard.mjs";
import {createNoonaMentionHandler} from "../lib/discord/noonaMentionChat.mjs";
import {createAppaMentionHandler} from "../lib/discord/appaMentionChat.mjs";

const fixture = ({dm = false, publicChannel = false, role = "helper", fetchFails = false, directGrant = false, privateThread = false} = {}) => {
  const settings = {guildId: "guild", superuserId: "owner", noonaChat: {enabled: true, allowedChannelIds: ["public"]},
    appa: {enabled: true, adminMentionChannelIds: ["staff"], adminRoleIds: ["admin"], moderation: {staffRoleIds: ["mod", "helper"]}}};
  const calls = [], replies = [], members = [], permissions = {has: () => publicChannel};
  let currentRole = role;
  const channel = {id: "staff", isThread: () => false, permissionsFor: r => ["helper", "bot"].includes(r.id) ? {has: () => true} : permissions,
    permissionOverwrites: {cache: new Map(directGrant ? [["user", {id: "outsider", type: 1, allow: {has: () => true}}]] : [])}};
  const guild = {id: "guild", roles: {fetch: async () => new Map([["guild", {id: "guild"}], ["helper", {id: "helper"}]])},
    channels: {fetch: async () => channel}, members: {fetch: async input => {
      members.push(input); if (fetchFails) throw Error("offline");
      return {id: input.user, user: {bot: false}, roles: {cache: new Set(input.user === "outsider" ? [] : [currentRole])}};
    }}};
  const thread = {...channel, id: "thread", parentId: "staff", type: 12, isThread: () => true,
    members: {fetch: async () => new Map([["outsider", {id: "outsider"}]])}};
  if (privateThread) guild.channels.fetch = async id => id === "thread" ? thread : channel;
  const message = {id: "m", guildId: dm ? null : "guild", guild, channelId: dm ? "dm" : privateThread ? "thread" : "staff", channel: privateThread ? thread : channel,
    author: {id: "user", username: "Helper"}, content: "what is currently downloading?", inGuild: () => !dm,
    client: {guilds: {fetch: async id => {assert.equal(id, "guild"); return guild;}}}, reply: async p => {replies.push(p); return p;}};
  const sage = {noonaChat: async p => {calls.push(p); return {ok: true, payload: {operational: true, reply: "Verified report: Example converting."}};},
    appaChat: async p => {calls.push(p); return {ok: true, payload: {operational: true, reply: "Verified report: Example converting."}};}};
  return {settings, message, sage, calls, replies, members, revoke: () => {currentRole = "reader";}};
};

for (const persona of ["Noona", "Appa"]) test(`${persona} verifies Helper membership, privacy and access again before delivery`, async () => {
  const f = fixture(), handler = createOperationalChatHandler({getSettings: () => f.settings, sage: f.sage, persona});
  assert.equal(await handler(f.message), true); assert.equal(f.calls.length, 1); assert.equal(f.members.length, 2);
  assert.equal(f.members.every(x => x.force === true), true);
  assert.equal(f.calls[0].operationalAccess.staffChannelVerified, true); assert.match(f.replies[0].content, /Verified report/);
});

for (const persona of ["Noona", "Appa"]) test(`${persona} handles casual staff progress and offers a dashboard for ambiguous requests`, async () => {
  const f = fixture({dm: true}), handler = createOperationalChatHandler({getSettings: () => f.settings, sage: f.sage, persona});
  for (const prompt of ["How we doing Noona?", "How are we doing?", "How’s the B run?", "Anything stuck?", "How are the workers doing?"]) {
    assert.equal(await handler(f.message, prompt), true);
    assert.equal(f.calls.at(-1).message, prompt);
    assert.equal(f.calls.at(-1).operationalRequest, true);
  }
  const fresh = createOperationalChatHandler({getSettings: () => f.settings, sage: f.sage, persona});
  assert.equal(await fresh(f.message, "Give me an update."), true);
  assert.equal(f.calls.length, 5);
  assert.equal(f.replies.at(-1).components[0].components[0].custom_id, "ops:overview:0");
  assert.equal(await fresh(f.message, "How are we doing on trivia?"), false);
});

test("casual prompts in public or without verified membership leave chat untouched", async () => {
  for (const options of [{publicChannel: true}, {dm: true, role: "reader"}, {dm: true, fetchFails: true}]) {
    const f = fixture(options), handler = createOperationalChatHandler({getSettings: () => f.settings, sage: f.sage});
    for (const prompt of ["How are we doing?", "Any updates?"]) assert.equal(await handler(f.message, prompt), false);
    assert.equal(f.calls.length, 0);
    assert.equal(f.replies.length, 0);
  }
});

test("public channels receive direction only, with no operational query", async () => {
  const f = fixture({publicChannel: true}), handler = createOperationalChatHandler({getSettings: () => f.settings, sage: f.sage});
  await handler(f.message); assert.equal(f.calls.length, 0); assert.match(f.replies[0].content, /approved staff channel/);
});

for (const options of [{role: "reader"}, {fetchFails: true}, {directGrant: true}, {privateThread: true}]) test(`unsafe delivery fails closed: ${JSON.stringify(options)}`, async () => {
  const f = fixture(options), handler = createOperationalChatHandler({getSettings: () => f.settings, sage: f.sage});
  await handler(f.message); assert.equal(f.calls.length, 0); assert.doesNotMatch(f.replies[0].content, /Verified report/);
});

test("DM membership is resolved from the configured guild, not old roles", async () => {
  const f = fixture({dm: true}), handler = createOperationalChatHandler({getSettings: () => f.settings, sage: f.sage});
  await handler(f.message); assert.equal(f.calls[0].operationalAccess.isDirectMessage, true);
  f.revoke(); await handler(f.message); assert.equal(f.calls.length, 1); assert.doesNotMatch(f.replies[1].content, /Verified report/);
});

test("a role revoked during collection prevents delivery", async () => {
  const f = fixture(); f.sage.noonaChat = async () => {f.revoke(); return {ok: true, payload: {operational: true, reply: "Sensitive"}};};
  await createOperationalChatHandler({getSettings: () => f.settings, sage: f.sage})(f.message);
  assert.doesNotMatch(f.replies[0].content, /Sensitive/);
});

test("follow-ups work only in the same verified conversation and never consume downloadall commands", async () => {
  const f = fixture(), handler = createOperationalChatHandler({getSettings: () => f.settings, sage: f.sage});
  assert.equal(await handler(f.message, "and now?"), false);
  await handler(f.message);
  assert.equal(await handler(f.message, "and now?"), true);
  assert.equal(await handler({...f.message, channelId: "other"}, "and now?"), false);
  assert.equal(await handler(f.message, "downloadall continue runid:run"), false);
});

test("Noona operational mentions bypass the AI queue and public review hooks", async () => {
  const f = fixture(); f.message.content = "<@noona> are you able to tell me what is currently downloading?";
  const handler = createNoonaMentionHandler({getSettings: () => f.settings, getBotUserId: () => "noona", sage: f.sage,
    aiQueue: {run: () => {throw Error("Must not queue AI");}}, onReviewCandidate: () => {throw Error("Must not review private reports");}});
  assert.equal(await handler(f.message), true); assert.equal(f.calls.length, 1);
});

test("Appa operational mentions admit Helpers without broadening the admin action gate", async () => {
  const f = fixture(); f.message.content = "<@appa> what is downloading?";
  const handler = createAppaMentionHandler({getSettings: () => f.settings, getBotUserId: () => "appa", sage: f.sage,
    roleManager: {checkAccess: () => {throw Error("Operational reads must use their own capability");}}});
  assert.equal(await handler(f.message), true); assert.equal(f.calls.length, 1);
});

test("Appa still yields co-mentions to Noona", async () => {
  const f = fixture(); f.message.content = "<@noona> <@appa> what is downloading?";
  const handler = createAppaMentionHandler({getSettings: () => f.settings, getBotUserId: () => "appa", getPeerBotUserIds: () => ["noona"], sage: f.sage});
  assert.equal(await handler(f.message), false); assert.equal(f.calls.length, 0);
});

test("DM adapters reject guild events, so a Noona mention cannot also trigger both DM callbacks", async () => {
  const f = fixture();
  for (const persona of ["Noona", "Appa"]) {
    const dm = createOperationalChatHandler({getSettings: () => f.settings, sage: f.sage, persona, directMessagesOnly: true});
    assert.equal(await dm(f.message), false);
    assert.equal(await dm({...f.message, guildId: null, inGuild: () => true}), false);
  }
  assert.equal(f.calls.length, 0); assert.equal(f.replies.length, 0);
  const direct = fixture({dm: true});
  const dm = createOperationalChatHandler({getSettings: () => direct.settings, sage: direct.sage, directMessagesOnly: true});
  assert.equal(await dm(direct.message), true); assert.equal(direct.calls.length, 1);
});

const snapshot = () => ({
  checkedAt: new Date().toISOString(), sources: {tasks: {state: "live"}},
  counts: {downloading: 1, converting: 1, waiting: 12, queued: 350, unresolvedFailures: 0},
  rows: [{title: "A book", phase: "downloading", computer: "Coordinator", etaMinutes: 2, taskPercent: 19},
    {title: "Other book", phase: "converting", computer: "Laptop", chapters: {done: 6, total: 15}, pages: {done: 4, total: 10}, taskPercent: 98},
    ...Array.from({length: 12}, (_, i) => ({title: "Wait " + String(i).padStart(2, "0"), phase: "awaiting-conversion", computer: "Laptop"}))],
  workers: [{name: "Laptop", ready: true, effective: 2, configured: 3, activeChapters: 2}],
  capacity: {downloadsRequested: 4, downloadsEffective: 2}, failures: [],
  bulkRuns: [{group: "B", status: "running", completed: 146, total: 507, failed: 0, missing: 0, policySkips: 21}]
});
const success = () => ({ok: true, payload: {operational: true, operationalReport: snapshot(), reply: "old text"}});
const labelsOf = p => p.components.flatMap(row => row.components.map(b => b.label));

const failedSnapshot = () => ({
  ...snapshot(), counts: {...snapshot().counts, unresolvedFailures: 18},
  failureGroups: [{reason: "VPN timeout", check: "Check the connection.", count: 17},
    {reason: "Upload failed", check: "Check worker.", count: 1}],
  failures: Array.from({length: 18}, (_, i) => ({title: "Book " + i, reason: i === 17 ? "Upload failed" : "VPN timeout"}))
});

for (const persona of ["Appa", "Noona"]) test(persona + " explains failures directly and keeps follow-ups private", async () => {
  const f = fixture({dm: persona === "Noona"});
  let now = 0;
  f.sage.appaChat = f.sage.noonaChat = async () => ({ok: true, payload: {operational: true, operationalReport: failedSnapshot()}});
  const handler = createOperationalChatHandler({getSettings: () => f.settings, sage: f.sage, persona, clock: () => now});
  assert.equal(await handler(f.message, "elaborate"), false);
  await handler(f.message, "elaborate on the unresolved task failures");
  const answer = f.replies[0];
  assert.match(answer.embeds[0].title, /Task failures · 1\/3/);
  assert.match(answer.embeds[0].description, /17 · VPN timeout.*\n.*1 · Upload failed/);
  assert.match(answer.embeds[0].fields[0].value, /Check the connection/);
  assert.match(answer.embeds[0].fields[1].value, /Check worker/);
  assert.match(answer.embeds[0].fields[2].value, /Book 0/);
  assert.equal(answer.components[0].components[0].custom_id, "ops:failures:0");
  assert.equal(await handler({...f.message, author: {id: "other"}}, "why?"), false);
  await handler(f.message, "and now?");
  assert.match(f.replies.at(-1).embeds[0].title, /Task failures/);
  await handler(f.message, "what is downloading?");
  assert.match(f.replies.at(-1).embeds[0].title, /dashboard/);
  await handler(f.message, "which ones?");
  assert.match(f.replies.at(-1).embeds[0].title, /Task failures/);
  now += 300001;
  assert.equal(await handler(f.message, "which ones?"), false);
});

test("failure pages show all titles, handle recoveries, and distinguish stale and missing data", async () => {
  const report = failedSnapshot();
  const f = buttonFixture();
  f.click.customId = "ops:failures:2";
  f.sage.appaChat = async () => ({ok: true, payload: {operational: true, operationalReport: report}});
  await handleOperationsButton(f.click, f.dependencies);
  assert.deepEqual(f.events[0], {flags: 64});
  assert.match(JSON.stringify(f.events[1]), /Book 17/);
  assert.ok(!labelsOf(f.events[1]).includes("Next"));
  const render = () => operationsDashboard(report, {view: "failures", page: 2, plain: true}).content;
  report.sources.tasks.state = "stale";
  assert.match(render(), /Last snapshot/);
  assert.doesNotMatch(render(), /Next check/);
  Object.assign(report, snapshot(), {failureGroups: [], retries: {running: 1, queued: 17}});
  report.capacity.guard = "telemetry-unavailable:ai";
  assert.match(render(), /No unresolved task failures[\s\S]*across all bulk runs and requests[\s\S]*1 running · 17 queued[\s\S]*Other conditions[\s\S]*metrics unavailable/);
  report.counts = null;
  report.sources.tasks.state = "unavailable";
  assert.match(render(), /can’t verify/);
  assert.doesNotMatch(render(), /No unresolved|17 queued/);
});

test("one mobile overview groups active titles, hides backlog and never pings", () => {
  const result = operationsDashboard(snapshot()), [embed] = result.embeds;
  assert.equal(result.content, "");
  assert.deepEqual(result.allowedMentions, {parse: [], repliedUser: false});
  assert.match(embed.description, /146\/507.*\n.*28.8%/);
  assert.match(embed.fields[0].value, /19% · ETA ~2 min/);
  assert.match(embed.fields[1].value, /6\/15 ch/);
  assert.doesNotMatch(JSON.stringify(result), /Wait 0|98%|4\/10 pages|measuring|ETA waiting/);
  assert.deepEqual(labelsOf(result), ["Refresh", "Waiting", "Details"]);
  const detail = JSON.stringify(operationsDashboard(snapshot(), {view: "details"}));
  assert.match(detail, /4\/10 pages/);
  assert.match(detail, /2\/3/);
  assert.match(detail, /21 policy skips/);
});

test("waiting pages clamp after queue changes and respect Discord limits", () => {
  const report = snapshot();
  const first = operationsDashboard(report, {view: "waiting"});
  assert.ok(labelsOf(first).includes("Next"));
  assert.doesNotMatch(JSON.stringify(first), /Wait 08/);
  const last = operationsDashboard(report, {view: "waiting", page: 99});
  assert.match(JSON.stringify(last), /Wait 08/);
  assert.ok(labelsOf(last).includes("Previous"));
  assert.ok(!labelsOf(last).includes("Next"));
  report.rows.forEach(r => r.title = "@everyone **<@123>**" + "界".repeat(180));
  for (const view of ["overview", "waiting", "details", "failures"]) {
    const p = operationsDashboard(report, {view}), [embed] = p.embeds;
    assert.doesNotMatch(JSON.stringify(p), /@everyone|<@123>/);
    assert.ok(embed.fields.every(f => f.value.length <= 1024));
    assert.ok(p.components.every(row => row.components.length <= 5));
    assert.ok(operationsDashboard(report, {view, plain: true}).content.length <= 2000);
  }
});

test("stale data drops ETAs, missing data is unknown, errors are visible and drill down", () => {
  const report = snapshot();
  report.sources.tasks = {state: "stale", at: report.checkedAt};
  report.capacity.guard = "storage-pressure:core";
  const stale = operationsDashboard(report).embeds[0];
  assert.match(stale.description, /last seen.*\n.*Storage pressure/);
  assert.doesNotMatch(JSON.stringify(stale), /ETA/);
  report.counts = null; report.rows = []; report.sources.tasks = {state: "unavailable"};
  report.bulkRuns[0].missing = 2; report.bulkRuns[0].reason = "Missing work";
  const issue = operationsDashboard(report);
  assert.ok(labelsOf(issue).includes("Failures"));
  assert.match(issue.embeds[0].description, /2 missing/);
  assert.doesNotMatch(JSON.stringify(issue), /0 downloading|No titles in progress/);
  assert.match(JSON.stringify(operationsDashboard(report, {view: "failures"})), /Missing work/);
  const empty = operationsDashboard({...snapshot(), rows: [], bulkRuns: [], counts: {downloading: 0, converting: 0, waiting: 0, queued: 0}});
  assert.match(JSON.stringify(empty), /No titles in progress/);
});

function buttonFixture(dm = false) {
  const f = fixture({dm}), events = [], bot = {id: "bot"};
  const click = {...f.message, user: {id: "clicker"}, client: {...f.message.client, user: bot},
    message: {author: bot, channelId: f.message.channelId, createdTimestamp: Date.now()},
    customId: "ops:waiting:0",
    deferReply: async p => events.push(p), deferUpdate: async () => events.push("update"),
    editReply: async p => events.push(p), followUp: async p => events.push(p), reply: async p => events.push(p)};
  const dependencies = {persona: "Appa", getSettings: () => f.settings, sage: f.sage};
  f.sage.appaChat = async p => {f.calls.push(p); return success();};
  return {...f, click, events, dependencies};
}

for (const dm of [true, false]) test("buttons verify the clicker twice and keep drill-downs private, DM=" + dm, async () => {
  const f = buttonFixture(dm);
  assert.equal(await handleOperationsButton(f.click, f.dependencies), true);
  assert.equal(f.calls[0].user.discordUserId, "clicker");
  assert.equal(f.members.length, 2);
  assert.deepEqual(f.events[0], dm ? "update" : {flags: 64});
  assert.match(f.events[1].embeds[0].title, /Waiting/);
  f.click.customId = "ops:overview:0";
  await handleOperationsButton(f.click, f.dependencies);
  assert.equal(f.events[2], "update");
  assert.match(f.events[3].embeds[0].title, /dashboard/);
});

test("forged, expired and unrelated buttons never read data", async () => {
  const f = buttonFixture();
  const handle = () => handleOperationsButton(f.click, f.dependencies);
  f.click.customId = "reader:save";
  assert.equal(await handle(), false);
  f.click.customId = "ops:delete:0"; await handle();
  f.click.customId = "ops:details:0"; f.click.message.author = {id: "other"}; await handle();
  f.click.message.author = f.click.client.user; f.click.message.createdTimestamp -= 901000; await handle();
  assert.equal(f.events.length, 3); assert.ok(f.events.every(e => e.flags === 64));
  assert.equal(f.calls.length, 0);
});

test("lost access after button click never edits a shared dashboard", async () => {
  const f = buttonFixture();
  f.click.customId = "ops:overview:0";
  f.sage.appaChat = async () => {f.revoke(); return success();};
  await handleOperationsButton(f.click, f.dependencies);
  assert.equal(f.events[1].flags, 64);
  assert.doesNotMatch(JSON.stringify(f.events), /Other book/);
});

test("blocked DMs and ambiguous sends do not trigger duplicate retries, rejected embeds get one compact fallback", async () => {
  for (const code of [50007, 50013, 50035, "ETIMEDOUT"]) {
    const f = buttonFixture(true), events = [];
    f.message.reply = async p => {f.replies.push(p); if (f.replies.length === 1) throw Object.assign(Error("private"), {code});};
    await createOperationalChatHandler({...f.dependencies, onRuntimeEvent: e => events.push(e)})(f.message);
    assert.equal(f.replies[0].embeds.length, 1);
    if ([50013, 50035].includes(code)) {
      assert.equal(f.replies.length, 2);
      assert.match(f.replies[1].content, /Other book/);
      assert.deepEqual(f.replies[1].embeds, []);
    } else {
      assert.equal(f.replies.length, 1);
      assert.equal(events[0].status, code === 50007 ? "discord-dm-rejected" : "delivery-unconfirmed");
    }
    assert.doesNotMatch(JSON.stringify(events), /Other book|private/);
  }
});

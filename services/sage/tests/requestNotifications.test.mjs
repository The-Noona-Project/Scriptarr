import test from "node:test";
import assert from "node:assert/strict";
import {buildRequestNotifications, updateRequestDelivery} from "../lib/requestNotifications.mjs";

const request = {id: 72, requestedBy: "owner", status: "completed", title: "Sailor Moon", moderatorComment: "Private",
  details: {taskId: "task", waitlist: [{discordUserId: "reader"}, {discordUserId: "reader"}, {discordUserId: "owner"}]}};
const makeVault = () => {
  let state = {};
  return {
    listUsers: async () => ["owner", "reader"].map(discordUserId => ({discordUserId})),
    listRequests: async () => [request], getRequest: async () => request,
    getSetting: async () => ({value: structuredClone(state)}),
    setSetting: async (_, value) => {state = value;},
    readerTracking: async () => [{taskId: "task", titleId: "beyond-page-one", status: "completed"}],
    listRavenTitleCards: async ({ids}) => ({titles: [{id: ids, title: "Pretty Guardian Sailor Moon", libraryTypeSlug: "manga",
      ingestStatus: "ready", chapterCount: 75, ingestedChapterCount: 70}]}),
    listReaderTargets: async (user, [id]) => ({[id]: {kind: user === "owner" ? "continue" : "first", chapterId: user + "-chapter"}})
  };
};
const pending = vaultClient => buildRequestNotifications({vaultClient, config: {publicBaseUrl: "https://pax-kun.com"}});
test("exact durable edition and separate reader destinations without scanning the catalogue", async () => {
  const vault = makeVault();
  const rows = await pending(vault);
  assert.deepEqual(rows.map(r => r.id), ["72", "72:ready:reader"]);
  assert.equal(rows[0].titleName, "Pretty Guardian Sailor Moon");
  assert.equal(rows[0].titleUrl, "https://pax-kun.com/title/manga/beyond-page-one");
  assert.equal(rows[0].readyChapterCount, 70);
  assert.deepEqual(rows.map(r => r.readerTarget.chapterId), ["owner-chapter", "reader-chapter"]);
  assert.ok(rows.every(r => !r.moderatorNote));
  await vault.setSetting("", {status: "completed", sentAt: "legacy"});
  assert.deepEqual((await pending(vault)).map(r => r.id), ["72:ready:reader"]);
  vault.listReaderTargets = async () => {throw Error();};
  assert.equal((await pending(vault))[0].readerTarget, null);
});
test("concurrent claims, stale events, rejected sends and independent receipts", async () => {
  const vault = makeVault(), owner = "72", guest = "72:ready:reader";
  const claim = (id, discordUserId = "owner") => updateRequestDelivery(vault, id, {phase: "claim", discordUserId});
  assert.equal((await claim("72:approved")).action, "stale");
  assert.equal((await claim(guest)).action, "stale");
  const attempts = await Promise.all([claim(owner), claim(owner)]);
  assert.deepEqual(attempts.map(a => a.action), ["send", "reconcile"]);
  const attempt = await claim(guest, "reader");
  await updateRequestDelivery(vault, guest, {phase: "rejected", attemptedAt: attempt.attemptedAt, blocked: true});
  assert.deepEqual(await pending(vault), []);
  assert.equal((await claim(owner)).action, "stale"); // Still inside the reconciliation cooldown.
  assert.equal((await vault.getSetting()).value.deliveries[owner].attemptedAt, attempts[0].attemptedAt);
  await Promise.all([owner,guest].map(id => updateRequestDelivery(vault, id, {phase: "ack", messageId: "msg-" + id})));
  assert.equal((await claim(owner)).action, "acked");
  assert.equal((await vault.getSetting()).value.deliveries[owner].messageId, "msg-72");
  assert.deepEqual(await pending(vault), []);
});

test("a full batch of uncertain sends cannot starve another reader or later reconciliation", async () => {
  const vault = makeVault(), states = new Map();
  const requests = Array.from({length: 101}, (_, index) => ({
    id: index + 1, requestedBy: "owner", status: "queued", title: "Series " + index
  }));
  for (let id = 1; id <= 100; id++) {
    states.set("portal.requestNotifications." + id, {deliveries: {
      [id + ":approved"]: {attemptedAt: "2000-01-01T00:00:00.000Z"}
    }});
  }
  vault.listRequests = async () => requests;
  vault.getRequest = async id => requests[Number(id) - 1];
  vault.getSetting = async key => ({value: states.get(key)});
  vault.setSetting = async (key, value) => states.set(key, value);
  const first = await pending(vault);
  assert.equal(first.length, 6);
  assert.equal(first[0].id, "101:approved");
  for (const {id} of first.slice(1)) {
    const delivery = await updateRequestDelivery(vault, id, {phase: "claim", discordUserId: "owner"});
    assert.equal(delivery.action, "reconcile");
  }
  const second = await pending(vault);
  assert.equal(second[0].id, "101:approved");
  assert.equal(second.length, 6);
  assert.ok(second.slice(1).every(row => !first.some(other => other.id === row.id)));
});

import test from "node:test";
import assert from "node:assert/strict";
import {deliverRequestCards, requestCard} from "../lib/requestCards.mjs";

const row = {
  id: "72", discordUserId: "reader", decisionType: "completed", titleName: "Pretty Guardian Sailor Moon",
  titleUrl: "https://pax-kun.com/title/manga/moon", titleId: "moon", libraryTypeSlug: "manga",
  readyChapterCount: 70, readerTarget: {kind: "first", chapterId: "chapter 1"},
  moderatorNote: "Approved from Moon admin.", context: {requestId: 72}
};
const site = {publicBaseUrl: "https://pax-kun.com/", getBrandName: () => "Pax-Kun"};
test("one compact request card links to real chapters and keeps internal context out", async () => {
  const card = await requestCard(row, {...site, sage: {getNoonaArtwork: async () => ({buffer: Buffer.from("art"), contentType: "image/webp"})}});
  assert.equal(card.embeds.length, 1);
  const [embed] = card.embeds;
  assert.equal(embed.url, row.titleUrl);
  assert.equal(embed.title, row.titleName);
  assert.equal(embed.footer.text, "Pax-Kun • Noona");
  assert.equal(embed.thumbnail.url, "attachment://" + card.files[0].name);
  assert.match(embed.description, /Manga · 70 chapters available/);
  assert.deepEqual(card.components[0].components.map(b => b.label), ["Start reading","Open title","My requests"]);
  assert.equal(card.components[0].components[0].url, "https://pax-kun.com/reader/manga/moon/chapter%201");
  assert.deepEqual(card.allowedMentions.parse, []);
  assert.doesNotMatch(JSON.stringify(card), /requestId|notificationId|context|admin|content|image"/);
});

test("no fabricated count, cover, redirect or private note on a waitlist card", async () => {
  const card = await requestCard({...row, decisionType: "ready", titleUrl: "https://other.example/title/manga/moon",
    readyChapterCount: null, moderatorNote: "Private feedback"}, {...site, sage: {getNoonaArtwork: async () => {throw Error();}}});
  assert.deepEqual(card.components[0].components.map(b => b.label), ["My requests"]);
  assert.doesNotMatch(JSON.stringify(card), /other.example|available chapters|chapters available|thumbnail|feedback/);
  const denied = await requestCard({...row, decisionType: "denied", moderatorNote: "Wrong edition. @everyone https://example.org/ Context: {secret}"}, site);
  assert.equal(denied.embeds[0].fields[0].value, "Wrong edition.");
  assert.equal(denied.embeds[0].url, "https://pax-kun.com/myrequests");
  const resumed = await requestCard({...row, readerTarget: {kind: "next-unread", chapterId: "ch"}}, site);
  assert.equal(resumed.components[0].components[0].label, "Continue reading");
});

test("uncertain send and lost receipt reconcile without a second DM or AI rewrite", async () => {
  let sent = 0, checks = 0, acks = 0, assisted = 0, nonce;
  const discord = {
    async sendDirectMessage(user, card) {
      sent++;
      nonce = card.nonce;
      assert.ok(card.enforceNonce);
      throw Error("lost response");
    },
    async reconcileDirectMessage(user, options) {
      assert.equal(options.nonce, nonce);
      return ++checks === 1 ? null : {id: "accepted", channelId: "dm"};
    }
  };
  const sage = {
    listRequestNotifications: async () => ({ok: true, payload: {notifications: [row, row]}}),
    assistOracle: async () => { assisted++; },
    requestDelivery: async () => ({ok: true, payload: {action: sent ? "reconcile" : "send"}}),
    acknowledgeRequestNotification: async (id, receipt) => {
      assert.equal(receipt.messageId, "accepted");
      assert.equal(id, row.id);
      return {ok: ++acks > 1};
    }
  };
  for (let i = 0; i < 4; i++) await deliverRequestCards({...site, sage, discord, shouldContinue: () => true});
  assert.deepEqual({sent, checks, acks, assisted}, {sent: 1, checks: 3, acks: 2, assisted: 0});
  assert.ok(nonce.length <= 25);
});

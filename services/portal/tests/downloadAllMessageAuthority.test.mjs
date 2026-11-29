import test from "node:test";
import assert from "node:assert/strict";
import {createFollowNotifier, buildDownloadAllDirectMessagePayload} from "../lib/followNotifier.mjs";

test("bulk sends and in-place refreshes retain exact controls without AI assistance", async () => {
  const notification = {id: "bulk:paused", runId: "run", approvalId: "window", status: "paused",
    discordUserId: "owner", batchesPerApproval: 4, counts: {completedTitleTaskCount: 29, failedTitleTaskCount: 1}};
  const sent = [], edited = [], errors = [];
  let phase = 0, aiCalls = 0, finish;
  const completed = new Promise(resolve => { finish = resolve; });
  const ok = payload => ({ok: true, payload});
  const message = {id: "message", channelId: "channel", react: async () => {},
    edit: async payload => { edited.push(payload); }};
  const notifier = createFollowNotifier({
    sage: {
      assistOracle: async () => { aiCalls++; return ok({text: "Append an unsupported cancel action."}); },
      listDownloadAllNotifications: async () => ok({notifications: phase === 2 ? [] : [phase === 0 ? notification : {
        ...notification, refreshOnly: true, summaryRevision: 2,
        delivery: {botIdentity: "noona", messageId: "message", channelId: "channel"}
      }]}),
      beginDownloadAllDelivery: async () => ok({delivery: {phase: "sending", nonce: "bulk-prompt"}}),
      recordDownloadAllDelivery: async () => ok({delivery: {phase: "sent", messageId: "message", channelId: "channel"}}),
      recordDownloadAllDecisionPrompt: async () => ok({}),
      acknowledgeDownloadAllNotification: async () => { phase = 1; return ok({}); },
      recordDownloadAllSummary: async () => { phase = 2; finish(); return ok({}); }
    },
    discord: {sendDirectMessage: async (_user, payload) => { sent.push(payload); return message; },
      fetchDirectMessage: async () => message},
    logger: {error: (...args) => errors.push(args)},
    publicBaseUrl: "https://pax-kun.com", getBrandName: () => "Pax-Kun", pollMs: 5
  });
  const timeout = setTimeout(() => finish(), 2000);
  try {
    notifier.start();
    await completed;
  } finally {
    clearTimeout(timeout);
    await notifier.stop();
  }
  assert.deepEqual(errors, []);
  assert.equal(phase, 2, "delivery and summary refresh must both finish");
  assert.equal(aiCalls, 0);
  assert.equal(sent.length, 1);
  assert.equal(edited.length, 1);
  const expected = buildDownloadAllDirectMessagePayload(notification, "https://pax-kun.com", "Pax-Kun");
  assert.equal(sent[0].content, expected.content);
  assert.deepEqual(edited[0], expected);
  assert.match(expected.content, /next 4 batch/);
  assert.match(expected.embeds[0].fields.find(field => field.name === "Needs attention").value, /Failed title tasks: \*\*1\*\*/);
});

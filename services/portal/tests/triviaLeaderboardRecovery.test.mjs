/** @file Restarted leaderboards finish their saved delivery without another public post. */
import test from "node:test";
import assert from "node:assert/strict";
import {createTriviaRuntime} from "../lib/discord/triviaRuntime.mjs";

test("restart acknowledges an accepted leaderboard using its frozen period snapshot", async () => {
  const delivery = {key: "scheduled:all:fixture", kind: "leaderboard", windowName: "all", channelId: "trivia", messageId: "accepted",
    attemptedAt: new Date(Date.now() - 300000).toISOString(), leaderboard: {window: "all", rows: [{username: "Reader", xp: 48, wins: 3}]}};
  let acknowledgements = 0;
  const runtime = createTriviaRuntime({getSettings: () => ({trivia: {enabled: true, channelId: "trivia", leaderboardSchedules: {daily: false, weekly: false, monthly: false}}}),
    sage: {getTriviaState: async () => ({ok: true, payload: {rounds: [], leaderboardDeliveries: delivery.acknowledged ? [] : [structuredClone(delivery)]}}),
      triviaDelivery: async (_key, patch = {}) => ({ok: true, payload: Object.assign(delivery, patch)}),
      getTriviaLeaderboard: async () => {throw new Error("Do not rebuild a completed period snapshot");},
      acknowledgeTriviaLeaderboard: async () => {acknowledgements++; return {ok: true, payload: {ok: true}};}},
    discord: {sendChannelMessage: async () => {throw new Error("Do not resend an accepted leaderboard");}}});
  try {
    await runtime.start(); assert.equal(acknowledgements, 1); assert.equal(delivery.acknowledged, true);
    await runtime.refreshSettings(); assert.equal(acknowledgements, 1);
  } finally {runtime.stop();}
});

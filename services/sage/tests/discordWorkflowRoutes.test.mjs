/** @file Portal-only join claims and trivia receipt/art route boundaries. */
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {createStore} from "../../vault/lib/createStore.mjs";
import {registerDiscordWorkflowRoutes} from "../lib/registerDiscordWorkflowRoutes.mjs";

test("join claims survive concurrency, screening cutoffs and handled-role retries through HTTP", async () => {
  const vaultClient = createStore({driver: "memory"}); await vaultClient.init();
  const settings = {guildId: "10000", onboarding: {autoReaderRoleEnabled: true, readerRoleId: "20000", readerRoleEnabledAt: "2026-12-01T00:00:00Z"}};
  const app = express(); app.use(express.json());
  registerDiscordWorkflowRoutes(app, {vaultClient, config: {}, triviaService: {}, readPortalDiscordSettings: async () => settings,
    requireService: () => (req, res, next) => req.headers.authorization === "Bearer fixture" ? next() : res.status(403).end()});
  const server = app.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
  const post = async (body, auth = true) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/internal/portal/onboarding`, {method: "POST", headers: {"Content-Type": "application/json", ...(auth ? {Authorization: "Bearer fixture"} : {})}, body: JSON.stringify(body)});
    return {status: response.status, payload: response.status === 403 ? {} : await response.json()};
  };
  const body = {guildId: "10000", discordUserId: "30000", joinedAt: "2026-12-02T00:00:00Z"};
  try {
    assert.equal((await post(body, false)).status, 403);
    assert.equal((await post({...body, joinedAt: "2026-11-30T00:00:00Z"})).payload.ignored, true);
    assert.equal((await post({...body, bot: true})).payload.ignored, true);
    assert.equal((await post({...body, guildId: "other"})).payload.ignored, true);
    const claims = await Promise.all(["first", "second"].map(roleAttemptId => post({...body, patch: {roleAttemptId, roleAttemptedAt: new Date().toISOString()}})));
    assert.equal(claims[0].payload.roleAttemptId, claims[1].payload.roleAttemptId);
    await post({...body, patch: {roleHandled: true}});
    const replay = await post({...body, patch: {roleHandled: false}}); assert.equal(replay.payload.roleHandled, true);
    const before = (await vaultClient.getSetting("portal.onboarding.state")).value.revision;
    await post(body); assert.equal((await vaultClient.getSetting("portal.onboarding.state")).value.revision, before);
  } finally {await new Promise(resolve => server.close(resolve)); server.closeAllConnections?.();}
});

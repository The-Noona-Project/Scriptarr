/** @file Service and admin authorization, setup repair, and stable role decisions. */
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import http from "node:http";
import {registerNotificationRoleRoutes} from "../lib/notificationRoleRoutes.mjs";
import {registerReaderEngagementRoutes} from "../lib/registerReaderEngagementRoutes.mjs";

test("notification role intents retain desired membership across lost responses, conflicts and newer clicks", async t => {
  const settings = new Map([["portal.discord", {guildId: "10", notifications: {notificationRoleIdsByLibraryType: {manga: "42", oel: "43"}}}]]), jobs = new Map();
  let failSetting = false, adminCalls = 0;
  const vaultClient = {async getSetting(key) {return {value: structuredClone(settings.get(key))};},
    async setSetting(key, value) {if (failSetting) {failSetting = false; throw Error("projection interrupted");} settings.set(key, structuredClone(value));},
    async getJob(id) {return structuredClone(jobs.get(id));}, async upsertJob(id, value) {jobs.set(id, structuredClone(value)); return value;},
    async getUserByDiscordId(id) {return id === "1" ? {discordUserId: id} : null;}};
  const app = express(); app.use(express.json());
  const requireService = services => (req, res, next) => {assert.deepEqual(services, ["scriptarr-portal"]); if (req.headers.authorization === "portal") next(); else res.sendStatus(403);};
  registerNotificationRoleRoutes(app, {vaultClient, config: {portalBaseUrl: "http://portal"}, requireService,
    requireUser: (req, res, next) => {if (!["admin","owner","key"].includes(req.headers.authorization)) return res.sendStatus(401);
      req.user={isOwner:req.headers.authorization!=="admin"};
      req.authMethod=req.headers.authorization==="key"?"api-key":"session";
      next();},
    requireAdminGrant: (domain, level) => {assert.equal(domain, "discord"); assert.equal(level, "write"); return (_req, _res, next) => next();},
    async serviceJson(_base, path) {adminCalls++; assert.match(path, /notification-roles\/reconcile$/); return {ok: true, payload: {ok: true}};}});
  registerReaderEngagementRoutes(app, {vaultClient, config: {}, requireService});
  const server = http.createServer(app); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => {server.closeAllConnections(); server.close(resolve);}));
  const root = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body, auth = "portal") => {
    const response = await fetch(root + path, {method: "POST", headers: {Authorization: auth, "Content-Type": "application/json"}, body: JSON.stringify(body)});
    const text = await response.text();
    return {status: response.status, body: text.startsWith("{") ? JSON.parse(text) : {error: text}};
  };
  const path = "/api/internal/portal/notification-roles/intent", input = {discordUserId: "1", type: "manga", requestId: "100:manga", desired: true};
  assert.equal((await post(path, input, "other")).status, 403);
  assert.equal((await post(path, input)).body.desired, true);
  assert.equal((await post(path, {...input, desired: false})).body.desired, true);
  assert.equal((await post(path, {...input, discordUserId: "2"})).status, 409);
  await post(path, {...input, requestId: "101:manga", desired: false});
  assert.equal((await post(path, input)).body.superseded, true);
  failSetting = true; const interrupted = {...input, requestId: "102:manga", desired: true};
  assert.equal((await post(path, interrupted)).status, 503);
  assert.equal((await post(path, interrupted)).body.superseded, false);
  assert.equal((await post(path, {...input, requestId: "101:manga"})).body.superseded, true);
  assert.equal((await post(path, {...input, type: "administrator"})).status, 409);
  failSetting = true; const setup = "/api/internal/portal/notification-roles/setup";
  assert.equal((await post(setup, {notificationRoleChannelId: "123"})).status, 503);
  assert.equal((await post(setup, {})).body.settings.notificationRoleChannelId, "123");
  const enabled = settings.get("portal.discord"); enabled.notifications.readerActionsEnabled = true;
  assert.equal((await post(setup, {})).body.settings.readerActionsEnabled, true);
  const reconcile = "/api/moon-v3/admin/discord/notification-roles/reconcile";
  assert.equal((await post(reconcile, {}, "admin")).status, 403);
  assert.equal((await post(reconcile, {}, "key")).status, 403);
  assert.equal((await post(reconcile, {}, "owner")).status, 200);
  assert.equal(adminCalls, 1);
  assert.equal((await post("/api/internal/portal/engagement/action", {discordUserId: "2", titleId: "title", action: "save"})).status, 403);
});

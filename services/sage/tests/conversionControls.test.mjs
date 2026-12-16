import {test} from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {EventEmitter} from "node:events";
import {createServiceAuth} from "../lib/serviceAuth.mjs";
import {registerRavenIngestBroker} from "../lib/registerRavenIngestBroker.mjs";
import {registerConversionControlRoutes} from "../lib/registerConversionControlRoutes.mjs";
import {applyConversionDownloadAdmission, startConversionSafetyRuntime} from "../lib/conversionSafetyRuntime.mjs";
import {createConversionReaderMetrics, markConversionReaderDeadline} from "../lib/conversionReaderMetrics.mjs";

const config = {serviceTokens: {"scriptarr-warden": "isolated-control", "scriptarr-raven": "isolated-coordinator", "scriptarr-raven-worker": "isolated-worker", "scriptarr-host-metrics-pc": "isolated-metrics"}, conversionTelemetryIdentities: {"scriptarr-host-metrics-pc": "pc"}, ravenBaseUrl: "http://raven.invalid"};
const listen = async (t, app) => {const server = app.listen(0, "127.0.0.1"); await new Promise(r => server.once("listening", r)); t.after(() => {server.closeAllConnections(); return new Promise(r => server.close(r));}); return `http://127.0.0.1:${server.address().port}`;};

test("a host-bound metrics identity can submit counters but cannot claim, read jobs or control workers", async t => {
  const app = express(), calls = []; app.use(express.json());
  registerRavenIngestBroker(app, {config, requireService: createServiceAuth(config), secureWorkerTransport: () => true,
    vaultClient: {ravenIngest: async (method, route, body) => {calls.push({method, route, body}); return {status: 200, payload: {accepted: true}};}}});
  const base = await listen(t, app), call = (route, body, token = "isolated-metrics") => fetch(base + "/api/internal/raven-ingest" + route, {method: body ? "POST" : "GET", headers: {Authorization: "Bearer " + token, "Content-Type": "application/json"}, body: body ? JSON.stringify(body) : undefined});
  assert.equal((await call("/telemetry", {hostId: "pc", metrics: {cpuPercent: 1}})).status, 200);
  assert.equal((await call("/telemetry", {hostId: "another-host", metrics: {cpuPercent: 1}})).status, 403);
  for (const [path, body] of [["/claims", {workerId: "pc"}], ["/control/action", {action: "drain"}], ["/control/plan", {capacity: 8}], ["/pool", null], ["/jobs", null]]) assert.equal((await call(path, body)).status, 403);
  assert.equal(calls.length, 1); assert.equal(calls[0].body.hostId, "pc");
  assert.equal((await call("/control/plan", {capacity: 4}, "isolated-control")).status, 200);
});

test("host metrics never downgrade to HTTP and credentials cannot alias a privileged token", async t => {
  assert.throws(() => createServiceAuth({...config, serviceTokens: {...config.serviceTokens, "scriptarr-host-metrics-pc": "isolated-control"}}), /distinct/);
  for (const token of ["isolated-control ", "isolated-control\talias"]) assert.throws(() => createServiceAuth({...config, serviceTokens: {...config.serviceTokens, "scriptarr-host-metrics-pc": token}}), /distinct|whitespace/);
  const app = express(); app.use(express.json());
  registerRavenIngestBroker(app, {config, requireService: createServiceAuth(config), secureWorkerTransport: () => false, vaultClient: {ravenIngest() {throw Error("Must not forward unverified metrics");}}});
  const response = await fetch(await listen(t, app) + "/api/internal/raven-ingest/telemetry", {method: "POST", headers: {Authorization: "Bearer isolated-metrics", "Content-Type": "application/json"}, body: JSON.stringify({hostId: "pc"})});
  assert.equal(response.status, 403);
});

test("only the owner can act and browser bodies cannot forge maintenance or deployment authority", async t => {
  const app = express(), calls = []; app.use(express.json());
  registerConversionControlRoutes(app, {config, root: handler => (req, res) => {req.user = {role: req.get("Test-Role")}; return handler(req, res);}, vaultClient: {ravenIngest: async (_m, _p, body) => {calls.push(body); return {status: 200, payload: {revision: 2}};}}, serviceJson: async () => {throw Error("isolated refresh outage");}});
  const base = await listen(t, app), post = (role, body) => fetch(base + "/api/moon-v3/admin/ingest/control", {method: "POST", headers: {"Test-Role": role, "Content-Type": "application/json"}, body: JSON.stringify(body)});
  assert.equal((await post("admin", {action: "drain"})).status, 403);
  assert.equal((await post("owner", {action: "plan"})).status, 400);
  assert.equal((await post("owner", {action: "drain", workerId: "pc", requestId: "one", expectedRevision: 1, reason: "maintenance", targetFingerprint: "forged"})).status, 200);
  assert.deepEqual(calls[0], {action: "drain", requestId: "one", expectedRevision: 1, workerId: "pc"});
  const accepted = await post("owner", {action: "admit", requestId: "two", expectedRevision: 2, capacity: 6, workerLimits: {pc: 3, ai: 3}});
  assert.equal(accepted.status, 200); assert.equal((await accepted.json()).runtimeRefreshPending, true);
});

test("download safety caps leave the owner preference intact and do not change legacy installs", async () => {
  const input = {value: {activeTitleDownloads: 8, activeTitleDownloadsPerType: 3}}, before = structuredClone(input);
  const limited = await applyConversionDownloadAdmission({ravenIngest: async () => ({payload: {control: {managed: true, configured: true, downloadPerTypeLimit: 2}}})}, input);
  assert.equal(limited.value.activeTitleDownloadsPerType, 2); assert.equal(limited.value.configuredActiveTitleDownloadsPerType, 3); assert.deepEqual(input, before);
  assert.equal(limited.value.activeTitleDownloads, 2); assert.equal(limited.value.configuredActiveTitleDownloads, 8);
  const approved = await applyConversionDownloadAdmission({ravenIngest: async () => ({status: 200, payload: {control: {managed: true, configured: true, downloadCapacity: 4, downloadPerTypeLimit: 4}}})}, {value: {activeTitleDownloads: 4, activeTitleDownloadsPerType: 4}});
  assert.equal(approved.value.activeTitleDownloads, 4); assert.equal(approved.value.activeTitleDownloadsPerType, 4);
  assert.deepEqual(await applyConversionDownloadAdmission({ravenIngest: async () => ({payload: {}})}, input), input);
  await assert.rejects(applyConversionDownloadAdmission({ravenIngest: async () => ({status: 503, payload: {}})}, input), /temporarily unavailable/);
});

test("only the coordinator may reserve title ownership; conversion workers cannot change assignments", async t => {
  const app = express(), calls = []; app.use(express.json());
  registerRavenIngestBroker(app, {config, requireService: createServiceAuth(config), secureWorkerTransport: () => true,
    vaultClient: {ravenIngest: async (method, path, body) => {calls.push({method, path, body}); return {status: 200, payload: {workerId: "ai"}};}}});
  const base = await listen(t, app);
  const send = token => fetch(base + "/api/internal/raven-ingest/titles/title/reservation", {method: "PUT", headers: {Authorization: "Bearer " + token, "Content-Type": "application/json"}, body: JSON.stringify({active: true, owner: {downloadTaskId: "task"}})});
  assert.equal((await send("isolated-worker")).status, 403);
  assert.equal((await send("isolated-coordinator")).status, 200);
  assert.equal(calls.length, 1); assert.equal(calls[0].method, "PUT");
});

test("the lifecycle evaluator retries a pending reload without restarting or advancing download attempts", async () => {
  let evaluations = 0, reloads = 0, resolve; const done = new Promise(r => {resolve = r;});
  const stop = startConversionSafetyRuntime({config, intervalMs: 5, vaultClient: {ravenIngest: async (method, path) => {assert.equal(method, "POST"); assert.equal(path, "/control/evaluate"); evaluations++; return {payload: {managed: true, configured: true, revision: 2}};}}, serviceJson: async (_base, path, options) => {assert.equal(path, "/v1/downloads/runtime/reload"); assert.equal(options.headers.Authorization, "Bearer isolated-coordinator"); if (++reloads === 1) return {status: 503}; resolve(); return {status: 200};}});
  try {await Promise.race([done, new Promise((_r, reject) => setTimeout(() => reject(Error("No reload retry")), 2000).unref())]); assert(evaluations >= 2); assert.equal(reloads, 2);} finally {stop();}
});

test("passive reader timing is bounded, excludes successful unauthenticated traffic, and records no paths", () => {
  let clock = 0; const m = createConversionReaderMetrics({now: () => clock});
  for (const [authorized, status, duration] of [[false, 200, 20], [true, 200, 100], [true, 503, 8000]]) {
    const req = {method: "GET", path: "/api/moon-v3/user/reader/private-title/session", user: authorized ? {id: "private-user"} : null}, res = new EventEmitter(); res.statusCode = status;
    m.middleware(req, res, () => {}); clock += duration; res.emit("finish");
  }
  assert.deepEqual(m.read(), {sampleCount: 2, readerP95Ms: 8000, readerTimeouts: 1});
  assert(!JSON.stringify(m.read()).includes("private")); clock += 300001; assert.deepEqual(m.read(), {sampleCount: 0});
});


test("reader deadlines count once for 502 responses and interrupted streams, excluding ordinary aborts", () => {
  const metrics = createConversionReaderMetrics();
  for (const [status, deadline, finish] of [[502, true, true], [200, true, false], [502, false, true], [200, false, false]]) {
    const req = {method: "GET", path: "/api/moon-v3/user/reader/title/private/page/0", user: {id: "private"}}, res = new EventEmitter(); res.statusCode = status;
    metrics.middleware(req, res, () => {});
    if (deadline) markConversionReaderDeadline(res);
    if (finish) res.emit("finish"); res.emit("close");
  }
  assert.equal(metrics.read().sampleCount, 3); assert.equal(metrics.read().readerTimeouts, 2);
});

/** @file Recovery must distinguish transient reads, denials and non-replayable mutations. */
import test from "node:test";
import assert from "node:assert/strict";
import {requestWithReadRecovery} from "../apps/shared/readRecovery.js";

const path = "/api/moon-v3/user/title/a/summary";
const policy = {delays: [0, 0], jitterMs: 0, budgetMs: 200, attemptMs: 50};
const failure = {ok: false, status: 503, payload: {code: "SESSION_UNAVAILABLE", requestId: "safe-id"}};

test("transient session/title/reader reads recover and preserve the successful payload", async () => {
  for (const url of [path, "/api/moon-v3/user/title/a/chapters", "/api/moon-v3/user/reader/title/a/chapter/b/session", "/api/moon-v3/user/reader/title/a/chapter/b/pages?cursor=0"]) {
    let calls = 0; const changes = [];
    const result = await requestWithReadRecovery(async () => ++calls < 3 ? failure : {ok: true, status: 200, payload: {title: "A"}}, url, {onRecovery: x => changes.push(x)}, policy);
    assert.equal(calls, 3); assert.equal(result.payload.title, "A"); assert.equal(changes.at(-1), null);
  }
});

test("denials, expiry and mutations never retry; image authorization retains its separate policy", async () => {
  for (const [url, options, response] of [[path, {}, {ok: false, status: 401}], [path, {}, {ok: false, status: 403}],
    [path, {method: "POST", json: {}}, failure], ["/api/moon-v3/user/reader/title/a/chapter/b/page/0", {}, failure],
    ["/api/moon/chrome/bootstrap", {}, {ok: true, status: 200, payload: {authFailure: {status: 401}, errors: {bootstrap: "delayed"}}}]]) {
    let calls = 0;
    await requestWithReadRecovery(async () => {calls++; return response;}, url, options, policy);
    assert.equal(calls, 1);
  }
});

test("chrome envelope failures recover; sustained failures retain a diagnostic id for Retry", async () => {
  let calls = 0;
  const result = await requestWithReadRecovery(async () => {calls++; return failure;}, path, {}, policy);
  assert.equal(calls, 3); assert.equal(result.payload.recoveryExhausted, true); assert.equal(result.payload.requestId, "safe-id");
  calls = 0;
  const chrome = await requestWithReadRecovery(async () => ++calls === 1 ? {ok: true, status: 200, payload: {errors: {auth: "delayed"}}} : {ok: true, status: 200, payload: {user: {id: "a"}}}, "/api/moon/chrome/bootstrap", {}, policy);
  assert.equal(calls, 2); assert.equal(chrome.payload.user.id, "a");
});

test("navigation cancels retry backoff and per-attempt deadlines stay within the total budget", async () => {
  const controller = new AbortController(); let calls = 0;
  const cancelled = await requestWithReadRecovery(async () => {calls++; controller.abort(); return failure;}, path, {signal: controller.signal}, policy);
  assert.equal(cancelled.payload.aborted, true); assert.equal(calls, 1);
  const started = Date.now();
  const result = await requestWithReadRecovery((_url, {signal}) => new Promise(resolve => signal.addEventListener("abort", () => resolve({ok: false, status: 0, payload: {aborted: true}}), {once: true})), path, {}, {budgetMs: 45, attemptMs: 20, delays: [0, 0], jitterMs: 0});
  assert.equal(result.payload.recoveryExhausted, true); assert.ok(Date.now() - started < 180);
});

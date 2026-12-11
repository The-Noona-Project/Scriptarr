/** @file Session read deadlines, retry limits and fail-closed HTTP responses. */
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {lookupSession} from "../lib/sessionLookup.mjs";
import {requireSession} from "../lib/auth.mjs";

test("only a transient session read retries; invalid sessions and permanent failures do not", async () => {
  let calls = 0;
  assert.equal(await lookupSession(async timeout => {assert.ok(timeout <= 1800); if (++calls === 1) throw Object.assign(new Error("fetch failed"), {status: 503}); return "user";}), "user");
  assert.equal(calls, 2); calls = 0;
  assert.equal(await lookupSession(async () => {calls++; return null;}), null); assert.equal(calls, 1);
  await assert.rejects(lookupSession(async () => {throw Object.assign(new Error("denied"), {status: 403});}));
});

test("auth outage returns a retryable response without granting access or leaking the failure", async () => {
  const app = express(); let entered = false;
  app.get("/protected", requireSession({async getSessionUser() {throw new Error("private connection details");}}), (_req, res) => {entered = true; res.json({});});
  const server = app.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/protected`, {headers: {Authorization: "Bearer fixture-session"}});
    const body = await response.json();
    assert.equal(response.status, 503); assert.equal(response.headers.get("retry-after"), "1"); assert.equal(entered, false);
    assert.equal(body.code, "SESSION_UNAVAILABLE"); assert.equal(body.retryable, true); assert.match(body.requestId, /^[a-f0-9-]{36}$/);
    assert.ok(!JSON.stringify(body).includes("private connection"));
  } finally {await new Promise(resolve => server.close(resolve));}
});

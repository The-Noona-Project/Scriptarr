/** @file Auth continuations must retain downstream async errors inside the HTTP request boundary. */
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {requireSession, requirePermission, requireAdminGrant} from "../lib/auth.mjs";

test("session and permission continuations forward async failures to Express and keep serving requests", async () => {
  const vault = {getSessionUser: async () => ({discordUserId: "owner", role: "owner", isOwner: true})};
  const app = express(); let errors = 0;
  for (const [name, middleware] of [["session", requireSession(vault)], ["permission", requirePermission(vault, "admin")], ["grant", requireAdminGrant(vault, "library", "read")]]) {
    app.get("/" + name, async (req, res) => {
      await middleware(req, res, async () => { throw Object.assign(new Error("Isolated database timeout"), {status: 503}); });
    });
  }
  app.get("/health", (_req, res) => res.json({ok: true}));
  app.use((error, _req, res, _next) => { errors++; res.status(error.status).json({error: "Temporarily unavailable"}); });
  const server = app.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  try {
    for (const path of ["session", "permission", "grant"]) {
      const response = await fetch(base + "/" + path, {headers: {Authorization: "Bearer fixture-session"}});
      assert.equal(response.status, 503); assert.equal((await fetch(base + "/health")).status, 200);
    }
    assert.equal(errors, 3);
    assert.equal((await fetch(base + "/session")).status, 401); assert.equal(errors, 3);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

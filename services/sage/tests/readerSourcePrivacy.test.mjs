/** @file Reader source privacy keeps durable targets and admin evidence intact. */
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {withoutReaderSources, readerSourcePrivacy} from "../lib/readerSourcePrivacy.mjs";

const origin = "https://pax-kun.com";
const source = "https://weebcentral.com/series/private";
const payload = {title: {sourceUrl: source, chapters: [{sourceUrl: source + "/c1"}], coverUrl: "https://images.example/cover.jpg"},
  titleUrl: origin + "/title/manga/title", readerUrl: origin + "/reader/manga/title/c1", status: "pending",
  details: {selectedDownload: {titleUrl: source, providerId: "weebcentral"}, selectedMetadata: {url: "https://mangadex.org/title/private"}},
  metadata: {provider: {url: "https://mangadex.org/title/private"}, source: {url: source}},
  requestWorkKey: "download::" + source};

test("nested source projections omit origins while preserving artwork, reader links and request state", () => {
  const copy = structuredClone(payload), result = withoutReaderSources(payload, origin);
  assert.doesNotMatch(JSON.stringify(result), /weebcentral.com|mangadex.org|sourceUrl|requestWorkKey/);
  assert.equal(result.hasDownloadSelection, true);
  assert.equal(result.title.coverUrl, payload.title.coverUrl); assert.equal(result.titleUrl, payload.titleUrl);
  assert.equal(result.details.selectedDownload.providerId, "weebcentral");
  assert.deepEqual(payload, copy);
  assert.equal(withoutReaderSources({status: "pending", details: {selectedDownload: {}}}, origin).hasDownloadSelection, false);
  assert.equal(withoutReaderSources({url: "//evil.test/source"}, origin).url, undefined);
});

test("provider synopsis link destinations are hidden without changing user notes or saved metadata", () => {
  const metadata = {summary: 'A synopsis. [Official edition](https://provider.example/title) <a href="https://provider.example/source">Edition</a> https://provider.example/raw',
    notes: "User note https://provider.example/note"};
  const result = withoutReaderSources(metadata, origin);
  assert.doesNotMatch(result.summary, /provider.example/);
  assert.match(result.summary, /A synopsis\. Official edition Edition/);
  assert.equal(result.notes, metadata.notes);
  assert.match(metadata.summary, /provider.example/);
});

test("real HTTP boundary covers reader, compatibility and public APIs but leaves admin/internal evidence alone", async () => {
  const app = express(); app.use(readerSourcePrivacy(origin));
  const paths = ["/api/moon-v3/user/title/t", "/api/moon-v3/user/title/t/metadata", "/api/moon-v3/user/requests", "/api/public/v1/search", "/api/library", "/api/requests", "/api/reader/progress"];
  for (const path of paths) app.get(path, (_req, res) => res.json(payload));
  app.get("/api/moon-v3/admin/wanted/metadata/t/evidence", (req, res) => req.get("x-test-admin") === "yes" ? res.json(payload) : res.sendStatus(403));
  app.get("/api/internal/portal/state", (_req, res) => res.json(payload));
  const server = app.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const path of paths) for (const variant of [path, path.toUpperCase(), path.replace("/user/", "/USER/") + "/"]) {
      const response = await fetch(base + variant);
      assert.equal(response.status, 200, variant);
      assert.doesNotMatch(await response.text(), /weebcentral.com|mangadex.org/);
    }
    const admin = base + "/api/moon-v3/admin/wanted/metadata/t/evidence";
    assert.equal((await fetch(admin)).status, 403);
    assert.deepEqual(await (await fetch(admin, {headers: {"x-test-admin": "yes"}})).json(), payload);
    assert.deepEqual(await (await fetch(base + "/api/internal/portal/state")).json(), payload);
  } finally {await new Promise(resolve => server.close(resolve));}
});

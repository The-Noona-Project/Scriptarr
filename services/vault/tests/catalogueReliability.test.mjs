/** @file Catalogue scope, facet and cache-race regression tests. */
import test from "node:test";
import assert from "node:assert/strict";
import {createCachedStore} from "../lib/createCachedStore.mjs";
import {createMysqlCatalogue} from "../lib/mysqlCatalogue.mjs";
import {buildRavenTitleCardPage} from "../lib/createStore.mjs";

const deferred = () => {let resolve; const promise = new Promise(done => {resolve = done;}); return {promise, resolve};};
test("concurrent catalog reads coalesce while results remain caller-isolated", async () => {
  let calls = 0; const gate = deferred();
  const store = createCachedStore({async listRavenTitleCards() {calls++; await gate.promise; return {titles: [{id: "one"}]};}});
  const requests = Array.from({length: 10}, () => store.listRavenTitleCards({pageSize: 6}));
  await Promise.resolve(); gate.resolve(); const results = await Promise.all(requests);
  assert.equal(calls, 1); results[0].titles.pop(); assert.equal(results[1].titles.length, 1);
});
test("a chapter write fences an older catalog fill without delaying a fresh read", async () => {
  const gate = deferred(); let calls = 0;
  const store = createCachedStore({async listRavenTitleCards() {if (++calls === 1) {await gate.promise; return {version: "old"};} return {version: "new"};},
    async upsertRavenChapter() {return {};}});
  const older = store.listRavenTitleCards(); await Promise.resolve(); await store.upsertRavenChapter("id", {});
  assert.equal((await store.listRavenTitleCards()).version, "new"); gate.resolve(); await older;
  assert.equal((await store.listRavenTitleCards()).version, "new"); assert.equal(calls, 2);
});
test("failed reads are never cached and authoritative row writes fence pending reads", async () => {
  const gate = deferred(); let calls = 0;
  const store = createCachedStore({async getRavenTitle() {await gate.promise; return {id: "id", title: "old"};},
    async upsertRavenTitle(payload) {return payload;}, async listRavenTitleCards() {if (++calls === 1) throw Error("unavailable"); return {ok: true};}});
  const old = store.getRavenTitle("id"); await Promise.resolve();
  await store.upsertRavenTitle({id: "id", title: "new"}); gate.resolve(); await old;
  assert.equal((await store.getRavenTitle("id")).title, "new");
  await assert.rejects(store.listRavenTitleCards()); assert.equal((await store.listRavenTitleCards()).ok, true);
});
test("page size bounds chapter aggregation while filters preserve complete metadata and type facets", async () => {
  const rows = Array.from({length: 427}, (_, i) => ({title_id: `id-${i}`, title: `A ${i}`, media_type: i % 2 ? "manhwa" : "manga",
    library_type_slug: i % 2 ? "manhwa" : "manga", status_name: "active", tags_json: "[]", aliases_json: JSON.stringify(Array.from({length: 10}, (_, n) => `alias-${i}-${n}`)), updated_at: new Date("2026-01-01")}));
  const statScopes = [];
  const pool = {async query(sql, params) {
    if (sql.includes("COUNT(*) AS current_chapter_rows")) {statScopes.push(params); return [params.map(id => ({title_id: id, current_chapter_rows: 100, current_ready_chapter_count: 100}))];}
    if (sql.includes("FROM raven_titles")) return [rows];
    throw Error("Unexpected query");
  }};
  const catalogue = createMysqlCatalogue({pool, buildPage: buildRavenTitleCardPage, catalogKey: title => title.mediaType + title.title});
  const page = await catalogue.list({type: "manga", pageSize: 6});
  assert.equal(page.titles.length, 6); assert.equal(statScopes.flat().length, 6); assert.equal(page.pageInfo.total, 214);
  assert.equal(page.facets.byType.manhwa, 213); assert.equal(page.titles[0].ingestStatus, "ready");
  const alias = await catalogue.list({q: "alias-10-9", pageSize: 6});
  assert.equal(alias.titles.length, 1); assert.equal(alias.titles[0].id, "id-10");
  assert.equal(alias.titles[0].aliases.length, 8);
});
test("batch alias resolution respects existing canonical IDs and the legacy hop limit", async () => {
  let calls = 0;
  const pool = {async query(_sql, params) {calls++; return [[...new Set(params)].map(id => id === "alias" ? {requested_id: id, canonical_title_id: "canonical"} : {requested_id: id, existing_id: id})];}};
  const catalogue = createMysqlCatalogue({pool, buildPage: buildRavenTitleCardPage, catalogKey: () => ""});
  assert.deepEqual(await catalogue.resolveIds(["alias", "other"]), ["canonical", "other"]); assert.equal(calls, 2);
});

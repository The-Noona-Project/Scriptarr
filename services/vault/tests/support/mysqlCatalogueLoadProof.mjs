/** @file Isolated MySQL proof for page-scoped catalogue reads during two chapter checkpoint streams. */
import mysql from "mysql2/promise";
import assert from "node:assert/strict";
import {createStore} from "../../lib/createStore.mjs";

const url = new URL(process.env.SCRIPTARR_TEST_MYSQL_URL);
if (!/^library_qa_/.test(url.pathname.slice(1))) throw new Error("An explicitly isolated library_qa database is required.");
const config = {driver: "mysql", mysql: {host: url.hostname, port: Number(url.port), user: decodeURIComponent(url.username),
  password: decodeURIComponent(url.password), database: url.pathname.slice(1)}};
const store = createStore(config), sql = mysql.createPool({...config.mysql, connectionLimit: 2});
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const chapter = (titleId, number) => ({id: `${titleId}-c${number}`, label: `Chapter ${number}`, chapterNumber: String(number), available: true,
  pageCount: 4, expectedPageCount: 4, ingestStatus: "ready", ingestRevision: "webp-0123456789abcdef", ingestedPageCount: 4,
  sourcePageCount: 4, expectedSegmentCount: 4, ingestedSegmentCount: 4, segmentsReady: true});
try {
  await store.init();
  const types = ["manga", "manhwa", "manhua", "oel"];
  const titles = Array.from({length: 500}, (_, i) => [`title-${i}`, `A Title ${i}`, types[i % 4], types[i % 4], "active",
    JSON.stringify(["Fantasy"]), JSON.stringify(Array.from({length: 10}, (_, n) => `alias-${i}-${n}`)), "[]", 80, 80, "ready", 80,
    new Date(1700000000000 + i * 1000), new Date(1700000000000 + i * 1000)]);
  await sql.query(`INSERT INTO raven_titles (title_id,title,media_type,library_type_slug,status_name,tags_json,aliases_json,relations_json,
    chapter_count,chapters_downloaded,ingest_status,ingested_chapter_count,metadata_matched_at,updated_at) VALUES ?`, [titles]);
  const segments = JSON.stringify({sourcePageCount: 4, expectedSegmentCount: 4, ingestedSegmentCount: 4, segmentsReady: true});
  for (let start = 0; start < 500; start += 25) {
    const rows = [];
    for (let i = start; i < start + 25; i++) for (let n = 1; n <= 80; n++) rows.push([
      `title-${i}`, `title-${i}-c${n}`, `Chapter ${n}`, String(n), 4, 1, "ready", "webp-0123456789abcdef", 4, segments, new Date()]);
    await sql.query(`INSERT INTO raven_chapters (title_id,chapter_id,label_name,chapter_number,page_count,is_available,ingest_status,
      ingest_revision,ingested_page_count,ingest_segments_json,updated_at) VALUES ?`, [rows]);
  }
  const first = await store.listRavenTitleCards({pageSize: 72});
  assert.equal(first.titles.length, 72); assert.equal(first.pageInfo.total, 500); assert.equal(first.titles[0].ingestedChapterCount, 80);
  const manga = await store.listRavenTitleCards({type: "manga", pageSize: 6});
  assert.equal(manga.pageInfo.total, 125); assert.equal(manga.facets.byType.manhwa, 125);
  const alias = await store.listRavenTitleCards({q: "alias-101-9"});
  assert.equal(alias.titles[0].id, "title-101");
  const recent = await store.listRavenTitleCards({sort: "recent", pageSize: 1}); assert.equal(recent.titles[0].id, "title-499");
  await sql.query("INSERT INTO raven_title_aliases (alias_title_id,canonical_title_id,reason_text,metadata_json,created_at,updated_at) VALUES ('old-title','title-101','qa','{}',NOW(),NOW())");
  const exact = await store.listRavenTitleCards({ids: "old-title"}); assert.equal(exact.titles[0].id, "title-101");
  const targets = await store.listReaderTargets({discordUserId: "qa-reader", titleIds: ["old-title", "title-2"]});
  assert.equal(targets["old-title"].chapterId, "title-101-c1");
  const stats = [], failures = [];
  const writer = async lane => {for (let n = 1; n <= 16; n++) {await store.upsertRavenChapter(`title-${lane}`, chapter(`title-${lane}`, n)); await delay(15);}};
  await Promise.all([writer(0), writer(1), (async () => {
    for (let i = 0; i < 20; i++) {
      store.clearCache(); const started = performance.now();
      const page = await store.listRavenTitleCards({pageSize: 72});
      assert.equal(page.titles.length, 72); assert.equal(page.pageInfo.total, 500);
      stats.push(performance.now() - started); await store.health();
    }
  })()]).catch(error => {failures.push(error.code || error.message);});
  assert.equal(failures.length, 0, failures.join(", "));
  const sorted = [...stats].sort((a, b) => a - b), p95 = sorted[Math.ceil(sorted.length * .95) - 1];
  assert.ok(p95 < 2000, `p95 ${p95} exceeded two seconds`);
  const [[count]] = await sql.query("SELECT COUNT(*) AS total FROM raven_chapters"); assert.equal(count.total, 40000);
  console.log(JSON.stringify({passed: true, titles: 500, chapters: count.total, concurrentCheckpointStreams: 2,
    coldReads: stats.length, p95Ms: Math.round(p95), maxMs: Math.round(Math.max(...stats)), failures: 0,
    completeAliasSearch: true, facetsPreserved: true, exactAliasResolution: true, readyReaderTargets: true}));
} catch (error) {
  console.error(error.message); process.exitCode = 1;
} finally {await sql.end();}
// The service store intentionally owns a long-lived pool; every fixture write is complete here.
process.exit(process.exitCode || 0);

/** @file Reader names stay human-readable without changing source or reading identities. */
import test from "node:test";
import assert from "node:assert/strict";
import {readerChapterLabel, readerSynopsis} from "../lib/readerChapterLabel.mjs";
import {withoutReaderSources} from "../lib/readerSourcePrivacy.mjs";

test("import timestamp suffixes are removed and zero is a real chapter", () => {
  assert.equal(readerChapterLabel({label: "Chapter 0 Last Read 2024-09-07T17:04:15.717343Z", chapterNumber: 0}), "Chapter 0");
  assert.equal(readerChapterLabel({chapterNumber: 0}), "Chapter 0");
  assert.equal(readerChapterLabel({label: "Ch. 12.5: A New Beginning", chapterNumber: "12.5"}), "Chapter 12.5 — A New Beginning");
  assert.equal(readerChapterLabel({label: "Episode 12 — 마지막 전투", chapterNumber: "12"}), "Chapter 12 — 마지막 전투");
  assert.equal(readerChapterLabel({label: "A New Beginning", chapterNumber: "12"}), "Chapter 12 — A New Beginning");
  assert.equal(readerChapterLabel({label: "Chapter 12 — Last Read", chapterNumber: "12"}), "Chapter 12 — Last Read");
  assert.equal(readerChapterLabel({label: "Chapter 12 Last Read Tomorrow", chapterNumber: "12"}), "Chapter 12 — Last Read Tomorrow");
});

test("specials, volume labels, conflicting numbers and named chapters remain meaningful", () => {
  for (const label of ["Prologue", "Epilogue", "Volume 2 — Chapter 12", "Extra: Summer", "Special 1", "Side Story — Reunion"]) {
    assert.equal(readerChapterLabel({label, chapterNumber: "12"}), label);
  }
  assert.equal(readerChapterLabel({label: "Chapter 13 — Source disagreement", chapterNumber: "12"}), "Chapter 13 — Source disagreement");
  assert.equal(readerChapterLabel({label: "最終話"}), "最終話");
  assert.equal(readerChapterLabel(), "Chapter");
});

test("reader summaries, paged chapters, reader sessions and progress share names without mutating evidence", () => {
  const chapter = {id: "stable-id", label: "Chapter 4 Last Read 2024-09-07T17:04:15.717343Z", chapterNumber: "4", pageCount: 26, readAt: "2025-01-01T00:00:00Z"};
  const source = {primaryChapter: chapter, latestChapter: chapter, chapters: [chapter], chapter, userState: {chapterLabel: chapter.label}};
  const before = structuredClone(source);
  const result = withoutReaderSources(source, "https://pax-kun.com");
  for (const row of [result.primaryChapter, result.latestChapter, result.chapters[0], result.chapter]) {
    assert.equal(row.label, "Chapter 4"); assert.equal(row.id, chapter.id); assert.equal(row.readAt, chapter.readAt);
  }
  assert.equal(result.userState.chapterLabel, "Chapter 4");
  assert.deepEqual(source, before);
});

test("synopsis formatting removes link directories while retaining actual prose", () => {
  const source = 'A hunter grows stronger. --- **Links:** - Official English Translation <Pocket Comics> https://example.org/title';
  assert.equal(readerSynopsis(source), "A hunter grows stronger.");
  assert.equal(readerSynopsis("**A hunter** meets a stranger.\n\nLinks:\n[Edition](https://example.org)"), "A hunter meets a stranger.");
  assert.equal(readerSynopsis("The links between their worlds are mysterious."), "The links between their worlds are mysterious.");
  const result = withoutReaderSources({summary: source}, "https://pax-kun.com");
  assert.equal(result.summary, "A hunter grows stronger.");
  assert.match(source, /Pocket Comics/);
});

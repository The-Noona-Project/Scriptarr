/** @file Chapter announcement counts, gaps, editions, and Discord budgets. */
import test from "node:test";
import assert from "node:assert/strict";
import {chapterAnnouncement} from "../lib/chapterAnnouncement.mjs";
import {buildReleaseCard} from "../lib/releaseCard.mjs";

const chapter = (number, id = number, label = `Chapter ${number}`) => ({id, chapterNumber: number, label, readerUrl: `https://pax-kun.com/reader/manga/t/${id}`});
const event = {kind: "chapters", titleName: "A Title", titleUrl: "https://pax-kun.com/title/manga/t", chapterCount: 35,
  sourceUrl: "https://weebcentral.com/series/private", libraryTypeLabel: "Manga"};

test("new chapter ranges exclude gaps and decimals, deduplicate IDs, and read the first new chapter", () => {
  const chapters = [chapter("20.5"), chapter("19"), ...[17, 16, 15, 14, 13, 12].map(n => chapter(String(n))), chapter("12")];
  const announcement = chapterAnnouncement(chapters);
  assert.equal(announcement.count, 8);
  assert.match(announcement.text, /\[12–17\].*\[19\].*\[20\.5\]/);
  assert.doesNotMatch(announcement.text, /12–19/);
  const card = buildReleaseCard({...event, chapters, readerUrl: "https://pax-kun.com/reader/manga/t/1"});
  assert.equal(card.content, "📖 8 new chapters ready");
  assert.equal(card.embeds[0].fields[0].value, "35 chapters");
  assert.equal(card.components[0].components[1].url, chapter("12").readerUrl);
  assert.doesNotMatch(JSON.stringify(card), /weebcentral|View source/);
});

test("new titles show actual available ranges while preserving artwork and controls", () => {
  const card = buildReleaseCard({...event, kind: "title", chapters: Array.from({length: 35}, (_, i) => chapter(String(i + 1))), artUrl: "attachment://cover.jpg", readerActionsEnabled: true, titleId: "t"});
  assert.match(card.content, /New title added.*35 chapters ready/);
  assert.match(card.embeds[0].fields.find(f => f.name === "Chapters available").value, /\[1–35\]/);
  assert.equal(card.embeds[0].image.url, "attachment://cover.jpg");
  assert.equal(card.components[0].components.at(-1).label, "Follow");
  assert.equal(card.embeds[0].fields.some(f => f.name === "Source"), false);
});

test("duplicate chapter numbers and specials retain distinct editions and never imply a continuous range", () => {
  const announcement = chapterAnnouncement([chapter("1", "a", "Chapter 1 (Edition A)"), chapter("1", "b", "Chapter 1 (Edition B)"), chapter("2"), chapter("", "extra", "Bonus [special]")]);
  assert.equal(announcement.count, 4);
  assert.match(announcement.text, /Edition A/); assert.match(announcement.text, /Edition B/);
  assert.match(announcement.text, /Bonus \\\[special\\\]/); assert.doesNotMatch(announcement.text, /1–2/);
});

test("overflow keeps exact counts, complete links, and a bounded field", () => {
  const announcement = chapterAnnouncement(Array.from({length: 300}, (_, i) => chapter(String(i * 2 + 1), "x".repeat(100) + i)));
  assert.equal(announcement.count, 300); assert.ok(announcement.text.length <= 1024);
  assert.match(announcement.text, /\+\d+ more — see the title page\.$/);
  assert.equal((announcement.text.match(/\]\(/g) || []).length, (announcement.text.match(/\)\s*(?:,|·|$)/g) || []).length);
  assert.equal(chapterAnnouncement([]).text, "");
});

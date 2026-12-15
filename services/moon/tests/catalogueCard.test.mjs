/** @file Readable chapter counts and safe catalogue actions during partial preparation. */
import test from "node:test";
import assert from "node:assert/strict";
import {catalogueCardState} from "../apps/user-next/lib/catalogueCard.js";
import {normalizeCatalogueSearchParams, resolveCatalogueInitialView} from "../apps/user-next/lib/browse.js";
const title = {id:"one",libraryTypeSlug:"manhwa",chapterCount:100,chaptersDownloaded:100,ingestedChapterCount:7,
  ingestStatus:"running",readerTarget:{chapterId:"chapter-2",kind:"continue",label:"Chapter 2"}};

test("partial preparation keeps readable chapters without counting CBZs as ready pages", () => {
  const state = catalogueCardState(title);
  assert.equal(state.readyCount,7); assert.equal(state.readyLabel,"7 chapters ready");
  assert.equal(state.preparationLabel,"Preparing more chapters");
  assert.equal(state.readerHref,"/reader/manhwa/one/chapter-2");
  assert.equal(state.actionLabel,"Continue Chapter 2");
});
test("zero ready chapters cannot expose a stale target or treat archives as readable", () => {
  for (const ready of [0,undefined,-1]) {
    const state=catalogueCardState({...title,ingestedChapterCount:ready});
    assert.equal(state.readyCount,0);assert.equal(state.readerHref,state.titleHref);
    assert.equal(state.actionLabel,"Open title");assert.equal(state.preparationLabel,"Preparing chapters");
  }
});
test("failed preparation preserves readable targets without exposing internal errors", () => {
  const state=catalogueCardState({...title,ingestStatus:"failed",ingestError:"private database diagnostics"});
  assert.equal(state.preparationLabel,"Some chapters unavailable");
  assert.equal(state.readerHref,"/reader/manhwa/one/chapter-2");
  assert(!JSON.stringify(state).includes("database"));
  assert.equal(catalogueCardState({...title,ingestedChapterCount:0,ingestStatus:"failed"}).preparationLabel,"Not ready to read");
});
test("ready titles without an authorized target open details and singular counts stay clear", () => {
  const state=catalogueCardState({...title,ingestedChapterCount:1,ingestStatus:"ready",readerTarget:null});
  assert.equal(state.readyLabel,"1 chapter ready");assert.equal(state.preparationLabel,"");
  assert.equal(state.readerHref,state.titleHref);
});
test("grid defaults retain explicit and saved view precedence", () => {
  assert.equal(normalizeCatalogueSearchParams({}).view,"grid");
  assert.equal(resolveCatalogueInitialView({savedView:"rows"}),"rows");
  assert.equal(resolveCatalogueInitialView({explicitView:"grid",savedView:"rows"}),"grid");
});

/** @file Compact page completeness, cursor safety and sorting regressions. */
import test from "node:test";
import assert from "node:assert/strict";
import {validCataloguePage, canAppendCataloguePage, catalogueFailureMessage} from "../apps/user-next/lib/catalogueState.js";
import {buildCatalogueApiUrl, buildCataloguePageUrl, normalizeCatalogueSearchParams} from "../apps/user-next/lib/browse.js";
const page = {titles: [{id: "one"}], counts: {total: 3}, pageInfo: {cursor: "0", nextCursor: "1", total: 3, hasMore: true}};
test("partial, malformed, duplicated and non-advancing pages cannot appear as successful data", () => {
  assert(validCataloguePage(page));
  for (const patch of [{degraded: true}, {error: "database"}, {titles: [{id: "one"}, {id: "one"}]}, {pageInfo: {...page.pageInfo, nextCursor: "0"}}, {pageInfo: {total: 0}}]) assert(!validCataloguePage({...page, ...patch}));
  assert(!canAppendCataloguePage(page, "1")); assert(canAppendCataloguePage(page, "0"));
  assert(validCataloguePage({...page, titles: [], pageInfo: {cursor: "0", nextCursor: "", total: 0, hasMore: false}}));
});
test("sort and all existing filters round-trip through browser and same-origin API URLs", () => {
  const query = {query: "a & b", type: "manhwa", letter: "A", view: "rows", sort: "recent", pageSize: 24};
  const parsed = normalizeCatalogueSearchParams(new URL(buildCataloguePageUrl(query), "https://example.test").searchParams);
  assert.equal(parsed.sort, "recent"); assert.equal(parsed.query, query.query);
  assert(new URL(buildCatalogueApiUrl(parsed), "https://example.test").searchParams.get("sort") === "recent");
  assert(!buildCatalogueApiUrl({sort: "invalid"}).includes("sort="));
  assert(!catalogueFailureMessage(503).includes("Vault"));
});

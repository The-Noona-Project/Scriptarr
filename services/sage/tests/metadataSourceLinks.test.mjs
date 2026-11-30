/** @file Redacted search choices retain server-owned intake origins across restarts. */
import test from "node:test";
import assert from "node:assert/strict";
import {createMetadataSourceLinks} from "../lib/metadataSourceLinks.mjs";
import {withoutReaderSources} from "../lib/readerSourcePrivacy.mjs";

test("a reader's redacted metadata choice recovers its exact server origin after restart and detail failure", async () => {
  const settings = new Map(), vault = {async getSetting(key) {return settings.get(key);}, async setSetting(key, value) {settings.set(key, {value: structuredClone(value)});}};
  const row = {provider: "mangadex", providerSeriesId: "edition-1", title: "Title", url: "https://mangadex.org/title/edition-1"};
  await createMetadataSourceLinks(vault).remember([row]);
  const reader = withoutReaderSources(row, "https://pax-kun.com"); assert.equal(reader.url, undefined);
  assert.equal((await createMetadataSourceLinks(vault).restore(reader)).url, row.url);
  assert.equal((await createMetadataSourceLinks(vault).restore({...reader, providerSeriesId: "edition-2"})).url, undefined);
  const origins = createMetadataSourceLinks(vault);
  await Promise.all([origins.remember([{...row, providerSeriesId: "edition-2"}]), origins.remember([{...row, provider: "anilist"}])]);
  assert.equal(Object.keys(settings.get("sage.metadata-source-links").value).length, 3);
  await origins.remember([{...row, providerSeriesId: "bad", url: "javascript:alert(1)"}]);
  assert.equal((await origins.restore({...reader, providerSeriesId: "bad"})).url, undefined);
});

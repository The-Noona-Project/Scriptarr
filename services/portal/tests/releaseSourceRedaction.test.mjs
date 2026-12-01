/** @file Historical edits retain covers, controls and message identities without mentions. */
import test from "node:test";
import assert from "node:assert/strict";
import {releaseSourceRedaction, releaseArtworkBinding} from "../lib/releaseSourceRedaction.mjs";

test("source-only edit preserves artwork and every unrelated field without resetting attachments or controls", () => {
  const message = {id: "12", content: "<@&42> New title", attachments: [{id: "31", filename: "cover.jpg"}], components: [{type: 1}],
    embeds: [{title: "Title", image: {url: "https://cdn.discordapp.com/cover.jpg", width: 512, height: 700},
      fields: [{name: "Author", value: "Azu"}, {name: "Source", value: "[View source](https://weebcentral.com/series/a)"}, {name: "Alerts", value: "Roles"}]}]};
  const copy = structuredClone(message), patch = releaseSourceRedaction(message, "https://pax-kun.com");
  assert.equal(patch.content, undefined); assert.equal(patch.attachments, undefined); assert.equal(patch.components, undefined);
  assert.deepEqual(patch.embeds[0].image, message.embeds[0].image);
  assert.deepEqual(patch.embeds[0].fields.map(f => f.name), ["Author", "Alerts"]);
  assert.deepEqual(patch.allowed_mentions, {parse: [], roles: [], users: [], replied_user: false});
  assert.deepEqual(message, copy);
  assert.equal(releaseSourceRedaction({...message, embeds: patch.embeds}, "https://pax-kun.com"), null);
});

test("embedded source links are removed while first-party chapter links and message controls remain", () => {
  const message = {content: "A synopsis https://provider.example/source", embeds: [{description: "[Edition](https://provider.example/title) [Chapter 12](https://pax-kun.com/reader/manga/t/c12)"}]};
  const patch = releaseSourceRedaction(message, "https://pax-kun.com");
  assert.doesNotMatch(JSON.stringify(patch), /provider.example/);
  assert.match(patch.embeds[0].description, /Edition \[Chapter 12\]\(https:\/\/pax-kun.com/);
  assert.equal(patch.components, undefined);
});

test("source edits bind retained cover attachments instead of creating a separate visible image", () => {
  const url = "https://cdn.discordapp.com/attachments/11/22/cover.jpg";
  const message = {attachments: [{id: "22", filename: "cover.jpg", url: url + "?signature=one"}],
    embeds: [{image: {url: url + "?signature=two", width: 512}, fields: [{name: "Source", value: "private"}]}]};
  const patch = releaseSourceRedaction(message, "https://pax-kun.com");
  assert.equal(patch.embeds[0].image.url, "attachment://cover.jpg");
  assert.deepEqual(patch.attachments, [{id: "22", filename: "cover.jpg"}]);
  assert.equal(patch.files, undefined); assert.equal(patch.components, undefined);
  assert.equal(releaseArtworkBinding({...message, attachments: []}), null);
});

/** @file Historical edits retain covers, controls and message identities without mentions. */
import test from "node:test";
import assert from "node:assert/strict";
import {releaseSourceRedaction} from "../lib/releaseSourceRedaction.mjs";

test("source-only edit preserves artwork and every unrelated field without resetting attachments or controls", () => {
  const message = {id: "12", content: "<@&42> New title", attachments: [{id: "31", filename: "cover.jpg"}], components: [{type: 1}],
    embeds: [{title: "Title", image: {url: "https://cdn.discordapp.com/cover.jpg", width: 512, height: 700},
      fields: [{name: "Author", value: "Azu"}, {name: "Source", value: "[View source](https://weebcentral.com/series/a)"}, {name: "Alerts", value: "Roles"}]}]};
  const copy = structuredClone(message), patch = releaseSourceRedaction(message);
  assert.equal(patch.content, undefined); assert.equal(patch.attachments, undefined); assert.equal(patch.components, undefined);
  assert.deepEqual(patch.embeds[0].image, message.embeds[0].image);
  assert.deepEqual(patch.embeds[0].fields.map(f => f.name), ["Author", "Alerts"]);
  assert.deepEqual(patch.allowed_mentions, {parse: [], roles: [], users: [], replied_user: false});
  assert.deepEqual(message, copy);
  assert.equal(releaseSourceRedaction({...message, embeds: patch.embeds}), null);
});

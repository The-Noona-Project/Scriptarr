/** @file Reader help must reach Discord's actual guild command registration. */
import test from "node:test";
import assert from "node:assert/strict";
import {createPortalCommands} from "../lib/discord/commands/index.mjs";
import {extractGuildDefinitions, extractGlobalDefinitions} from "../lib/discord/commandCatalog.mjs";
import {createRoleManager} from "../lib/discord/roleManager.mjs";

test("reader help is registered in guild scope without a role gate and replies privately", async () => {
  const settings = {guildId: "guild", commands: {help: {enabled: true, roleId: "staff"}}, notifications: {notificationRoleChannelId: "roles"}};
  const commands = createPortalCommands({sage: {}, publicBaseUrl: "https://reader.example", getSettings: () => settings});
  assert.ok(extractGuildDefinitions(commands, settings).some(c => c.name === "help"));
  assert.ok(!extractGlobalDefinitions(commands, settings).some(c => c.name === "help"));
  const calls = [], interaction = {guildId: "guild", user: {id: "reader"}, member: {roles: {cache: new Set()}}, reply: async payload => calls.push(payload)};
  assert.equal(createRoleManager({getSettings: () => settings}).checkAccess(interaction, "help", commands.get("help")).allowed, true);
  await commands.get("help").execute(interaction);
  assert.equal(calls[0].flags, 64);
  const buttons = calls[0].components.flatMap(row => row.components);
  assert.ok(buttons.some(b => b.url === "https://reader.example/following"));
  assert.ok(buttons.some(b => b.custom_id === "reader-help:test-dm"));
  assert.ok(buttons.some(b => b.custom_id === "reader-help:retry-dm"));
});

/** @file Delayed broker settings must upgrade the connected gateway's member intent. */
import test from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {createPortalRuntime} from "../lib/portalRuntime.mjs";

for (const warning of [false, true]) test(`settings recovery enables member events with transient warning=${warning}`, async () => {
  let available = false; const clients = [];
  const runtime = createPortalRuntime({
    config: {publicBaseUrl: "https://reader.example", discordToken: "fixture", discordClientId: "bot", discordDefaults: {onboarding: {}},
      settingsRecoveryInitialDelayMs: 10, settingsRecoveryMaxDelayMs: 10, settingsRecoveryMaxAttempts: 3},
    sage: {getDiscordSettings: async () => available
      ? {ok: true, payload: {guildId: "guild", onboarding: {autoReaderRoleEnabled: true, readerRoleId: "readers", readerRoleEnabledAt: new Date().toISOString(), channelId: "welcome"}}}
      : {ok: false, status: 503}, listFollowNotifications: async () => ({ok: true, payload: {notifications: []}})},
    logger: {info() {}, warn() {}, error() {}},
    clientFactory: async options => {
      const client = new EventEmitter(); client.options = options; client.user = {id: "bot"};
      client.application = {commands: {set: async definitions => definitions}};
      client.guilds = {fetch: async () => ({members: {list: async () => new Map()}})};
      client.login = async () => queueMicrotask(() => client.emit("ready", client));
      client.destroy = () => {client.destroyed = true;};
      clients.push(client); return client;
    }
  });
  try {
    await runtime.start(); assert.equal(runtime.getState().guildMemberEventsEnabled, false);
    if (warning) {clients[0].emit("shardError", new Error("Transient socket interruption"), 0); assert.match(runtime.getState().warning, /Transient/);}
    available = true;
    const deadline = Date.now() + 3000;
    while (!runtime.getState().guildMemberEventsEnabled && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(runtime.getState().guildMemberEventsEnabled, true);
    assert.equal(clients.length, 2); assert.equal(clients[0].destroyed, true);
    assert.ok(clients[1].options.intents.includes("GuildMembers"));
    await runtime.refreshSettings(); assert.equal(clients.length, 2);
  } finally {await runtime.stop();}
});

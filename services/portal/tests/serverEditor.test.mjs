/** @file Verify Discord write boundaries against a fake guild. */
import test from "node:test";
import assert from "node:assert/strict";
import {editServer} from "../lib/discord/serverEditor.mjs";

function fixture() {
  const calls = [];
  const perms = {has: () => true, bitfield: 10n};
  const role = {id: "r", name: "Members", editable: false, managed: true, permissions: perms};
  const channel = {
    id: "c",
    type: 0,
    name: "chat",
    parentId: null,
    rawPosition: 1,
    permissionOverwrites: {cache: new Map()},
    permissionsFor: () => perms,
    setName: (name) => {
      calls.push(name);
      channel.name = name;
    },
  };
  const collection = (x) => ({
    cache: new Map([[x.id, x]]),
    async fetch() {
      return this.cache;
    },
  });
  return {
    calls,
    channel,
    guild: {
      id: "g",
      channels: collection(channel),
      roles: collection(role),
      members: {
        me: {permissions: perms},
        async fetchMe() {
          return this.me;
        },
      },
    },
  };
}

test("preview binds the specific guild and exact operation, and rejects stale replays", async () => {
  const {guild, calls} = fixture();
  const {revision} = await editServer(guild, {phase: "read"});
  const body = {revision, requestId: "test-1234", op: "rename", id: "c", name: "general"};
  const {token} = await editServer(guild, {...body, phase: "preview"});
  assert.deepEqual(calls, []);
  await assert.rejects(editServer(guild, {...body, phase: "apply", name: "different", token}), /Preview/);
  const change = {...body, phase: "apply", token};
  await editServer(guild, change);
  await assert.rejects(editServer(guild, change), /Server changed/);
  assert.deepEqual(calls, ["general"]);
});

test("unsupported changes and protected roles cannot be previewed", async () => {
  const {guild, calls} = fixture();
  const {revision} = await editServer(guild, {phase: "read"});
  for (const op of ["delete", "renameRole", "access", "rolePermission"]) {
    await assert.rejects(
      editServer(guild, {
        id: "c",
        roleId: "r",
        phase: "preview",
        op,
        revision,
        name: "test",
        field: "Administrator",
        value: true,
      }),
    );
  }
  assert.deepEqual(calls, []);
});

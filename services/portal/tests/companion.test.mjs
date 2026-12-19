import test from "node:test";
import assert from "node:assert/strict";
import {createCompanion} from "../lib/discord/companion.mjs";

const fixture = () => {
  const config = {
    mode: "staff",
    staffId: "staff",
    statusId: "private",
    chatId: "readers",
    clubId: "club",
    club: true,
  };
  const channel = {
    id: "private",
    permissionsFor: () => ({has: () => true}),
    send: async () => {
      throw Error("unexpected publication");
    },
  };
  const g = {
    id: "g",
    roles: {fetch: async () => new Map([["everyone", {id: "everyone"}]])},
    channels: {fetch: async () => channel},
    members: {fetch: async () => ({id: "reader", roles: {cache: new Map([["reader-role", {}]])}})},
  };
  const client = {user: {id: "bot"}, isReady: () => true, guilds: {fetch: async () => g}};
  const calls = [];
  const sage = {
    companion: async (body) => {
      calls.push(body);
      return {
        ok: true,
        payload:
          body.action === "state"
            ? {settings: {...config}, posts: {}, draft: {id: "1", message: "pick"}}
            : {reply: "Confirmed."},
      };
    },
  };
  const c = createCompanion({
    sage,
    getClient: () => client,
    getSettings: () => ({guildId: "g", appa: {adminMentionChannelIds: ["private"]}}),
  });
  return {c, calls, config, channel};
};
test("staff pilot does not activate Reader chat or publish a preview to an exposed room", async () => {
  const {c, calls} = fixture();
  await c.refresh();
  await c.refresh();
  assert.ok(c.policy({channelId: "staff"}));
  assert.ok(!c.active({channelId: "readers"}));
  assert.equal(calls[1].verified, false);
  assert.equal(calls.length, 2);
  assert.equal(await c.dm({author: {id: "reader"}, content: "hello"}), false);
});
test("controls check the author and send a fresh member snapshot to the broker", async () => {
  const {c, calls} = fixture();
  const replies = [];
  const i = {
    guildId: "g",
    channelId: "readers",
    customId: "companion:confirm:123",
    user: {id: "reader"},
    message: {author: {id: "bot"}, edit: async (v) => replies.push(v)},
    deferReply: async (o) => {
      assert.equal(o.flags, 64);
      i.deferred = true;
    },
    editReply: async (o) => replies.push(o),
  };
  await c.handle(i);
  assert.equal(replies[0].content, "Confirmed.");
  assert.deepEqual(replies[1].components, []);
  assert.deepEqual(calls[0].user.roleIds, ["reader-role"]);
  i.message.author.id = "fake";
  await c.handle(i);
  assert.equal(calls.length, 1);
});

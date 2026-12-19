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
    getSettings: () => ({guildId: "g", appa: {adminMentionChannelIds: ["private"]}, noonaChat: {readerRoleIds: ["reader-role"]}}),
  });
  return {c, calls, config, channel, sage, g};
};
test("completion notices only go privately to the refreshed member after a successful claim",async()=>{
  const {c,g,sage}=fixture();
  const sent=[];
  g.members.fetch=async({user,force})=>({id:user,roles:{cache:new Map()},send:async msg=>sent.push([user,force,msg])});
  sage.companion=async body=>({ok:true,payload:body.action==="state"
    ? {settings:{mode:"readers"},posts:{},notices:[{id:"a",user:"reader"},{id:"b",user:"other"}]}
    : body.user.discordUserId==="reader" ? {title:"Sky",number:0} : {}});
  await c.refresh();
  assert.equal(sent.length,1);
  assert.deepEqual(sent[0].slice(0,2),["reader",true]);
  assert.match(sent[0][2].content,/Sky.*Chapter 0/);
  assert.deepEqual(sent[0][2].allowedMentions.parse,[]);
});
test("Reader shelf only invites votes when choices and buttons exist", async () => {
  const {c, config, channel, sage} = fixture();
  config.mode = "readers";
  config.statusId = "";
  channel.id = config.clubId;
  channel.permissionsFor = role => ({has: () => role === "reader-role"});
  channel.permissionOverwrites = {cache: new Map()};
  const edits = [];
  channel.messages = {fetch: async () => ({author: {id: "bot"}, edit: async payload => edits.push(payload)})};
  const state = {settings:config, queue:[{title:"Sky"}], finished:[], posts:{shelf:"1"}, choices:[]};
  sage.companion = async () => ({ok:true, payload:state});
  await c.refresh();
  assert.ok(c.active({channelId: "readers"}));
  assert.match(edits[0].content, /Voting will open/);
  assert.doesNotMatch(edits[0].content, /Vote for my next pick/);
  assert.deepEqual(edits[0].components, []);
  state.choices.push({id:"sky",title:"Sky",votes:0});
  await c.refresh();
  assert.match(edits[1].content, /Vote for my next pick/);
  assert.equal(edits[1].components[0].components[0].label,"Sky · 0");
});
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

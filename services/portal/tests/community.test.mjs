/** @file Check the split-bot boundary before any Discord or ledger actions. */
import test from "node:test";
import assert from "node:assert/strict";
import {createRoleManager} from "../lib/discord/roleManager.mjs";
import {createCommunity} from "../lib/discord/community.mjs";
test("the Reader confirmation points back to the role buttons above the private reply", async () => {
  const policy={guild:"guild",panel:"panel",reader:"reader",rules:"v1",channels:{roles:"roles"}};
  const cache=new Set();
  const member={roles:{cache,add:async id=>cache.add(id)}};
  const guild={members:{list:async()=>new Map(),fetch:async()=>member},
    roles:{fetch:async()=>({editable:true,permissions:{has:()=>false}})}};
  const instance=createCommunity({getClient:()=>({guilds:{fetch:async()=>guild}}),sage:{
    community:async op=>({ok:true,payload:op==="config"?{enabled:true,policy}:{jobs:[]}})}});
  await instance.start();
  try {
    let reply;
    await instance.handle({customId:"community:accept",guildId:"guild",channelId:"roles",message:{id:"panel"},
      user:{id:"member"},deferReply:async()=>{},editReply:async text=>{reply=text;}});
    assert.deepEqual([...cache],["reader"]);
    assert.match(reply,/buttons above/i);
  } finally {instance.stop();}
});
test("members opt into individual games or toggle the three game alerts together without changing Reader", async () => {
  const roles = {summary:"summary-id", cover:"cover-id", choice:"choice-id", manga:"manga-id"};
  const policy = {guild:"guild", panel:"panel", channels:{roles:"roles"}, roles, reader:"reader"};
  const cache = new Set(["reader", roles.manga]);
  const member = {roles:{cache, add: async id => cache.add(id), remove: async id => cache.delete(id)}};
  const guild = {members:{list:async()=>new Map(), fetch:async()=>member},
    roles:{fetch:async()=>({editable:true, permissions:{bitfield:0n}})}};
  const instance = createCommunity({getClient:()=>({guilds:{fetch:async()=>guild}}),sage:{
    community:async op=>({ok:true,payload:op==="config"?{enabled:true,policy}:{eligible:true,jobs:[]}})}});
  const click = key=>instance.handle({customId:"community:"+key,guildId:"guild",channelId:"roles",message:{id:"panel"},
    user:{id:"user"},deferReply:async()=>{},editReply:async()=>{}});
  await instance.start();
  try {
    await click("cover");
    assert.deepEqual([...cache],["reader",roles.manga,roles.cover]);
    await click("games");
    assert.deepEqual(cache,new Set(["reader",roles.manga,roles.cover,roles.summary,roles.choice]));
    await click("games");
    assert.deepEqual([...cache],["reader",roles.manga]);
  } finally {instance.stop();}
});
test("Appa admits Helpers for suggestions without enabling strike decisions",()=>{
  const gate=createRoleManager({staffOnly:true,getSettings:()=>({guildId:"guild",appa:{adminRoleIds:["mod"],moderation:{staffRoleIds:["helper","mod"]}}})});
  const check=(role,action,guildId="guild")=>gate.checkAccess({user:{id:"someone"},guildId,member:{roles:[role]},options:{getSubcommand:()=>action}},"strike").allowed;
  assert.equal(check("helper","flag"),true);
  assert.equal(check("reader","flag"),false);
  assert.equal(check("helper","flag","elsewhere"),false);
  for(const action of ["issue","revoke","approve","history","pending"]){
    assert.equal(check("helper",action),false);
    assert.equal(check("mod",action),true);
  }
});
test("role panel rejects stale or copied buttons before granting roles",async()=>{
  const instance=createCommunity({getClient:()=>({guilds:{}}),sage:{community:async()=>({ok:true,payload:{enabled:true,policy:{guild:"1",panel:"3",channels:{roles:"2"}}}})}});
  await instance.start();
  try{
    let status;
    await instance.handle({customId:"community:accept",guildId:"1",channelId:"2",message:{id:"4"},user:{id:"5"},deferReply:async()=>{},editReply:async text=>{status=text;}});
    assert.match(status,/current panel/);
  }finally{instance.stop();}
});

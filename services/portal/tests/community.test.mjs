/** @file Check the split-bot boundary before any Discord or ledger actions. */
import test from "node:test";
import assert from "node:assert/strict";
import {createRoleManager} from "../lib/discord/roleManager.mjs";
import {createCommunity} from "../lib/discord/community.mjs";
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

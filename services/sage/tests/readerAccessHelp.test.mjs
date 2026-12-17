/** @file Test access help for the current community policy. */
import test from "node:test";
import assert from "node:assert/strict";
import {readerDecision,inviteUrl,publicHelp,invitePatch} from "../lib/readerAccessHelp.mjs";
import {normalizePortalDiscordSettings} from "../lib/portalDiscordSettings.mjs";
const guild="1042600881905999893";
const state=()=>({enabled:true,syncedAt:1000000,bans:{},members:{user:{}},accepted:{},
  policy:{guild,owner:"owner",existing:["user"],deadline:2000000,rules:"v2",
    channels:{rules:"1582902994645815449",roles:"1576854785586626641",review:"1111111111111111111"}}});
test("only safe Discord destinations for this community are public",()=>{
  const s=state(),settings=normalizePortalDiscordSettings({guildId:guild});
  assert.deepEqual(publicHelp(s,settings),{enabled:true,inviteUrl:"https://discord.gg/HMYHT8KD5v",
    rulesUrl:"https://discord.com/channels/"+guild+"/1582902994645815449",
    rolesUrl:"https://discord.com/channels/"+guild+"/1576854785586626641"});
  assert.equal(invitePatch({},settings),settings.inviteUrl);
  assert.equal(invitePatch({guildId:"other"},settings),"");
  assert.equal(invitePatch({inviteUrl:"https://other.test"},settings),null);
  assert.equal(publicHelp(s,{guildId:"different",inviteUrl:"https://discord.gg/another"}).inviteUrl,"");
  assert.deepEqual(publicHelp({enabled:false},settings),{enabled:false});
  assert.equal(inviteUrl("https://discord.com/invite/aB_9-5"),"https://discord.com/invite/aB_9-5");
  for(const url of ["https://discord.gg.evil.test/join","javascript:bad","https://discord.gg/abc?x=1","https://discord.gg@evil.test/invite/abc","http://discord.gg/abc"])assert.equal(inviteUrl(url,guild),"");
});
test("reasons distinguish stale sync, missing membership, receipt, role, grace and bans",()=>{
  const s=state(),now=s.syncedAt;
  assert.equal(readerDecision(s,"absent",now).reason,"join");
  assert.equal(readerDecision(s,"user",now).reason,"rules");
  s.members.user.reader=true;
  assert.equal(readerDecision(s,"user",now).graceUntil,s.policy.deadline);
  s.syncedAt=s.policy.deadline;
  assert.equal(readerDecision(s,"user",s.policy.deadline).reason,"rules");
  s.accepted.user={version:"v2"};
  assert.deepEqual(readerDecision(s,"user",s.syncedAt),{access:"allowed"});
  s.members.user.reader=false;
  assert.equal(readerDecision(s,"user",s.syncedAt).reason,"role");
  assert.equal(readerDecision(s,"absent",s.syncedAt+900001).reason,"sync");
  s.members.user.staff=true;
  assert.deepEqual(readerDecision(s,"user",s.syncedAt+900001),{access:"allowed"});
  s.bans.user={active:true};
  assert.deepEqual(readerDecision(s,"user",s.syncedAt+900001),{access:"banned"});
});

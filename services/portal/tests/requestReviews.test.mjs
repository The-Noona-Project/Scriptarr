/** @file Verify public request privacy and ambiguous send recovery. */
import assert from "node:assert/strict";
import test from "node:test";
import {deliverRequest,requestMessage} from "../lib/discord/requestReviews.mjs";
const base="https://example.org",r={id:"77",revision:1,title:"Test",type:"Manga",status:"pending",pending:true,exact:true,notes:"secret",requester:"private"};
test("review controls carry a revision, public posts exclude private content and switch to reading links",()=>{
  const staff=requestMessage(r,"staff",base);
  assert.equal(staff.components[0].components[0].custom_id,"review:approve:77:1");
  assert.equal(staff.components[0].components[2].url,base+"/admin/requests?request=77");
  const publicMessage=requestMessage({...r,pending:false,status:"queued"},"public",base);
  assert.doesNotMatch(JSON.stringify(publicMessage),/secret|private|approve|deny/);
  assert.equal(publicMessage.components[0].components[0].custom_id,"review:track:77");
  const ready=requestMessage({...r,status:"completed",pending:false,path:"/title/manga/id",chapter:"1"},"public",base);
  assert.equal(ready.components[0].components[1].url,base+"/reader/manga/id/1");
});
test("recover a lost receipt from history, then suppress unchanged deliveries",async()=>{
  let sends=0,edits=0,msg;
  const ledger={revision:1,cards:{}}, client={user:{id:"bot"}};
  const channel={id:"room",send:async body=>{
    sends++;assert.ok(body.nonce.length<=25 && body.enforceNonce);
    msg={id:"1",author:client.user,embeds:body.embeds,edit:async()=>edits++};
    throw Error("connection lost");
  },messages:{fetch:async()=>[msg]}};
  const call=async(_,b)=>{ledger.cards["staff-77"]={...b,started:Date.now()};return {revision:b.revision+1};};
  const send=()=>deliverRequest({r,base,kind:"staff",channel,client,state:{guild:"g",ledger},call});
  await assert.rejects(send());await send();await send();assert.equal(sends,1);assert.equal(edits,1);
});

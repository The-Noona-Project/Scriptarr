/** @file Revision-fenced guild membership, rule receipts and staff decisions. */
import {createHash} from "node:crypto";
const KEY = "portal.community";
const day = 86400000;
const caches = new WeakMap();
const hash = value => createHash("sha256").update(value).digest("hex").slice(0,20);
const reject = (msg,status=409) => { throw Object.assign(new Error(msg),{status}); };
const snow = id => /^\d{16,20}$/.test(id);
const clean = (value,max=400) => String(value||"").trim().replace(/\s+/g," ").slice(0,max);
const fetchState = async v => (await v.getSetting(KEY))?.value || {};
/** Share one short read across simultaneous page, cover and session requests. */
export async function communityState(v) {
  if (!v.getSetting) return {};
  const cached = caches.get(v);
  if (cached?.until > Date.now()) return cached.promise;
  const entry = {until:Date.now()+3000,promise:fetchState(v)};
  caches.set(v,entry);
  try {return await entry.promise;} catch(e){caches.delete(v);throw e;}
}
/** Staff exemptions never override an active ban. */
export function access(state,id,now=Date.now()) {
  if (!state.enabled) return "allowed";
  if (state.bans[id]?.active) return "banned";
  const member = state.members[id];
  if (id===state.policy.owner || member?.staff) return "allowed";
  if (!member?.reader || now-state.syncedAt > 15*60000) return "reader";
  const grace = state.policy.existing.includes(id) && now<state.policy.deadline;
  return grace || state.accepted[id]?.version===state.policy.rules ? "allowed" : "reader";
}
/** Check personal sessions without granting appeal-only access elsewhere. */
export async function allowed(v,id) {return access(await communityState(v),id)==="allowed";}
const active = (s,id,now) => s.strikes.filter(x=>x.target===id && x.confirmed && !x.revoked && x.expires>now);
const enqueue = (s,type,target,key,data={}) => {
  const id=hash(type+":"+target+":"+key);
  s.jobs[id] ||= {id,type,target,...data};
};
const tasks = s=>Object.values(s.jobs).filter(x=>!x.done)
  .sort((a,b)=>Number(["expire","remind"].includes(a.type))-Number(["expire","remind"].includes(b.type))).slice(0,20);
const view = (s,id,now)=>({access:access(s,id,now),rolesUrl:"https://discord.com/channels/"+s.policy.guild+"/"+s.policy.channels.roles,
  strikes:active(s,id,now).map(({id,rule,reason,expires})=>({id,rule,reason,expires})),appeal:s.appeals[id]?.status||null});
/** Pure reducer. A conflicted transition never sends a message or invokes a ban. */
export function transition(s,op,b,now=Date.now()) {
  const p=s.policy;
  if (!s.enabled) return {enabled:false};
  const actor=b.actor, target=b.target, member=s.members[actor];
  const admin=actor===p.owner || member?.admin;
  const mod=admin || member?.mod;
  if (op==="status") return view(s,actor,now);
  if (op==="config") return {enabled:true,policy:p,jobs:tasks(s)};
  if (op==="sync") {
    if (!b.members || !b.members[p.owner]?.admin || Object.keys(b.members).length<Object.keys(s.members).length*0.8)
      reject("Incomplete member snapshot.");
    s.members=b.members;
    s.syncedAt=now;
    for(const id of p.existing){
      const m=s.members[id];
      if(!m?.reader||m.staff||s.accepted[id]?.version===p.rules) continue;
      const remaining=p.deadline-now;
      if(remaining<=0) enqueue(s,"expire",id,p.rules);
      else if(remaining<=7*day) enqueue(s,"remind",id,p.rules+(remaining<=day?"last":"week"),{deadline:p.deadline});
    }
    return {jobs:tasks(s)};
  }
  if(op==="ack"){
    const job=s.jobs[b.id];
    if(!job || job.done) return {ok:true};
    job.done=now;job.result=clean(b.result,80);
    if(job.type==="expire" && b.result==="removed" && s.members[job.target] && s.accepted[job.target]?.version!==p.rules) s.members[job.target].reader=false;
    if(job.type==="unban" && b.result==="lifted") {
      s.bans[job.target].active=false;
      s.appeals[job.target].status="approved";
      delete s.accepted[job.target];
      delete s.members[job.target];
    }
    return {ok:true};
  }
  if(!snow(actor)) reject("Invalid member.",400);
  if(op==="appeal") {
    if(!s.bans[actor]?.active && !active(s,actor,now).length) reject("No active decision to appeal.");
    if(s.appeals[actor]?.status==="pending") return view(s,actor,now);
    if(s.appeals[actor]?.status==="lifting" || clean(b.reason,1000).length<10) reject("Please explain your appeal.",400);
    const id=hash(actor+":"+now);
    s.appeals[actor]={id,status:"pending",at:now,reason:clean(b.reason,1000)};
    enqueue(s,"audit",actor,id,{text:"Appeal awaiting admin review · "+id});
    return view(s,actor,now);
  }
  if(!member || s.bans[actor]?.active || now-s.syncedAt>120000) reject("Refresh membership and try again.",403);
  if(op==="accept") {
    if(b.rules!==p.rules) reject("Please open the latest rules.");
    if(s.accepted[actor]?.version!==p.rules) s.accepted[actor]={at:now,version:p.rules};
    return {accepted:true};
  }
  if(op==="eligible") return {eligible:access(s,actor,now)==="allowed",accepted:s.accepted[actor]?.version===p.rules,staff:member.staff};
  if(op==="flag" && member.staff && snow(target) && snow(b.evidence) && clean(b.reason)){
    enqueue(s,"audit",target,"flag"+b.evidence,{text:"Review suggested by "+actor+" · message "+b.evidence+" · "+clean(b.reason)+" · Review with /strike issue. No strike has been applied."});
    return {status:"Sent for moderator review"};
  }
  if(!mod) reject("Moderator or administrator required.",403);
  if(op==="pending") return {pending:s.strikes.filter(x=>!x.confirmed&&!x.revoked&&x.created+day>now),
    appeals:admin?Object.entries(s.appeals).filter(([,a])=>a.status==="pending"):[]};
  if(op==="history" && snow(target)) return {history:s.strikes.filter(x=>x.target===target).slice(-10)};
  if(op==="review"){
    const appeal=s.appeals[target];
    if(!admin || !appeal || appeal.status!=="pending" || appeal.id!==b.id || actor===target) reject("Administrator and current appeal required.",403);
    appeal.by=actor;appeal.resolved=now;appeal.status=b.approve?"approved":"declined";
    if(b.approve) {
      for(const x of s.strikes.filter(x=>x.target===target&&!x.revoked&&(!x.confirmed||x.expires>now))) {
        x.revoked=now;x.revokedBy=actor;x.revocation="Appeal approved";
      }
      if(s.bans[target]?.active){
        if(tasksOutstanding(s,target)) reject("Enforcement still pending. Try again shortly.");
        appeal.status="lifting";enqueue(s,"unban",target,b.id);
      }
    }
    enqueue(s,"audit",target,b.id+"review",{text:"Appeal "+appeal.status+" by "+actor});
    return {status:appeal.status};
  }
  let x=s.strikes.find(a=>a.id===b.id);
  if(op==="revoke" && x && !x.revoked && actor!==x.target && clean(b.reason)){
    x.revoked=now;x.revokedBy=actor;x.revocation=clean(b.reason);
    enqueue(s,"audit",x.target,x.id+"revoked",{text:"Strike "+x.id+" revoked by "+actor+". Bans require an approved appeal."});
    return {status:"Revoked",id:x.id};
  }
  if(op==="issue"){
    const evidence=clean(b.evidence).split("/").pop();
    if(!snow(evidence)||!snow(target)||target===actor||!s.members[target]||s.members[target].staff||s.bans[target]?.active||
      !clean(b.rule)||!clean(b.reason)) reject("Choose a current non-staff member, rule, reason and message ID.",400);
    const id=hash(target+":"+evidence);
    if(s.strikes.some(a=>a.id===id)) reject("This evidence already has a case · "+id);
    x={id,target,issuer:actor,created:now,evidence,rule:clean(b.rule,80),reason:clean(b.reason)};
    s.strikes.push(x);
    if(active(s,target,now).length>=2){
      x.previous=active(s,target,now).map(a=>a.id);
      enqueue(s,"audit",target,id+"pending",{text:"Third strike "+id+" proposed by "+actor+". A different moderator must approve within 24 hours."});
      return {status:"Second approval required",id};
    }
  } else if(op==="approve" && x && !x.revoked && !x.confirmed && x.issuer!==actor && x.target!==actor &&
      x.created+day>now && s.members[x.target] && !s.members[x.target].staff && !s.bans[x.target]?.active &&
      x.previous?.length===2 && x.previous.join()===active(s,x.target,now).map(a=>a.id).join()){
    x.approver=actor;
  } else reject("Invalid, expired or already decided action. A different moderator must approve strike three.");
  x.confirmed=now;x.expires=now+90*day;
  const count=active(s,x.target,now).length;
  if(count===3){
    s.bans[x.target]={active:true,id:x.id,at:now};
    enqueue(s,"invalidate",x.target,x.id);
    enqueue(s,"ban",x.target,x.id,{strike:x.id});
  }else enqueue(s,"warning",x.target,x.id,{strike:x.id,count,rule:x.rule,reason:x.reason,expires:x.expires});
  enqueue(s,"audit",x.target,x.id,{text:"Strike "+count+"/3 · "+x.id+" · issued by "+x.issuer+(x.approver?" · approved by "+actor:"")});
  return {id:x.id,count,status:count===3?"Locked, ban queued":"Warning queued"};
}
const tasksOutstanding=(s,id)=>Object.values(s.jobs).some(j=>j.target===id&&!j.done&&["ban","invalidate"].includes(j.type));
/** Persist each decision once before exposing delivery work. */
export async function community(v,op,b={}) {
  for(let attempt=0;attempt<6;attempt++){
    const state=structuredClone(await fetchState(v));
    const result=transition(state,op,b);
    if(!state.enabled || ["config","status","history","pending","eligible"].includes(op))return result;
    if(op==="sync"){
      for(const job of result.jobs.filter(j=>j.type==="invalidate")){
        try{
        await v.clearSessionsForUser(job.target);
        const keys=await v.listApiKeys({kind:"user",ownerDiscordUserId:job.target});
        for(const key of keys)if(key.ownerDiscordUserId===job.target&&!key.revokedAt)await v.revokeApiKey(key.id);
        job.done=Date.now();
        }catch{ /* The durable ban already blocks access. Continue independent delivery and retry invalidation. */ }
      }
    }
    try{
      const saved=await v.commitPortalState(KEY,state.revision||0,state);
      if(saved.committed){caches.delete(v);return result;}
    }catch(e){if(e.status!==409&&e.statusCode!==409)throw e;}
  }
  reject("Community state changed. Please retry.");
}

/** Discord is a second view of the website review queue. Never take an edition or actor name from a button. */
import {hasDomainAccess, hasPermission} from "./auth.mjs";
import {access} from "./community.mjs";
import {isHighConfidenceDownloadOption} from "./requestFlow.mjs";

const undecided = r => ["pending","unavailable"].includes(r.status) && !r.details?.dispatch;
const idPattern = /^\d{1,20}$/;
const fail = (res,status,error) => res.status(status).json({error});

/** Build the bounded Discord representation. */
export function reviewCard(r) {
  const {selectedMetadata:m,selectedDownload:d,dispatch,taskId,titleId} = r.details || {};
  const pending = undecided(r);
  const exact = Boolean(pending && d && d.nsfw===false && m?.providerSeriesId && m.adultContent!==true &&
    d.requestType?.toLowerCase()===m?.type?.toLowerCase() && isHighConfidenceDownloadOption(d));
  return {id:String(r.id),revision:r.revision,status:r.status,title:r.title,type:r.requestType,
    cover:m?.coverUrl || d?.coverUrl,release:m?.releaseLabel,edition:d?.titleName,
    createdAt:r.createdAt,pending,exact,dispatch:dispatch?.at,taskId,titleId};
}

/** Bind private service calls to the same handlers as signed-in staff. */
export function createReviewBridge({vault,settings,reader,approve,deny}) {
  return async (req,res) => {
    const b=req.body||{}, op=req.params.action;
    const state=(await vault.getSetting("portal.community"))?.value;
    const policy=state?.policy, room=(await settings()).appa?.moderation?.reportChannelId;
    const channel=policy?.channels?.requests;
    if(!state?.enabled || !room || !channel || room===channel) return fail(res,503,"Request review channels unavailable.");
    const key="request-review.discord-"+policy.guild;
    let ledger=(await vault.getSetting(key))?.value;
    if(op==="sync"){
      if(!ledger){
        const init=await vault.commitPortalState(key,0,{since:new Date().toISOString(),cards:{}});
        ledger=init.setting.value;
      }
      const rows=(await vault.listRequests()).map(reviewCard).filter(row =>
        row.pending || ledger.cards["staff-"+row.id] || ledger.cards["public-"+row.id] || row.dispatch>=ledger.since);
      const live=rows.filter(r=>r.taskId && ["queued","downloading","completed"].includes(r.status));
      if(live.length){
        const tasks=await vault.readerTracking(policy.owner,"request-tasks",{ids:live.map(r=>r.taskId)});
        const byId=new Map(tasks.map(t=>[t.taskId,t]));
        for(const row of live){
          const task=byId.get(row.taskId);
          row.titleId=task?.titleId||row.titleId;
          row.stage=task?.details?.phase || task?.status;
        }
        const ids=[...new Set(live.filter(r=>r.status==="completed"&&r.titleId).map(r=>r.titleId))];
        if(ids.length){
          const cards=(await vault.listRavenTitleCards({ids:ids.join(","),pageSize:100})).titles;
          const first=await vault.listReaderTargets("public-request-preview",ids).catch(()=>({}));
          for(const r of live){
            const card=cards.find(c=>c.id===r.titleId);
            if(r.status==="completed" && card?.ingestStatus==="ready" && card.chapterCount>0 && card.ingestedChapterCount>=card.chapterCount && card.chaptersDownloaded>=card.chapterCount)
              r.path="/title/"+encodeURIComponent(card.libraryTypeSlug)+"/"+encodeURIComponent(card.id);
            if(r.path && first[r.titleId]?.kind==="first") r.chapter=first[r.titleId].chapterId;
          }
        }
      }
      return res.json({guild:policy.guild,room,channel,ledger,rows,mods:[...policy.mods,...policy.admins],owner:policy.owner});
    }
    if(!ledger || b.guild!==policy.guild || !idPattern.test(b.id)) return fail(res,403,"Invalid request context.");
    if(op==="receipt"){
      if(!["staff","public"].includes(b.kind) || b.channel!==(b.kind==="staff"?room:channel))return fail(res,400,"Invalid channel.");
      const ref=b.kind+"-"+b.id, current=ledger.cards[ref];
      if(b.revision!==ledger.revision || (current?.message && b.message!==current.message) ||
        (b.message && !idPattern.test(b.message)))return fail(res,409,"Refresh delivery state.");
      ledger.cards[ref]={message:b.message||"",channel:b.channel,started:current?.started||Date.now(),signature:String(b.signature||"").slice(0,64)};
      const result=await vault.commitPortalState(key,b.revision,ledger);
      return result.committed?res.json({revision:result.setting.value.revision}):fail(res,409,"Refresh delivery state.");
    }
    const member=state.members?.[b.actor];
    if(!member || !idPattern.test(b.actor) || access(state,b.actor)!=="allowed")return fail(res,403,"Reader access required.");
    const user=await vault.getUserByDiscordId(b.actor);
    if(op==="track"){
      if(!user || !hasPermission(user,"create_requests") || !idPattern.test(b.interaction)) return fail(res,403,"Request access required.");
      const tracked=await vault.getRequest(b.id);
      if(!tracked || !["queued","downloading","pending","unavailable","failed"].includes(tracked.status))return fail(res,409,"This request has closed.");
      if(tracked.requestedBy===b.actor || tracked.details?.waitlist?.some(w=>w.discordUserId===b.actor))return res.json({ok:true});
      await reader.requestAction(b.actor,b.id,{action:"track",requestId:b.interaction,followWhenReady:false});
      return res.json({ok:true});
    }
    const receipt=ledger.cards["staff-"+b.id];
    if(!["approve","deny"].includes(op) || !receipt?.message || receipt.message!==b.message || b.channel!==room ||
      Date.now()-Number(state.syncedAt||0)>120000 || !(member.mod||member.admin) || !hasDomainAccess(user,"requests","write"))
      return fail(res,403,"Use the current staff card with moderator and website request access.");
    const row=await vault.getRequest(b.id);
    if(!row || row.revision!==b.revision || !undecided(row))return fail(res,409,"This request changed. Review its latest status.");
    if(op==="approve" && !reviewCard(row).exact)return fail(res,409,"Review this edition on the website.");
    const action=op==="approve"?approve:deny;
    return action({params:{id:b.id},user,body:{expectedRevision:b.revision,comment:op==="deny"?b.reason:"Approved by staff.",discordReview:true}},res);
  };
}

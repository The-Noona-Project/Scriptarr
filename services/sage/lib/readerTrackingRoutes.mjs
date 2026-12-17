/** @file Compact request dashboards and reader shelves, with privacy-safe progress projections. */
import {canCancelRequest,canEditRequestNotes,resolveRequestTab} from "./requestFlow.mjs";
const array=value=>Array.isArray(value)?value:[];
const text=value=>typeof value==="string"?value.trim():"";
const slug=value=>text(value).toLowerCase();
const count=value=>Math.max(0,Number(value)||0);

/** Project only reader-safe fields; source URLs, other participants, and operational errors stay private. */
export const readerRequestCard = (request,user,task=null,card=null) => {
  const owner=request.requestedBy===user,details=request.details||{},metadata=details.selectedMetadata||{};
  const membership=owner?details.readerPreferences:array(details.waitlist).find(p=>p.discordUserId===user)?.preferences;
  const data=task?.details||{}, running=task?.status==="running", phase=running?data.phase:"";
  const failed=["failed","stale"].includes(task?.status)||(!running&&task?.status!=="queued"&&request.status==="failed");
  const repair=failed&&data.failureCode==="source_invalid_image";
  const repairChapter=repair&&/^\d{1,8}(?:\.\d{1,6})?$/.test(text(data.repairChapter))?data.repairChapter:null;
  const known=value=>value!=null&&Number.isSafeInteger(Number(value))&&Number(value)>=0?Number(value):null;
  const downloading=phase==="downloading", planned=count(data.expectedChapterCount);
  const total=downloading?planned:count(card?.chapterCount||planned);
  const downloaded=downloading?known(data.verifiedDownloads):known(card?.chaptersDownloaded)??known(data.verifiedDownloads);
  const ready=downloading?null:known(card?.ingestedChapterCount)??known(data.converted);
  const complete=request.status==="completed"&&card?.ingestStatus==="ready"&&total>0&&ready>=total&&downloaded>=total;
  const closed={cancelled:"Cancelled",denied:"Declined",blocked:"Closed",expired:"Expired"};
  const stages={"awaiting-conversion":"Waiting for conversion",converting:"Converting",verifying:"Verifying",downloading:"Downloading"};
  const stage=closed[request.status]||(repair?"Needs repair":failed?"Needs attention":task?.status==="queued"?"Queued":
    running?(stages[phase]||(/ingest|convert|prepar/.test(text(data.stage))||card?.ingestStatus==="running"?"Preparing pages":"Downloading")):
    complete?"Ready":request.status==="completed"?"Preparing pages":
    ({pending:"Awaiting review",unavailable:"Waiting for availability",queued:"Queued",downloading:"Downloading"}[request.status]||"Awaiting review"));
  const timestamp=value=>text(value)&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;
  return {id:String(request.id),title:card?.title||request.title,type:slug(request.requestType),status:request.status,tab:resolveRequestTab(request.status),stage,
    relationship:owner?"requested":"tracking",coverUrl:card?.coverUrl||details.coverUrl||metadata.coverUrl||"",coverThumbUrl:card?.coverThumbUrl||"",
    titleId:card?.id||"",readerTarget:card?.readerTarget||null,libraryTypeSlug:card?.libraryTypeSlug||slug(request.requestType),
    createdAt:request.createdAt,updatedAt:request.updatedAt,canCancel:owner&&!details.dispatch&&canCancelRequest(request)&&!["queued","running"].includes(task?.status),canEditNotes:owner&&!details.dispatch&&canEditRequestNotes(request),
    followWhenReady:membership?.followWhenReady===true,notes:owner?text(request.notes):"",
    repairChapter,
    downloadedAt:!downloading&&stage!=="Queued"?timestamp(data.downloadedAt):null,
    convertingAt:["Converting","Verifying","Ready"].includes(stage)?timestamp(data.convertingAt):null,
    progress:{downloaded,ready,total,percent:task?.status==="running"&&!failed&&Number.isFinite(task.percent)?Math.min(99,Math.max(0,task.percent)):null},
    timeline:undefined};
};

/** Mount authenticated page interfaces with only bounded storage reads. */
export const registerReaderTrackingRoutes = (app,{auth,vault,reader,cards,canRequest}) => {
  const route=(method,path,work)=>app[method](path,auth,async(req,res)=>{
    try{res.json(await work(req));}catch(error){res.status(error.status||503).json({error:error.status&&error.status<500?error.message:"This page is temporarily unavailable. Please retry."});}
  });
  const projectPage=async(requests,user)=>{
    const ids=[...new Set(requests.map(r=>r.details?.taskId).filter(Boolean))];
    const tasks=ids.length?await vault.readerTracking(user,"request-tasks",{ids}):[],byTask=new Map(tasks.map(t=>[t.taskId,t]));
    const titleIds=[...new Set(requests.map(r=>byTask.get(r.details?.taskId)?.titleId||r.details?.titleId).filter(Boolean))];
    const titleRows=titleIds.length?await cards(titleIds,user):[],byTitle=new Map(titleRows.map(c=>[c.id,c]));
    return requests.map(request=>{const task=byTask.get(request.details?.taskId),id=task?.titleId||request.details?.titleId;
      return readerRequestCard(request,user,task,byTitle.get(id));});
  };
  const project=async(request,user)=>(await projectPage([request],user))[0];
  route("get","/api/moon-v3/user/requests/dashboard",async req=>{
    const page=await vault.readerTracking(req.user.discordUserId,"requests",undefined,req.query);
    return {...page,requests:await projectPage(page.requests,req.user.discordUserId),canRequest:canRequest(req.user)};
  });
  route("get","/api/moon-v3/user/requests/:id/detail",async req=>{
    const request=await vault.getRequest(req.params.id),user=req.user.discordUserId;
    const owner=request?.requestedBy===user;
    if(!request||!owner&&!array(request.details?.waitlist).some(p=>p.discordUserId===user))throw Object.assign(new Error("Request not found."),{status:404});
    return {...await project(request,user),staffMessage:text(request.moderatorComment).replace(/https?:\/\/\S+/g,"[staff link]"),timeline:array(request.timeline).filter(e=>["created","approved","queued","downloading","failed","completed","denied","unavailable","cancelled","expired"].includes(e.type||e.eventType))
      .map(e=>({type:e.type||e.eventType,at:e.at||e.createdAt||e.timestamp}))};
  });
  route("post","/api/moon-v3/user/requests/:id/tracking",async req=>{
    if(req.body.requestId!==undefined&&(typeof req.body.requestId!=="string"||req.body.requestId.length>200))throw Object.assign(new Error("Invalid action identity."),{status:400});
    if(req.body.action==="track"&&!canRequest(req.user))throw Object.assign(new Error("You cannot track requests."),{status:403});
    const result=await reader.requestAction(req.user.discordUserId,req.params.id,req.body);
    return {ok:true,request:await project(result,req.user.discordUserId)};
  });
  route("get","/api/moon-v3/user/following/dashboard",async req=>{
    const user=req.user.discordUserId,tab=["updates","following","saved"].includes(req.query.tab)?req.query.tab:"updates";
    const shelf=await vault.readerTracking(user,"shelf",undefined,{...req.query,tab});
    const titles=await cards(shelf.entries.map(e=>e.titleId),user),byId=new Map(titles.map(c=>[c.id,c]));
    const defaults=(await vault.getSetting(`moon.readerDmDefaults.${user}`))?.value;
    const updates=tab==="updates"?await vault.readerTracking(user,"updates/query",{ids:shelf.entries.map(e=>e.titleId)}):[];
    return {...shelf,entries:await Promise.all(shelf.entries.map(async entry=>({titleId:entry.titleId,title:byId.get(entry.titleId)||{id:entry.titleId,title:entry.title,libraryTypeSlug:entry.libraryTypeSlug,unavailable:true},
      ...await reader.state(user,entry.titleId),chapters:updates.filter(u=>u.titleId===entry.titleId).sort((a,b)=>String(a.chapterNumber).localeCompare(String(b.chapterNumber),"en",{numeric:true}))}))),
      defaultDmEnabled:defaults?.enabled!==false};
  });
  route("post","/api/moon-v3/user/following/seen",req=>vault.readerTracking(req.user.discordUserId,"updates/seen",{snapshots:req.body.snapshots}));
  route("patch","/api/moon-v3/user/following/preferences",req=>reader.preferences(req.user.discordUserId,"",req.body));
  route("patch","/api/moon-v3/user/following/:id/preferences",req=>reader.preferences(req.user.discordUserId,req.params.id,req.body));
  route("post","/api/moon-v3/user/following/retry-dms",req=>reader.retryDms(req.user.discordUserId));
};

/** Reconcile new request follow intentions in small batches, independently of Discord delivery. */
export const startReaderTrackingWorker = (vault,reader,logger) => {
  let running=false,cursor=0,ticks=0;
  const tick=async()=>{if(running)return;running=true;try{
    if(ticks++%10===0)await vault.reconcileReaderLedger();
    const rows=await vault.listAutoFollowRequests({cursor,pageSize:25});
    for(const request of rows)await reader.autoFollow(request);
    cursor=rows.length?Number(rows.at(-1).id):0;
  }catch{logger?.warn?.("Reader request follow reconciliation is temporarily unavailable.");}finally{running=false;}};
  const timer=setInterval(()=>void tick(),30000);timer.unref();void tick();
  return ()=>clearInterval(timer);
};

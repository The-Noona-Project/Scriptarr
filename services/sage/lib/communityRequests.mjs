/** @file Validate reviewed requests against authoritative metadata and source results. */
import {communityState} from "./community.mjs";
const fail=(error,status=409)=>{throw Object.assign(new Error(error),{status});};
/** Rebuild the record from provider data instead of accepting client-supplied snapshots. */
export async function trustedMetadata(v,service,config,input){
  if(!(await communityState(v)).enabled)return input;
  const provider=String(input?.provider||""),providerSeriesId=String(input?.providerSeriesId||"");
  if(!/^[\w-]{1,50}$/.test(provider)||!/^[-.\w]{1,128}$/.test(providerSeriesId))fail("Pick a valid metadata result.",400);
  const result=await service(config.ravenBaseUrl,"/v1/metadata/series-details?"+new URLSearchParams({provider,providerSeriesId}));
  const record=result.payload;
  if(!result.ok||!record?.title||record.provider!==provider||String(record.providerSeriesId)!==providerSeriesId)fail("The edition could not be verified. Search again.");
  if(record.adultContent!==false||/erotica|pornographic|explicit/i.test(record.contentRating||""))fail("This edition is not verified for the community.");
  const {title,type,url,coverUrl,summary,releaseLabel,tags,status,aliases,adultContent,contentRating}=record;
  return {provider,providerSeriesId,title,type,url,coverUrl,summary,releaseLabel,tags,status,aliases,adultContent,contentRating};
}
/** Match the reviewed URL, provider and type to the fresh server result. */
export function verifiedSource(metadata,selected,options){
  const match=options.find(x=>x.titleUrl===selected.titleUrl&&x.providerId===selected.providerId);
  if(!match||match.nsfw!==false||!match.requestType||match.requestType.toLowerCase()!==metadata.type?.toLowerCase())fail("Refresh the source and confirm a non-adult match for this edition.");
  return match;
}
/** A recorded dispatch is never automatically replayed after a lost response. */
export async function reconcileDispatch(v,request){
  const rows=await v.listRavenDownloadTasks();
  const task=rows.find(t=>String(t.requestId)===String(request.id)&&t.titleUrl===request.details.selectedDownload.titleUrl);
  if(!task?.taskId)return null;
  if(["failed","cancelled"].includes(task.status))return null;
  return {ok:true,status:202,payload:{taskId:task.taskId,jobId:task.jobId||task.taskId}};
}

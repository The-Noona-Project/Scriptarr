/** Compact, complete intake guard. Never treat an incomplete catalogue as empty. */
import {buildIntakeSelection, matchesSelectionAgainstTitle, evaluateSelectionAgainstGuardState} from "./requestSelectionGuards.mjs";
import {buildLibraryDuplicatePayload} from "./requestFlow.mjs";

/** Page over compact cards for a final duplicate check. */
export async function requestCatalogue(vault, fallback) {
  if (!vault.listRavenTitleCards) return fallback();
  const rows = [], seen = new Set();
  let cursor = "";
  do {
    const page = await vault.listRavenTitleCards({pageSize:100, cursor});
    const next = page?.pageInfo?.nextCursor;
    if (!Array.isArray(page?.titles) || (page.pageInfo?.hasMore && (!next || seen.has(next) || !page.titles.length))) {
      throw Object.assign(new Error("Library check incomplete. Please retry."), {status:503});
    }
    rows.push(...page.titles);
    seen.add(next);
    cursor = page.pageInfo?.hasMore ? next : "";
    if (!cursor && Number(page.pageInfo?.total) > rows.length) throw Object.assign(new Error("Library changed. Retry the check."),{status:503});
  } while (cursor);
  return rows;
}

/** Return only linkable, reader-safe details. */
export function existingEdition(request, rows, publicBaseUrl) {
  const selection = buildIntakeSelection({...request.details, title:request.title, requestType:request.requestType});
  const matchingTitle = rows.find(row => matchesSelectionAgainstTitle(selection,row));
  return matchingTitle ? buildLibraryDuplicatePayload({matchingTitle,publicBaseUrl}).libraryTitle : null;
}

/** Show local copies even if external metadata search has no results. */
export async function localEditions(vault, query, publicBaseUrl) {
  const q=String(query||"").trim().slice(0,180);
  if(!q || !vault.listRavenTitleCards)return [];
  const page=await vault.listRavenTitleCards({q,pageSize:5});
  return (page?.titles||[]).filter(t=>t.id && !t.nsfw && !t.adultContent)
    .map(matchingTitle=>buildLibraryDuplicatePayload({matchingTitle,publicBaseUrl}).libraryTitle);
}

/** Keep task paths, user details, diagnostic messages and provider identities out of duplicate notices. */
export function workNotice(guard,publicBaseUrl){
  const {matchingTask:task,matchingRequest:request,matchingTitle:card}=guard;
  if(!task && !request)return null;
  const phase=task?.pipeline?.phase || task?.details?.pipeline?.phase || task?.details?.phase;
  const stage=task?.status==="queued"?"Queued":task?({
    "awaiting-conversion":"Waiting for conversion",converting:"Converting",verifying:"Verifying",downloading:"Downloading"
  }[phase]||"Processing"):request.details?.dispatch && request.status==="pending"?"Checking queue":
    ({pending:"Awaiting review",unavailable:"Waiting for a match",queued:"Queued",downloading:"Downloading",failed:"Needs repair"})[request.status]||"In progress";
  const title=request?.title || task.titleName;
  const libraryTitle=card?buildLibraryDuplicatePayload({matchingTitle:card,publicBaseUrl}).libraryTitle:null;
  return {code:"REQUEST_ALREADY_QUEUED",title,stage,requestId:request?String(request.id):"",
    error:request?"There’s already an active request for this edition.":"This edition is already queued or downloading.",
    libraryTitle,linkUrl:libraryTitle?.linkUrl || (request?String(publicBaseUrl||"").replace(/\/+$/,"")+"/myrequests":"")};
}

/** Match each edition before confirmation, including work started by bulk runs without a request ID. */
export async function annotateWork(payload,vault,liveTasks,base){
  const results=Array.isArray(payload)?payload:payload?.results;
  if(!results?.length)return payload;
  const [requests,tasks]=await Promise.all([vault.listRequests(),liveTasks()]);
  if(!Array.isArray(tasks)||!Array.isArray(requests))throw Object.assign(new Error("Queue check unavailable."),{status:503});
  const entries=results.map(entry=>{
    const selection=buildIntakeSelection({selectedMetadata:entry,requestType:entry.type});
    const work=workNotice(evaluateSelectionAgainstGuardState(selection,{requests,tasks}),base);
    return work?{...entry,work}:entry;
  });
  return {...(Array.isArray(payload)?{}:payload),results:entries};
}

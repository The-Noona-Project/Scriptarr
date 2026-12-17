/** Reader-facing labels only. Never render task messages or private event details. */
const events = {created:"Requested", approved:"Approved", queued:"Queued", downloading:"Downloading",
  failed:"Work interrupted", unavailable:"Waiting for availability", cancelled:"Cancelled",
  denied:"Declined", expired:"Expired", completed:"Ready to read"};
const hints = {"Awaiting review":"Waiting for staff approval", Queued:"Waiting for a download slot",
  "Waiting for availability":"We’ll check again for this title.", "Waiting for conversion":"Waiting for a conversion slot",
  "Needs attention":"Your request is saved. Staff can review it.", Verifying:"Checking your chapters",
  "Preparing pages":"Getting the reader ready", Downloading:"Downloading chapters", Converting:"Preparing chapters for reading"};

/** Describe the current phase using only verified counts from that phase. */
export function requestSummary({stage,repairChapter,progress={}}) {
  const {ready,downloaded,total}=progress;
  if(stage==="Needs repair")return (repairChapter?"Chapter "+repairChapter+" needs repair. ":"")+"Your request is saved.";
  if(total>0) {
    if(stage==="Downloading" && downloaded!=null)return downloaded+" of "+total+" chapters downloaded";
    if(stage==="Waiting for conversion" && downloaded!=null)return downloaded+" of "+total+" chapters downloaded · Waiting for a slot";
    if(["Ready","Converting","Preparing pages"].includes(stage)&&ready!=null)return ready+" of "+total+" chapters ready";
  }
  return hints[stage]||"";
}

/** Return a fraction for the current phase, or null when no meaningful measurement exists. */
export function requestFraction({stage,progress={}}) {
  if(stage==="Ready")return 1;
  const current=stage==="Downloading"?progress.downloaded:stage==="Converting"?progress.ready:null;
  return current!=null&&progress.total>0 ? Math.max(0,Math.min(1,current/progress.total)) : null;
}

/** Build a chronological record from recorded events, never fabricating past approvals or dates. */
export function requestHistory(entry,history=[]) {
  const current=entry.stage==="Ready"?"Ready to read":entry.stage;
  const rows=history.filter(e=>Object.hasOwn(events,e.type)&&(e.type!=="completed"||entry.stage==="Ready"))
    .map(e=>({label:events[e.type],at:e.at}));
  if(!rows.some(row=>row.label==="Requested"))rows.unshift({label:"Requested",at:entry.createdAt});
  if(entry.downloadedAt)rows.push({label:"Downloaded",at:entry.downloadedAt});
  if(entry.convertingAt)rows.push({label:"Converting",at:entry.convertingAt});
  rows.sort((a,b)=>(Date.parse(a.at)||0)-(Date.parse(b.at)||0));
  const last=rows.at(-1);
  if(last?.label!==current)rows.push({label:current});
  rows.at(-1).current=true;
  if(entry.tab==="active") {
    const path=["Awaiting review","Approved","Queued","Downloading","Downloaded","Converting","Verifying","Ready to read"];
    const index=current==="Waiting for conversion"?4:path.indexOf(current);
    for(const label of index>=0?path.slice(index+1):["Ready to read"])rows.push({label,pending:true});
  }
  return rows;
}

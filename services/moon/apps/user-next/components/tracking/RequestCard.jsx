"use client";
/** @file Cover gallery request with on-demand participant history. */
import {useEffect,useId,useState} from "react";
import Link from "next/link";
import {requestJson} from "../../lib/api.js";
import CoverImage from "../CoverImage.jsx";
import {buildTitlePath,buildReaderPath} from "../../lib/titleRoutes.js";
import {formatDate} from "../../lib/date.js";
import {requestFraction,requestHistory,requestSummary} from "./requestTimeline.mjs";

const symbols={Downloading:"M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5",
  Converting:"M4 11a8 8 0 0 1 14-5l2 3m0-6v6h-6M20 13a8 8 0 0 1-14 5l-2-3m0 6v-6h6",
  Ready:"M4 12l5 5L20 6","Needs repair":"M12 8v5m0 3v.5M12 2 1 21h22Z"};

/** Render a single request, preserving expansion and unsaved notes across dashboard updates. */
export default function RequestCard({entry,act,priority}) {
  const panel=useId();
  const [opened,setOpened]=useState(false),[details,setDetails]=useState(null),[error,setError]=useState(""),
    [note,setNote]=useState(entry.notes||""),[busy,setBusy]=useState(false),[retry,setRetry]=useState(0);
  const {id,stage,title,libraryTypeSlug,titleId,readerTarget}=entry;
  const fraction=requestFraction(entry);
  const href=titleId?buildTitlePath(libraryTypeSlug,titleId):null;
  useEffect(()=>{
    if(!opened)return;
    let active=true;
    setError("");
    requestJson("/api/moon-v3/user/requests/"+id+"/detail").then(result=>{
      if(!active)return;
      if(result.ok)setDetails(result.payload);
      else setError("Could not load request history.");
    }).catch(()=>{if(active)setError("Could not load request history.");});
    return ()=>{active=false;};
  },[id,opened,stage,entry.updatedAt,retry]);
  const run=async(path,method,json)=>{
    if(busy)return;
    setBusy(true);
    try {await act("/api/moon-v3/user/requests/"+id+"/"+path,method,json);}
    finally {setBusy(false);}
  };
  return <article className="request-poster" data-open={opened} data-stage={stage}>
    <div className="request-art">
      <CoverImage title={title} coverUrl={entry.coverUrl} coverThumbUrl={entry.coverThumbUrl} loading={priority?"eager":"lazy"} fallbackClassName="moon-tracking-cover-fallback"/>
      <h2>{href?<Link href={href}>{title}</Link>:title}</h2>
    </div>
    <div className="request-body">
      <div className="request-stage">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d={symbols[stage]||"M12 3a9 9 0 1 0 .01 0M12 7v5l3 2"}/></svg>
        <div><h3>{stage==="Ready"?"Ready to read":stage}</h3><p>{requestSummary(entry)}</p></div>
      </div>
      <div className="request-meter" aria-hidden="true"><span style={{width:((fraction||0)*100)+"%"}}/></div>
      {href&&readerTarget?.chapterId?<Link className="moon-button is-primary" href={buildReaderPath(libraryTypeSlug,titleId,readerTarget.chapterId)}>Start reading</Link>:null}
      <button type="button" className="request-expand" aria-expanded={opened} aria-controls={panel} onClick={()=>setOpened(!opened)}>
        {opened?"Hide timeline":"Show timeline"}<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m4 7 6 6 6-6"/></svg>
      </button>
      <div id={panel} hidden={!opened}>
        {error?<p role="alert">{error} <button onClick={()=>setRetry(n=>n+1)}>Retry</button></p>:!details?<p>Loading request history…</p>:
          <ol className="request-history">{requestHistory(entry,details.timeline).map((item,index)=>
            <li key={index} data-pending={!!item.pending} aria-current={item.current?"step":undefined}>
              <span aria-hidden="true">{item.current||item.pending?"":"✓"}</span>
              <strong>{item.label}</strong>
              {item.at?<time dateTime={item.at}>{formatDate(item.at,{includeTime:true})}</time>:null}
            </li>)}</ol>}
        {details?.staffMessage?<p className="moon-muted">Staff update · {details.staffMessage}</p>:null}
        <div className="moon-tracking-actions">
          {entry.tab==="active"?<label className="moon-tracking-check"><input type="checkbox" disabled={busy} checked={entry.followWhenReady} onChange={e=>run("tracking","POST",{action:"preferences",followWhenReady:e.target.checked})}/>Follow when ready</label>:null}
          {entry.relationship==="tracking"?<button disabled={busy} onClick={()=>run("tracking","POST",{action:"untrack"})}>Stop tracking</button>:null}
          {entry.canCancel?<button disabled={busy} onClick={()=>{if(window.confirm("Cancel your request for "+title+"? Downloaded content will be kept."))void run("cancel","POST",{});}}>Cancel request</button>:null}
          {href?<Link className="moon-button" href={href}>Open title</Link>:null}
        </div>
        {entry.canEditNotes?<form className="moon-tracking-details" onSubmit={e=>{e.preventDefault();void run("notes","PATCH",{notes:note});}}>
          <label>Your notes<textarea maxLength={4000} value={note} onChange={e=>setNote(e.target.value)}/></label>
          <button disabled={busy}>Save notes</button></form>:details?.notes?<p>{details.notes}</p>:null}
      </div>
    </div>
  </article>;
}

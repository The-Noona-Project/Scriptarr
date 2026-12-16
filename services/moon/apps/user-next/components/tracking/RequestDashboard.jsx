"use client";
/** @file Reader request dashboard with compact progress and explicit participation controls. */
import {useState} from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import {requestJson,useMoonJson} from "../../lib/api.js";
import {useMoonChrome} from "../MoonChromeContext.jsx";
import {AuthRequiredView,EmptyView,ErrorView,LoadingView} from "../StateView.jsx";
import CoverImage from "../CoverImage.jsx";
import TrackingDialog from "./TrackingDialog.jsx";
import {useTrackingPage} from "./useTrackingPage.js";
import {buildTitlePath,buildReaderPath} from "../../lib/titleRoutes.js";
import {formatDate} from "../../lib/date.js";
const RequestWizard=dynamic(()=>import("./RequestWizard.jsx"),{loading:()=> <p>Loading title search…</p>});
const types=["manga","manhwa","manhua","oel"];

/** Render one safe request record; detail history is fetched only on explicit expansion. */
function RequestRow({entry,act}) {
  const [details,setDetails]=useState(null),[opened,setOpened]=useState(false),[error,setError]=useState(""),[note,setNote]=useState(entry.notes||""),[busy,setBusy]=useState(false);
  const detail=async()=>{setOpened(value=>!value);if(details)return;const result=await requestJson(`/api/moon-v3/user/requests/${entry.id}/detail`);if(result.ok)setDetails(result.payload);else setError(result.payload?.error||"Could not load details.");};
  const run=async(path,method,json)=>{if(busy)return;setBusy(true);await act(path,method,json);setBusy(false);};
  const href=entry.titleId?buildTitlePath(entry.libraryTypeSlug,entry.titleId):null;
  return <article className="moon-tracking-row">
    <div className="moon-tracking-cover"><CoverImage title={entry.title} coverUrl={entry.coverUrl} coverThumbUrl={entry.coverThumbUrl} fallbackClassName="moon-tracking-cover-fallback"/></div>
    <div className="moon-tracking-copy"><div className="moon-tracking-row-head"><div><span className="moon-kicker">{entry.type} · {entry.relationship==="requested"?"Your request":"Tracking"}</span><h2>{href?<Link href={href}>{entry.title}</Link>:entry.title}</h2></div><span className={`moon-pill ${entry.stage==="Ready"?"is-ready":""}`}>{entry.stage}</span></div>
      {entry.progress.total>0?<p className="moon-muted">{entry.progress.downloaded===null?`${entry.progress.total} planned chapters · Downloaded count pending`:`${entry.progress.downloaded} / ${entry.progress.total} downloaded`} · <strong>{entry.progress.ready===null?"Ready count pending":`${entry.progress.ready} ready to read`}</strong></p>:<p className="moon-muted">{entry.stage==="Waiting for availability"?"Availability is checked periodically. We’ll keep this request here.":entry.stage==="Needs attention"?"Staff can review and recover this request. Your downloaded files are kept.":"We’ll update this request as work progresses."}</p>}
      {entry.progress.percent!==null?<div className="moon-tracking-progress"><progress max="100" value={entry.progress.percent} aria-label={`${entry.title} current task progress`}/><span>{Math.round(entry.progress.percent)}% current task</span></div>:null}
      <div className="moon-tracking-actions">
        {href?<Link className="moon-button" href={entry.readerTarget?.chapterId?buildReaderPath(entry.libraryTypeSlug,entry.titleId,entry.readerTarget.chapterId):href}>{entry.readerTarget?.chapterId?"Start / continue reading":"Open title"}</Link>:null}
        <button type="button" onClick={detail} aria-expanded={opened}>{opened?"Hide details":"Details"}</button>
        {entry.tab==="active"?<label className="moon-tracking-check"><input type="checkbox" disabled={busy} checked={entry.followWhenReady} onChange={e=>run(`/api/moon-v3/user/requests/${entry.id}/tracking`,"POST",{action:"preferences",followWhenReady:e.target.checked})}/>Follow when ready</label>:null}
        {entry.relationship==="tracking"?<button type="button" disabled={busy} onClick={()=>run(`/api/moon-v3/user/requests/${entry.id}/tracking`,"POST",{action:"untrack"})}>Stop tracking</button>:null}
        {entry.canCancel?<button type="button" disabled={busy} onClick={()=>{if(window.confirm(`Cancel your request for ${entry.title}? Downloaded content will be kept.`))void run(`/api/moon-v3/user/requests/${entry.id}/cancel`,"POST",{});}}>Cancel request</button>:null}
      </div>
      {opened?<div className="moon-tracking-details">{error?<p role="alert">{error}</p>:!details?<p>Loading request history…</p>:<><p>Requested {formatDate(entry.createdAt)} · Updated {formatDate(entry.updatedAt,{includeTime:true})}</p>
        {details.staffMessage?<p><strong>Staff update:</strong> {details.staffMessage}</p>:null}{details.timeline?.length?<ol>{details.timeline.map((event,index)=><li key={index}>{event.type} {event.at?`· ${formatDate(event.at,{includeTime:true})}`:""}</li>)}</ol>:<p>No additional history yet.</p>}
        {entry.canEditNotes?<form onSubmit={e=>{e.preventDefault();void run(`/api/moon-v3/user/requests/${entry.id}/notes`,"PATCH",{notes:note});}}><label>Your notes<textarea value={note} maxLength={4000} onChange={e=>setNote(e.target.value)}/></label><button type="submit" disabled={busy}>Save notes</button></form>:details.notes?<p>{details.notes}</p>:null}</>}</div>:null}
    </div>
  </article>;
}

/** Display owned and explicitly tracked requests without loading a global request list. */
export default function RequestDashboard({initialSearchParams={}}) {
  const {auth,loaded,loginUrl}=useMoonChrome(),{filters,search,setSearch,change,query}=useTrackingPage("/myrequests",initialSearchParams);
  const {loading,refreshing,error,status,data,refresh}=useMoonJson(`/api/moon-v3/user/requests/dashboard?${query}`,{enabled:Boolean(loaded&&auth),keepPreviousData:true});
  const [wizard,setWizard]=useState(initialSearchParams.new==="1"),[notice,setNotice]=useState("");
  const act=async(path,method,json)=>{const result=await requestJson(path,{method,json:json?{...json,requestId:crypto.randomUUID()}:json});setNotice(result.ok?"Request updated.":result.payload?.error||"Could not update this request.");if(result.ok)await refresh();};
  if(!loaded||loading&&!data)return <LoadingView label="Loading your requests…"/>;
  if(!auth||status===401)return <AuthRequiredView loginUrl={loginUrl}/>;
  if(status===403)return <ErrorView detail="You do not have access to requests."/>;
  if(error&&!data)return <><ErrorView detail={error}/><button type="button" onClick={refresh}>Retry</button></>;
  return <div className="moon-tracking-page request-hub"><header className="moon-tracking-heading"><div><h1>My Requests</h1><p>Track staff reviews, downloads and titles ready to read.</p></div>{data?.canRequest?<button type="button" className="moon-button is-primary" onClick={()=>setWizard(true)}>＋ Request a title</button>:null}</header>
    <section className="moon-panel moon-tracking-toolbar"><div className="moon-tracking-tabs" aria-label="Request status">{["active","completed","closed"].map(tab=><button key={tab} type="button" aria-pressed={filters.tab===tab} className={filters.tab===tab?"is-active":""} onClick={()=>change({tab})}>{tab==="completed"?"Ready to read":tab[0].toUpperCase()+tab.slice(1)} <small>{data?.tabs?.[tab]??0}</small></button>)}</div>
      <div className="moon-tracking-filters"><input aria-label="Search your requests" type="search" value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search your requests"/><select aria-label="Request library type" value={filters.type} onChange={e=>change({type:e.target.value})}><option value="">All types</option>{types.map(t=><option key={t} value={t}>{t==="oel"?"OEL":t[0].toUpperCase()+t.slice(1)}</option>)}</select><button type="button" disabled={refreshing} onClick={refresh}>{refreshing?"Refreshing…":"Refresh"}</button></div>
    </section>
    <div aria-live="polite">{notice?<p className="moon-tracking-notice">{notice}</p>:null}{error?<p role="alert">{error} <button type="button" onClick={refresh}>Retry</button></p>:null}</div>
    <section className="moon-panel moon-tracking-list" aria-label="Your requests" aria-busy={refreshing}>{data?.requests?.length?data.requests.map(entry=><RequestRow key={entry.id} entry={entry} act={act}/>):<EmptyView title="No requests here yet" detail="Request a title, or track an existing request to follow its progress."/>}</section>
    <nav className="moon-tracking-pagination" aria-label="Request pages"><span>{data?.pageInfo?.total??0} results</span>{filters.cursor!=="0"?<button type="button" onClick={()=>change({cursor:String(Math.max(0,Number(filters.cursor)-20))})}>Previous</button>:null}{data?.pageInfo?.hasMore?<button type="button" onClick={()=>change({cursor:data.pageInfo.nextCursor})}>Next</button>:null}</nav>
    {wizard&&data?.canRequest?<TrackingDialog title="Request a title" onClose={()=>setWizard(false)}><RequestWizard onDone={message=>{setWizard(false);setNotice(message);change({tab:"active"});void refresh();}}/></TrackingDialog>:null}
  </div>;
}

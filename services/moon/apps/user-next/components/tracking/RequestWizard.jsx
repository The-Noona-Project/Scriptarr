"use client";
/** @file Metadata-first request and explicit shared-request tracking dialog. */
import {useEffect,useRef,useState} from "react";
import Link from "next/link";
import {requestJson} from "../../lib/api.js";
import CoverImage from "../CoverImage.jsx";

/** Search exact editions and submit an unchanged server-validated intake selection. */
export default function RequestWizard({onDone}) {
  const [query,setQuery]=useState(""),[results,setResults]=useState([]),[selected,setSelected]=useState(null),[notes,setNotes]=useState("");
  const [follow,setFollow]=useState(true),[busy,setBusy]=useState(false),[searched,setSearched]=useState(false),[notice,setNotice]=useState(""),[duplicate,setDuplicate]=useState(null),[library,setLibrary]=useState(null);
  const [local,setLocal]=useState([]);
  const sequence=useRef(0),submission=useRef(false);
  const nextStep=useRef(null);
  const revealStep=()=>{
    const panel=nextStep.current;
    if(!panel)return;
    panel.focus({preventScroll:true});
    panel.scrollIntoView({block:panel.classList.contains("moon-request-review")?"end":"center",behavior:"instant"});
  };
  useEffect(()=>{if(selected)revealStep();},[selected,duplicate,library]);
  const choose=entry=>{
    if(selected===entry){revealStep();return;}
    setSelected(entry);
    setDuplicate(entry.work||null);
    setLibrary(null);
    setNotice("");
  };
  const search=async event=>{event.preventDefault();if(!query.trim())return;const current=++sequence.current;setBusy(true);setLocal([]);setNotice("");setSelected(null);setDuplicate(null);setLibrary(null);
    const result=await requestJson(`/api/moon-v3/user/requests/metadata-search?query=${encodeURIComponent(query.trim())}`);
    if(current!==sequence.current)return;setBusy(false);setSearched(true);setLocal(result.payload?.library||[]);setResults(result.ok?result.payload.results||[]:[]);if(!result.ok)setNotice(result.payload?.error||"Search is temporarily unavailable.");};
  const submit=async()=>{if(!selected||submission.current)return;submission.current=true;setBusy(true);setNotice("");
    const result=await requestJson("/api/moon-v3/user/requests",{method:"POST",json:{query,notes,title:selected.title,requestType:selected.type||"manga",selectedMetadata:{...selected,coverThumbUrl:undefined},selectedDownload:null,followWhenReady:follow}});
    submission.current=false;setBusy(false);
    if(result.ok){onDone(`Requested ${result.payload.title}. We’ll alert you when it’s ready${follow?" and follow future chapters":""}.`);return;}
    if(result.payload?.code==="REQUEST_ALREADY_QUEUED"){setDuplicate(result.payload);return;}
    if(result.payload?.code==="REQUEST_ALREADY_IN_LIBRARY"){setLibrary(result.payload.libraryTitle);return;}
    setNotice(result.payload?.error||"Could not submit the request. Your selection has been kept.");};
  const track=async()=>{if(submission.current)return;submission.current=true;setBusy(true);const result=await requestJson(`/api/moon-v3/user/requests/${encodeURIComponent(duplicate.requestId)}/tracking`,{method:"POST",json:{action:"track",followWhenReady:follow,requestId:crypto.randomUUID()}});submission.current=false;setBusy(false);if(result.ok)onDone(`You’re tracking ${duplicate.title}. We’ll alert you when it’s ready.`);else setNotice(result.payload?.error||"Could not track this request.");};
  return <div className="moon-request-builder">
    <ol className="request-steps" aria-label="Request steps">{["Find a title","Pick an edition","Staff review"].map((label,index)=><li key={label} aria-current={index===(selected?2:results.length?1:0)?"step":undefined}>{index+1} · {label}</li>)}</ol>
    <p>Choose the exact edition. Staff review every new request before it can download.</p>
    <form className="moon-tracking-search" onSubmit={search}><label className="moon-sr-only" htmlFor="request-title-search">Search for a title</label><input id="request-title-search" maxLength={180} type="search" autoFocus required value={query} onChange={e=>{sequence.current++;setQuery(e.target.value);setLocal([]);setSelected(null);setResults([]);setSearched(false);setLibrary(null);setDuplicate(null);setBusy(submission.current);}} placeholder="Title or alternative name"/><button type="submit" disabled={busy}>{busy?"Working…":"Search titles"}</button></form>
    {notice&&!selected?<p role="alert">{notice}</p>:null}
    {local.length>0 && !library && <section className="moon-tracking-notice"><h3>Already in the library</h3>
      {local.map(item=><p key={item.id}><Link href={item.linkUrl}>{item.title} · {item.mediaType} →</Link>{item.partial?" · Some chapters need repair":""}</p>)}
      <small>Looking for another edition? Select it below.</small></section>}
    {library?<p ref={nextStep} tabIndex={-1}>{library.title} is already in the library. <Link href={library.linkUrl}>Open title →</Link></p>:null}
    {duplicate?<section ref={nextStep} tabIndex={-1} className="moon-tracking-notice" role="status">
      <h3>{duplicate.requestId?"Already requested":"Already in the download queue"}</h3>
      <p>{duplicate.title} · {duplicate.stage||"In progress"}</p>
      {duplicate.libraryTitle?.linkUrl && <Link href={duplicate.libraryTitle.linkUrl}>Open title →</Link>}
      {duplicate.requestId?<button type="button" disabled={busy} onClick={track}>Track this request</button>:<p>There’s no need to submit it again.</p>}
      {notice&&<p role="alert">{notice}</p>}
    </section>:null}
    {searched&&!results.length&&!busy&&!notice?<p>No matching titles found. Try another name.</p>:null}
    <div className="moon-request-results">{results.map(entry=><button type="button" disabled={busy} className={`moon-metadata-result ${selected===entry?"is-selected":""}`} key={`${entry.provider}:${entry.providerSeriesId}`} aria-pressed={selected===entry} onClick={()=>choose(entry)}>
      <span className="moon-tracking-cover"><CoverImage title={entry.title} coverUrl={entry.coverUrl} coverThumbUrl={entry.coverThumbUrl} fallbackClassName="moon-tracking-cover-fallback"/></span><span><strong>{entry.title}</strong>{entry.work && <small>{entry.work.requestId?"Already requested":"Already in queue"} · {entry.work.stage}</small>}<small>{entry.type} · {entry.releaseLabel||entry.year||"Year unknown"} · {entry.providerName||entry.provider}</small><span className="moon-tracking-clamp">{entry.summary||"No summary available."}</span><small>{entry.tags?.slice(0,8).join(" · ")}</small></span></button>)}</div>
    {selected&&!duplicate&&!library?<section className="moon-request-review" ref={nextStep} tabIndex={-1} aria-labelledby="request-edition-title">
      <div className="request-edition">
        <span className="moon-tracking-cover">
          {selected.coverUrl||selected.coverThumbUrl
            ? <CoverImage key={selected.provider+":"+selected.providerSeriesId} title={selected.title} coverUrl={selected.coverUrl} coverThumbUrl={selected.coverThumbUrl} loading="eager" fallbackClassName="moon-tracking-cover-fallback"/>
            : <small>Cover unavailable</small>}
        </span>
        <div><h3 id="request-edition-title">{selected.title}</h3>
          <p>{[selected.type,selected.releaseLabel||selected.year,selected.providerName||selected.provider].filter(Boolean).join(" · ")}</p>
        </div>
      </div>
      <label>Notes for staff <textarea rows={3} maxLength={1000} value={notes} onChange={e=>setNotes(e.target.value)} placeholder="Optional edition or translation details"/></label>
      <label className="moon-tracking-check"><input type="checkbox" checked={follow} onChange={e=>setFollow(e.target.checked)}/>Follow future chapters when ready</label><p className="moon-muted">Completion alerts are included. Future chapter DMs use your notification preferences.</p>
      {notice&&<p role="alert">{notice}</p>}
      <button type="button" className="moon-button is-primary" disabled={busy} onClick={submit}>{busy?"Submitting…":"Submit request"}</button></section>:null}
  </div>;
}

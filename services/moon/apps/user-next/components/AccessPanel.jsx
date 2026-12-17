"use client";
/** @file Personal access recovery and appeals without loading library data. */
import {useCallback,useEffect,useRef,useState} from "react";
import {requestJson,useMoonJson} from "../lib/api.js";
import {normalizeLoginReturnTo,buildMoonLoginPageHref} from "../lib/loginReturnTo.js";

const messages = {
  join: ["Join our Discord server", "We couldn't find this Discord account in the server. Use the same account here and in Discord."],
  role: ["Claim your Reader role", "You've accepted the rules. We haven't seen your Reader role yet. If you just claimed it, give Discord a moment to sync."],
  rules: ["Accept the rules to unlock your library", "You’re signed in. Accept the community rules in Discord to get Reader access."],
  sync: ["We're checking Discord membership", "The latest member list is delayed. You don’t need to accept the rules again. Try checking in a moment."],
};

/** Open Discord separately so readers can return to the same page. */
function Destination({href,children}) {
  return href ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <strong>{children}</strong>;
}

/** Compact first-visit instructions without exposing any member data. */
export function LoginHelp(){
  const {data}=useMoonJson("/api/moon-v3/public/community");
  if(!data?.enabled)return null;
  return <aside className="reader-help">
    <strong>New here? You’ll need the Reader role.</strong>
    <p><Destination href={data.inviteUrl}>Join Discord ↗</Destination>, read <Destination href={data.rulesUrl}>#rules</Destination>, then choose <b>Accept Rules &amp; Get Reader</b> in <Destination href={data.rolesUrl}>#roles</Destination>.</p>
  </aside>;
}

/** Keep existing access while displaying the actual rules deadline. */
export function ReaderReminder({grace}){
  if(!grace)return null;
  return <aside className="reader-help reader-reminder">Keep your Reader access. Accept the rules in <Destination href={grace.rolesUrl}>#roles ↗</Destination> by {new Date(grace.until).toLocaleString(undefined,{dateStyle:"medium",timeStyle:"short"})}.</aside>;
}

/** Keep the current destination during access checks. Never redirect an appeal automatically. */
export default function AccessPanel({returnTo,siteName="Community",recover=false}){
  const [data,setData]=useState(null),[error,setError]=useState(""),[checking,setChecking]=useState(true);
  const [reason,setReason]=useState(""),[busy,setBusy]=useState(false),[notice,setNotice]=useState("");
  const current=useRef(null);
  const check=useCallback(async()=>{
    if(current.current)return;
    const controller=new AbortController();
    current.current=controller;
    setChecking(true);
    setError("");
    const target=normalizeLoginReturnTo(returnTo || window.location.pathname+window.location.search);
    try{
      const result=await requestJson("/api/moon-v3/user/community",{signal:controller.signal});
      if(controller.signal.aborted)return;
      if(result.status===401){
        setData(null);
        setError("Your session expired. Sign in with Discord again.");
        return;
      }
      if(!result.ok || !result.payload)throw Error();
      const next=result.payload;
      setData(next);
      if(recover && target!=="/appeal" && (next.access==="allowed"||next.enabled===false)){
        const status=await requestJson("/api/moon/auth/status",{signal:controller.signal});
        if(controller.signal.aborted)return;
        if(status.ok && status.payload?.authenticated)window.location.replace(target);
        else setError("Your access is updating. Check again in a moment.");
      }
    }catch{
      if(!controller.signal.aborted)setError("We couldn’t check your access. Try again in a moment.");
    }finally{
      if(current.current===controller){current.current=null;setChecking(false);}
    }
  },[returnTo,recover]);
  useEffect(()=>{
    void check();
    const back=()=>{if(!document.hidden)void check();};
    if(recover){window.addEventListener("focus",back);document.addEventListener("visibilitychange",back);}
    return ()=>{current.current?.abort();current.current=null;window.removeEventListener("focus",back);document.removeEventListener("visibilitychange",back);};
  },[check,recover]);
  const submit=async event=>{
    event.preventDefault();
    if(busy||reason.trim().length<10)return;
    setBusy(true);
    try{
      const result=await requestJson("/api/moon-v3/user/community",{method:"POST",json:{reason}});
      if(result.ok){setReason("");setNotice("Appeal submitted.");await check();}
      else setNotice(result.payload?.error||"Unable to submit. Please try again.");
    }finally{setBusy(false);}
  };
  const banned=data?.access==="banned",eligible=banned||data?.strikes?.length>0;
  const reader=data?.access==="reader", sync=data?.reason==="sync";
  const [title,description]=messages[data?.reason]||messages.rules;
  return <section className="access-stage" aria-labelledby="reader-access-title">
  <div className="access-card">
    <div className="access-label"><span aria-hidden="true">!</span>{siteName} · Discord access</div>
    <h1 id="reader-access-title">{banned?"Account locked":reader?title:"Community access"}</h1>
    {error&&<p role="alert">{error}</p>}
    {banned?<p>Your library access is suspended. You can still submit an appeal here for an administrator to review.</p>:null}
    {reader&&<p>{description}</p>}
    {reader&&!sync&&<>
      <ol>
        <li><Destination href={data.inviteUrl}>Join Discord ↗</Destination> and finish any server screening.</li>
        <li>Read the community rules in <Destination href={data.rulesUrl}>#rules ↗</Destination>.</li>
        <li>Open <Destination href={data.rolesUrl}>#roles ↗</Destination> and select <b>Accept Rules &amp; Get Reader</b>.</li>
        <li>Return here to continue reading.</li>
      </ol>
      <p className="access-age">You must be at least 14 and meet any higher Discord minimum age where you live.</p>
    </>}
    {(reader||error||checking)&&<div className="access-check">
      <button type="button" onClick={check} disabled={checking}>{checking?"Checking access…":"Check my access"}</button>
      {error&&!data&&<a href={buildMoonLoginPageHref(returnTo||window.location.pathname+window.location.search)}>Sign in again</a>}
      <span role="status">{checking?"Checking…":reader?"Reader access pending":""}</span>
    </div>}
    {data?.access==="allowed"&&!recover?<a href="/">Return home</a>:null}
    {data?.strikes?.map(x=><article key={x.id}><strong>{x.rule}</strong><p>{x.reason}</p><small>Expires {new Date(x.expires).toLocaleDateString()}</small></article>)}
    {data?.appeal?<p role="status">Appeal status · {data.appeal}</p>:null}
    {eligible&&!["pending","lifting"].includes(data?.appeal)?<form onSubmit={submit}>
      <label htmlFor="appeal-note">What should the review team know?</label>
      <textarea id="appeal-note" rows={6} value={reason} required minLength={10} maxLength={1000} onChange={e=>setReason(e.target.value)}/>
      <button className="moon-button is-primary" disabled={busy||reason.trim().length<10}>Submit appeal</button>
    </form>:null}
    <p role="status">{notice}</p>
  </div></section>;
}

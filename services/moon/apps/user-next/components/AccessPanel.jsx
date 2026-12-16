"use client";
/** @file The only signed-in page available while Reader access is restricted. */
import {useState} from "react";
import {requestJson,useMoonJson} from "../lib/api.js";

/** Render personal decisions without mounting library or live surfaces. */
export default function AccessPanel(){
  const {data,error,loading,refresh}=useMoonJson("/api/moon-v3/user/community");
  const [reason,setReason]=useState(""),[busy,setBusy]=useState(false),[notice,setNotice]=useState("");
  const submit=async event=>{
    event.preventDefault();
    if(busy||reason.trim().length<10)return;
    setBusy(true);
    try{
      const result=await requestJson("/api/moon-v3/user/community",{method:"POST",json:{reason}});
      if(result.ok){setReason("");setNotice("Appeal submitted.");await refresh();}
      else setNotice(result.payload?.error||"Unable to submit. Please try again.");
    }finally{setBusy(false);}
  };
  const banned=data?.access==="banned",eligible=banned||data?.strikes?.length>0;
  return <main className="community-access moon-panel">
    <h1>{banned?"Account locked":data?.access==="reader"?"Join the library":"Community access"}</h1>
    {loading?<p role="status">Checking your access…</p>:error?<button onClick={refresh}>Retry access check</button>:null}
    {banned?<p>Your library access is suspended. You can still submit an appeal here for an administrator to review.</p>:null}
    {data?.access==="reader"?<><p>Read the community rules in Discord, then accept them in #roles to get Reader access. After claiming Reader, check again.</p><a className="moon-button is-primary" href={data.rolesUrl}>Open #roles</a> <a className="moon-button" href="/">Check again</a></>:null}
    {data?.access==="allowed"?<a href="/">Return home</a>:null}
    {data?.strikes?.map(x=><article key={x.id}><strong>{x.rule}</strong><p>{x.reason}</p><small>Expires {new Date(x.expires).toLocaleDateString()}</small></article>)}
    {data?.appeal?<p role="status">Appeal status · {data.appeal}</p>:null}
    {eligible&&!["pending","lifting"].includes(data?.appeal)?<form onSubmit={submit}>
      <label htmlFor="appeal-note">What should the review team know?</label>
      <textarea id="appeal-note" rows={6} value={reason} required minLength={10} maxLength={1000} onChange={e=>setReason(e.target.value)}/>
      <button className="moon-button is-primary" disabled={busy||reason.trim().length<10}>Submit appeal</button>
    </form>:null}
    <p role="status">{notice}</p>
  </main>;
}

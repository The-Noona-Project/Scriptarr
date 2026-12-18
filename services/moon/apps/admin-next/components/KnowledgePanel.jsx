"use client";
/** @file Authorized knowledge and inference controls. */
import {useCallback,useEffect,useState} from "react";
import {requestJson} from "../lib/api.js";

const url = "/api/moon/v3/admin/system/ai/knowledge";
const tabs = ["Overview","Models","Knowledge","Moderation tuning","Workers"];

/**
 * Inspect retrieval health separately from configured generation models.
 * @param {{runtime:object}} props Live Oracle status.
 * @returns {import("react").ReactElement} Knowledge controls.
 */
export function KnowledgePanel({runtime}) {
  const [data,setData]=useState(null), [tab,setTab]=useState("Overview"), [busy,setBusy]=useState(false);
  const [text,setText]=useState(""), [kind,setKind]=useState("help"), [checked,setChecked]=useState(false);
  const [notice,setNotice]=useState("");
  const load=useCallback(async()=>{
    const result=await requestJson(url);
    if(result.ok) setData(result.payload);
    else setData(null);
  },[]);
  useEffect(()=>{
    void load();
    const interval=setInterval(()=>{if(!document.hidden)void load();},15000);
    return ()=>clearInterval(interval);
  },[load]);
  const act=async(action,fields={})=>{
    setBusy(true);
    try {
      const result=await requestJson(url+(fields.kind==="example"?"/examples":""),{method:"POST",json:{action,...fields}});
      setNotice(result.ok ? "Saved. Index changes appear after the next successful sync." : result.payload?.error || "Could not save that change.");
      if(result.ok) {setText(""); setChecked(false); await load();}
    } finally {setBusy(false);}
  };
  const button=(action,label,disabled=false)=>data?.owner && <button type="button" className="admin-button ghost"
    disabled={busy || disabled} onClick={()=>void act(action)}>{label}</button>;
  const probe=runtime?.embeddedLocalAi?.generationProbe;
  const example=tab==="Moderation tuning";
  const metrics=tab==="Models" ? [
    ["Selected",runtime?.model],["Generation verified",probe?.ready ? probe.model || "Ready" : "Awaiting probe"],
    ["Embedding",data?.workers?.primary?.ready ? "Qwen3 Embedding 0.6B" : "Offline"],
    ["Moderation",data?.moderation?.model]
  ] : example ? [
    ["Assessed",data?.moderation?.assessedMessages],["False positives",data?.moderation?.falsePositives],
    ["Benchmark",data?.moderation?.benchmarkPassed?"Passed":"Unverified"],["Examples",data?.examples?"Enabled":"Off"]
  ] : [["Retrieval",data?.live?"Enabled":"Fallback"],["Indexed titles",data?.revisions?.catalogue?.count],
    ["Index",data?.progress?.phase],["Pending AI jobs",data?.pending]];
  return <section className="admin-panel">
    <div className="admin-section-heading"><h2>AI and knowledge</h2><button type="button" className="admin-button ghost" onClick={()=>void load()}>Refresh</button></div>
    <div className="admin-action-row">{tabs.map(name=><button type="button" key={name} aria-pressed={tab===name}
      className={"admin-button "+(tab===name?"solid":"ghost")} onClick={()=>{setTab(name);setText("");setChecked(false);setNotice("");}}>{name}</button>)}</div>
    <p role="status" className="admin-muted">{notice || (!data ? "Waiting for worker status." : !data.enabled ? "Retrieval is not configured. Existing chat and keyword search remain available." : "")}</p>
    {tab!=="Workers" && <div className="admin-metric-grid">{metrics.map(([label,value])=>
      <article className="admin-metric-card" key={label}><span>{label}</span><strong style={{overflowWrap:"anywhere"}}>{value??"—"}</strong></article>)}</div>}
    {tab==="Workers" && <><div className="admin-metric-grid">{Object.entries(data?.workers||{}).map(([role,row])=>
      <article className="admin-metric-card" key={role}><span>{{desktop:"PAXTOPIA · fallback",publicGpu:"NA-West-2 · public",primary:"NA-West-1 · private"}[role]} · embeddings</span>
        <strong>{row.ready?"Ready":row.paused?"Paused":"Offline"}</strong>
        {row.pressure && <p>Waiting for five healthy minutes of host measurements.</p>}
        {row.gpuFreeMiB!=null && <p>{row.gpuFreeMiB} MiB free · {row.gpuPercent}% GPU</p>}
        {row.inferenceMs!=null && <p>Last job · {row.inferenceMs} ms</p>}
      </article>)}</div><div className="admin-action-row">
      {button(data?.paused?"resume":"pause",data?.paused?"Resume desktop AI":"Pause desktop AI",!data?.enabled)}
      <a className="admin-button ghost" href="/admin/ingest">Conversion workers</a></div></>}
    {tab==="Knowledge" && data?.enabled && <div className="admin-action-row">
      {button("rebuild","Rebuild index",!data.workers?.primary?.ready)}
      {button(data.live?"disable":"enable",data.live?"Disable retrieval":"Enable retrieval",!data.live && !data.revisions?.catalogue)}
      <span>{data.progress?.scope} {data.progress?.indexed} {data.progress?.total ? "of "+data.progress.total : ""}</span>
    </div>}
    {example && <><p>Examples guide assessments. Staff approval stays required. Use invented names and remove all identifiers.</p>
      {button(data?.examples?"disableExamples":"enableExamples",data?.examples?"Disable examples":"Use reviewed examples",!data?.enabled || (!data.examples && !data.moderation?.benchmarkPassed))}</>}
    {data?.enabled && (example ? data.reviewer || data.owner : tab==="Knowledge" && data.owner) && <div className="admin-task-form">
      {!example && <label>Type<select value={kind} onChange={e=>setKind(e.target.value)}><option value="help">Help</option><option value="rules">Rules</option></select></label>}
      <label>{example?"Anonymized example and rationale":"Approved public guidance"}
        <textarea rows={3} maxLength={450} value={text} onChange={e=>{setText(e.target.value);setChecked(false);}}/></label>
      <label><input type="checkbox" checked={checked} onChange={e=>setChecked(e.target.checked)}/> I reviewed this text and removed private information.</label>
      <button type="button" className="admin-button solid" disabled={busy || !checked || text.trim().length<12}
        onClick={()=>void act("publish",{kind:example?"example":kind,text,confirmed:checked})}>Publish</button>
      {data.entries?.filter(item=>(item.kind==="example")===example).map(item=><div key={item.id} className="admin-action-row">
        <span>{item.text}</span><button disabled={busy} type="button" className="admin-button ghost" onClick={()=>void act("remove",{id:item.id,kind:item.kind})}>Remove</button>
      </div>)}
    </div>}
  </section>;
}

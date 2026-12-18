"use client";

/**
 * @file Purpose-built request moderation inbox for Moon admin.
 */

import {useEffect, useMemo, useRef, useState} from "react";
import {hasAdminGrant} from "../lib/access.js";
import {requestJson, useAdminEventStaleness, useAdminJson} from "../lib/api.js";
import {
  requestMatchesTab,
  filterRequests,
  normalizeArray,
  normalizeString,
  requestActionState,
  requestActionMessage,
  requestCoverUrl,
  requestDownloadKey,
  requestRowKey,
  selectSingleDownloadOption,
  requestTabs
} from "../lib/adminRequests.js";
import {formatDate, formatDisplayValue} from "../lib/format.js";
import style from "./RequestsPage.module.css";
import {AdminActionBanner, AdminStatusBadge} from "./AdminUi.jsx";
import {useAdminToast} from "./AdminToasts.jsx";

function StaffNote({request,canWrite}) {
  const url = "/api/moon/v3/admin/requests/"+encodeURIComponent(request.id)+"/staff-note";
  const {data,error,setData,refresh}=useAdminJson(url);
  const [draft,setDraft]=useState(null), [status,tell]=useState(""), [busy,lock]=useState(false);
  async function save() {
    lock(true);
    try {
      const r=await requestJson(url,{method:"POST",json:{revision:data.revision,note:draft,expectedRevision:request.revision}});
      if(r.ok){setData(r.payload);setDraft(null);tell("Saved for staff. Request status unchanged.")}
      else {tell("Save not confirmed. Check the latest note before retrying.");await refresh()}
    } finally {lock(false)}
  }
  return <section className="ops-panel ops-stack">
    <h3>Private review note</h3>
    {error && <p>{error}</p>}
    {data && <><p>{data.by && data.by+" · "}{data.note||"No note yet"}</p>
    {canWrite && ["pending","unavailable"].includes(request.status) && <>
      <textarea aria-label="Staff note" maxLength={600} disabled={busy} placeholder="Why does this edition need another look?" value={draft??data.note} onChange={e=>setDraft(e.target.value)} />
      <button className="admin-button" disabled={busy||draft===null} onClick={save}>Save note</button></>}
    <small role="status">{status}</small></>}
  </section>
}

const emptyPayload = Object.freeze({
  requests: [],
  counts: {}
});

/**
 * Render request cover art or a stable fallback mark.
 *
 * @param {{request: any}} props
 * @returns {import("react").ReactNode}
 */
const RequestCover = ({request}) => {
  const coverUrl = requestCoverUrl(request);
  const title = normalizeString(request.title, "Request");
  return (
    <div className={style.cover}>
      {coverUrl ? <img loading="lazy" referrerPolicy="no-referrer" src={coverUrl} alt="" /> : <span>{title.slice(0, 1).toUpperCase()}</span>}
    </div>
  );
};

/**
 * Render one metadata or download source card.
 *
 * @param {{entry: any, selected?: boolean, kind?: string, onPick: (entry: any) => void}} props
 * @returns {import("react").ReactNode}
 */
const SourceCard = ({entry, selected = false, kind = "source", onPick}) => (
  <button type="button" className={style.candidate} aria-pressed={selected} onClick={()=>onPick(entry)}>
    <RequestCover request={entry}/>
    <span><strong>{entry.titleName || entry.title}</strong>
      <small>{[entry.providerName || entry.providerId || entry.provider,entry.type || entry.requestType,entry.author,entry.releaseLabel || entry.year,entry.chapterCount && entry.chapterCount+" chapters"].filter(Boolean).join(" · ")}</small>
      {entry.language && <small>{[entry.language,entry.editionLabel,entry.firstChapter && "Ch. "+entry.firstChapter+"–"+entry.lastChapter,
        entry.possibleGaps?.length ? "Check gaps at "+entry.possibleGaps.join(", ") : "",entry.recommended && "Recommended"].filter(Boolean).join(" · ")}</small>}
      <small>{entry.confidenceBand} {entry.warnings?.join?.(" · ")}</small>
      <b>{selected?"✓ Selected":"Select "+kind}</b>
    </span>
  </button>
);

/**
 * Render a compact request detail pair grid.
 *
 * @param {{request: any}} props
 * @returns {import("react").ReactNode}
 */
const RequestDetailGrid = ({request}) => (
  <div className="admin-detail-grid">
    <span><strong>Status</strong>{request.status}</span>
    <span><strong>Type</strong>{request.requestType}</span>
    <span><strong>Requester</strong>{formatDisplayValue(request.requestedBy?.username, request.requestedBy?.discordUserId || "unknown")}</span>
    <span><strong>Source</strong>{request.source}</span>
    <span><strong>Created</strong>{formatDate(request.createdAt)}</span>
    <span><strong>Updated</strong>{formatDate(request.updatedAt)}</span>
    <span><strong>Job</strong>{formatDisplayValue(request.jobId || request.details?.jobId, "none")}</span>
    <span><strong>Task</strong>{formatDisplayValue(request.taskId || request.details?.taskId, "none")}</span>
  </div>
);

/**
 * Render the Moon admin request moderation inbox.
 *
 * @param {{user: any}} props
 * @returns {import("react").ReactNode}
 */
export const RequestsPage = ({user}) => {
  const canWrite = hasAdminGrant(user, "requests", "write");
  const canRoot = hasAdminGrant(user, "requests", "root");
  const [tab, setTab] = useState("pending");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [type,setType]=useState(""), [origin,setOrigin]=useState("");
  const [detail,setDetail]=useState(false), [draftKey,setDraftKey]=useState("");
  const opened=useRef(false);
  const [denyComment, setDenyComment] = useState("");
  const [sourceQuery, setSourceQuery] = useState("");
  const [metadataResults, setMetadataResults] = useState([]);
  const [selectedMetadata, setSelectedMetadata] = useState(null);
  const [downloadOptions, setDownloadOptions] = useState([]);
  const [selectedDownload, setSelectedDownload] = useState(null);
  const [busy, setBusy] = useState("");
  const [flash, setFlash] = useState("");
  const [flashTone, setFlashTone] = useState("");
  const resolverResetKeyRef = useRef("");
  const {notify} = useAdminToast();
  const {loading, refreshing, error, data, refresh} = useAdminJson("/api/moon/v3/admin/requests", {
    fallback: emptyPayload
  });
  const live = useAdminEventStaleness({
    domains: ["requests"],
    enabled: true,
    locked: Boolean(busy),
    onStale: () => {},
    onRefresh: refresh
  });

  const requests = normalizeArray(data?.requests);
  const filtered=useMemo(()=>filterRequests(requests,{tab:"all",query}).filter(row=>
    (!type||row.requestType?.toLowerCase()===type)&&(!origin||row.source===origin)),[requests,type,origin,query]);
  const visibleRequests=filtered.filter(row=>requestMatchesTab(row,tab));
  const selectedRequest = requests.find(row=>requestRowKey(row)===selectedId);
  const selectedRevision=selectedRequest?.revision;
  const actions=requestActionState(selectedRequest || {},{canWrite,canRoot,selectedMetadata,selectedDownload});
  const firstId=requestRowKey(visibleRequests[0]);
  useEffect(()=>{
    if(loading||busy)return;
    if(!opened.current && requests.length){
      opened.current=true;
      const id=new URLSearchParams(window.location.search).get("request");
      const linked=requests.find(row=>requestRowKey(row)===id);
      if(linked){setTab(requestTabs.find(t=>requestMatchesTab(linked,t.id)).id);setSelectedId(id);setDetail(true);return;}
    }
    if(!visibleRequests.some(row=>requestRowKey(row)===selectedId)){
      setSelectedId(firstId);setDetail(false);
    }
  },[busy,loading,selectedId,firstId,requests,tab,query,type,origin]);

  useEffect(() => {
    if (!selectedRequest) {
      resolverResetKeyRef.current = "";
      return;
    }
    const resetKey = `${requestRowKey(selectedRequest)}:${String(selectedRequest.revision ?? selectedRequest.updatedAt ?? "")}`;
    if (resolverResetKeyRef.current === resetKey) {
      return;
    }
    resolverResetKeyRef.current = resetKey;
    setDraftKey(resetKey);
    const sourceOptions = normalizeArray(selectedRequest.details?.sourceFoundOptions);
    const savedDownload = selectedRequest.details?.selectedDownload || null;
    setDenyComment("");
    setSourceQuery(normalizeString(selectedRequest.details?.query, selectedRequest.title));
    setMetadataResults([]);
    setSelectedMetadata(selectedRequest.details?.selectedMetadata || null);
    setDownloadOptions(sourceOptions);
    setSelectedDownload(savedDownload || selectSingleDownloadOption(sourceOptions));
  }, [selectedRequest]);

  const setResult = (ok, message, category = "action") => {
    setFlash(message);
    setFlashTone(ok ? "good" : "bad");
    notify({message, tone: ok ? "good" : "bad", category});
  };

  const runRequestAction = async (label, path, options = {}, category = "action") => {
    if (!selectedRequest) {
      return null;
    }
    setBusy(label);
    const result = await requestJson(`/api/moon/v3/admin/requests/${encodeURIComponent(requestRowKey(selectedRequest))}${path}`, options);
    setResult(result.ok, result.ok ? `${label} complete.` : requestActionMessage(label, result), category);
    if (result.ok || result.status === 409) {
      await refresh();
    }
    setBusy("");
    return result;
  };

  const searchMetadata = async () => {
    const normalizedQuery = normalizeString(sourceQuery, selectedRequest?.title || "");
    if (!normalizedQuery) {
      setResult(false, "Enter a title before searching metadata.");
      return;
    }
    const snapshot=resolverResetKeyRef.current;
    setBusy("metadata-search");
    const result = await requestJson(`/api/moon/v3/admin/requests/metadata-search?query=${encodeURIComponent(normalizedQuery)}`);
    setBusy("");
    if(snapshot!==resolverResetKeyRef.current)return;
    if (!result.ok) {
      setMetadataResults([]);
      setResult(false, result.payload?.error || "Metadata search failed.");
      return;
    }
    const results = normalizeArray(result.payload?.results);
    setMetadataResults(results);
    setResult(true, `Found ${results.length} metadata result${results.length === 1 ? "" : "s"}.`);
  };

  const loadDownloadOptions = async (metadata) => {
    setDownloadOptions([]);
    setSelectedMetadata(metadata);
    setSelectedDownload(null);
    const snapshot=resolverResetKeyRef.current;
    setBusy("source-search");
    const result = await requestJson("/api/moon/v3/admin/requests/download-options", {
      method: "POST",
      json: {
        query: sourceQuery || selectedRequest?.title || "",
        selectedMetadata: metadata
      }
    });
    setBusy("");
    if(snapshot!==resolverResetKeyRef.current)return;
    if (!result.ok) {
      setDownloadOptions([]);
      setResult(false, result.payload?.error || "Source lookup failed.");
      return;
    }
    const results = normalizeArray(result.payload?.results);
    setDownloadOptions(results);
    setSelectedDownload(selectSingleDownloadOption(results));
    setResult(Boolean(results.length), results.length ? `Found ${results.length} source option${results.length === 1 ? "" : "s"}.` : "No enabled download source matched this metadata.");
  };

  const reviewOrder = visibleRequests.filter(r=>requestMatchesTab(r,"pending")).map(requestRowKey);
  const nextId = reviewOrder[reviewOrder.indexOf(selectedId)+1] || reviewOrder.find(id=>id!==selectedId);
  const approveSelected = async (advance=false) => {
    const result = await runRequestAction("Approve", "/approve", {
      method: "POST",
      json: {
        query: sourceQuery,
        comment: "Approved by staff.",
        expectedRevision: selectedRevision,
        selectedMetadata: selectedMetadata || selectedRequest?.details?.selectedMetadata,
        selectedDownload
      }
    }, "job");
    if (advance && result?.ok) setSelectedId(current=>current===selectedId ? nextId || "" : current);
  };

  const overrideSelected = async () => {
    await runRequestAction("Override", "/override", {
      method: "POST",
      json: {
        query: sourceQuery,
        notes: selectedRequest?.notes || "",
        expectedRevision: selectedRevision,
        selectedMetadata: selectedMetadata || selectedRequest?.details?.selectedMetadata,
        selectedDownload: selectedDownload || null
      }
    });
  };

  const denySelected = async () => {
    await runRequestAction("Deny", "/deny", {
      method: "POST",
      json: {comment: denyComment, expectedRevision: selectedRevision}
    });
  };

  if(loading)return <section className="admin-panel" role="status">Loading requests…</section>;
  const row=selectedRequest, editable=row && canWrite && requestMatchesTab(row,"pending");
  const current=row && draftKey===selectedId+":"+selectedRevision;
  const canQueue=editable && current && !row.libraryTitle && row.libraryChecked!==false &&
    selectedDownload?.titleUrl && selectedMetadata?.providerSeriesId && selectedDownload.nsfw!==true;
  const choose=id=>{setSelectedId(id);setDetail(true);setFlash("");};
  const options=selectedDownload && !downloadOptions.some(o=>requestDownloadKey(o)===requestDownloadKey(selectedDownload))
    ? [selectedDownload,...downloadOptions] : downloadOptions;
  const button="admin-button", action="admin-button solid";
  return <section className={style.page} aria-busy={Boolean(busy)}>
    <div className={style.tabs}>{requestTabs.map(t=><button key={t.id} aria-pressed={tab===t.id} disabled={!!busy} onClick={()=>{setTab(t.id);setDetail(false);}}>
      {t.label} <span>{filtered.filter(r=>requestMatchesTab(r,t.id)).length}</span></button>)}</div>
    <div className={style.filters}>
      <input type="search" aria-label="Search requests" placeholder="Search title, requester or ID" value={query} disabled={!!busy} onChange={e=>setQuery(e.target.value)}/>
      <select aria-label="Library type" disabled={!!busy} value={type} onChange={e=>setType(e.target.value)}><option value="">All types</option>{["Manga","Manhwa","Manhua","OEL"].map(t=><option key={t} value={t.toLowerCase()}>{t}</option>)}</select>
      <select aria-label="Request origin" disabled={!!busy} value={origin} onChange={e=>setOrigin(e.target.value)}><option value="">All origins</option>{[...new Set(requests.map(r=>r.source))].map(v=><option key={v} value={v}>{v==="moon"?"Website":v==="discord"?"Discord":v}</option>)}</select>
    <button className={button} onClick={()=>refresh()} disabled={refreshing||!!busy}>{refreshing?"Refreshing…":"Refresh inbox"}</button></div>
    {error && <AdminActionBanner tone="bad">{error}</AdminActionBanner>}
    {flash && <AdminActionBanner tone={flashTone}>{flash}</AdminActionBanner>}
    {live.stale && busy && <p role="status">An update is waiting. The inbox will refresh after this action.</p>}
    <div className={style.split}>
      <div className={style.list}>{visibleRequests.map(r=><button key={requestRowKey(r)} disabled={!!busy} aria-current={selectedId===requestRowKey(r)} onClick={()=>choose(requestRowKey(r))}>
        <RequestCover request={r}/><span><strong>{r.title}</strong>
        <small>{r.requestType} · {r.requestedBy?.username || "Reader"} · {r.source==="moon"?"Web":r.source}</small>
        <small>#{r.id} · {formatDate(r.createdAt)}</small>
        <b>{r.libraryTitle?"In library":requestMatchesTab(r,"attention")?"Needs attention":requestMatchesTab(r,"needsReview")?"Needs a match":r.status}</b></span>
      </button>)}
      {!visibleRequests.length && <p>No matching requests.</p>}</div>
      {row && current && <article className={style.review} data-open={detail}>
        <button className={style.back} disabled={!!busy} onClick={()=>setDetail(false)}>← Back to requests</button>
        <header><small>REQUEST #{row.id} · {row.requestType}</small><AdminStatusBadge>{row.status}</AdminStatusBadge></header>
        <div className={style.hero}><RequestCover request={row}/><div><h2>{row.title}</h2>
          <p>Requested by <strong>{row.requestedBy?.username || row.requestedBy?.discordUserId}</strong> · {formatDate(row.createdAt)}</p>
          {row.notes && <blockquote>{row.notes}</blockquote>}
          <small>{[selectedMetadata?.releaseLabel,selectedMetadata?.author,selectedMetadata?.status].filter(Boolean).join(" · ")}</small>
          {row.libraryTitle?<a href={row.libraryTitle.linkUrl}>Already in library · Open title ↗</a>:
            editable && <p>{row.libraryChecked?"No matching edition in the library":"Library check unavailable"}</p>}
        </div></div>
        {editable && <fieldset disabled={!!busy || !!error || !current}>
          {row.libraryTitle && !row.libraryTitle.partial && <button className={action} onClick={()=>runRequestAction("Link existing edition","/link-library",{method:"POST",json:{titleId:row.libraryTitle.id,expectedRevision:selectedRevision}})}>Verify & link existing edition</button>}
          <header><h3>Edition & source</h3><button className={button} disabled={!actions.canRefreshSources} onClick={()=>runRequestAction("Refresh sources","/refresh-sources",{method:"POST",json:{expectedRevision:selectedRevision}})}>Refresh sources</button></header>
          <p>{selectedMetadata?.title || "Choose a metadata match"} · {selectedMetadata?.provider}</p>
          <div className={style.options}>{options.map((o,i)=><SourceCard key={i} entry={o} selected={!!selectedDownload && requestDownloadKey(o)===requestDownloadKey(selectedDownload)} onPick={setSelectedDownload}/>)}</div>
          {!options.length && <p>No saved source. Check availability or compare another edition.</p>}
          <details open={!selectedMetadata}><summary>Compare other editions</summary>
            <div className={style.filters}><input aria-label="Edition title" value={sourceQuery} onChange={e=>setSourceQuery(e.target.value)}/><button className={button} onClick={searchMetadata}>Search</button></div>
            <div className={style.options}>{metadataResults.map((entry,i)=><SourceCard key={i} kind="edition" entry={entry} selected={entry.provider===selectedMetadata?.provider && entry.providerSeriesId===selectedMetadata?.providerSeriesId} onPick={loadDownloadOptions}/>)}</div>
            {actions.canOverride && <button className={button} disabled={!selectedMetadata} onClick={overrideSelected}>Save corrected snapshot</button>}
          </details>
          <div className={style.bar}>
            <button className={action} disabled={!canQueue} onClick={()=>approveSelected()}>Approve & queue</button>
            <button className={button} disabled={!canQueue||!nextId} onClick={()=>approveSelected(true)}>Approve & next</button>
            <button className={button} disabled={!nextId} onClick={()=>choose(nextId)}>Skip</button>
          </div>
          <details><summary>Decline request</summary>
            <textarea aria-label="Reason sent to reader" maxLength={600} value={denyComment} placeholder="Explain the decision to the reader" onChange={e=>setDenyComment(e.target.value)}/>
            <button className={button} disabled={!denyComment.trim()} onClick={denySelected}>Deny and notify reader</button>
          </details>
        </fieldset>}
        {requestMatchesTab(row,"attention") && <div><p>Check the existing task before retrying. No second download will be started here.</p>
          <a href="/admin/activity/queue">Inspect queue & recovery →</a>
          {canWrite && row.details?.dispatch && row.status==="pending" && <button className={button} disabled={!!busy} onClick={()=>runRequestAction("Reconcile","/approve",{method:"POST",json:{expectedRevision:selectedRevision}})}>Check for queued task</button>}</div>}
        <StaffNote key={selectedId} request={row} canWrite={editable}/>
        <details><summary>History & details</summary><RequestDetailGrid request={row}/>
          {normalizeArray(row.timeline).map((event,i)=><p key={i}>{formatDate(event.at||event.createdAt||event.timestamp)} · {event.message||event.type||event.eventType}</p>)}
        </details>
      </article>}
    </div>
  </section>;
};

export default RequestsPage;

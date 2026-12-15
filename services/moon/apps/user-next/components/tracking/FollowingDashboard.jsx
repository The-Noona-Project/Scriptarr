"use client";
/** @file Independent update inbox, followed titles, and saved-for-later shelves. */
import {useCallback,useState} from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import {requestJson,useMoonJson} from "../../lib/api.js";
import {useMoonChrome} from "../MoonChromeContext.jsx";
import {AuthRequiredView,EmptyView,ErrorView,LoadingView} from "../StateView.jsx";
import CatalogueArtCard from "../catalogue/CatalogueArtCard.jsx";
import "../../app/catalogue-overview.css";
const CatalogueInfoPanel=dynamic(()=>import("../catalogue/CatalogueInfoPanel.jsx"),{ssr:false});
import CoverImage from "../CoverImage.jsx";
import {buildTitlePathForTitle,buildReaderPathForTitle} from "../../lib/titleRoutes.js";
import {formatDate} from "../../lib/date.js";
import {useTrackingPage} from "./useTrackingPage.js";
const tabs=[{id:"updates",label:"Updates"},{id:"following",label:"Following"},{id:"saved",label:"Saved for later"}];
const types=["manga","manhwa","manhua","oel"];

/** Render reader actions with duplicate-click protection and shared canonical membership. */
function ShelfEntry({entry,tab,act,onInfo}) {
  const [busy,setBusy]=useState(false),title=entry.title,chapters=entry.chapters||[],snapshot={titleId:entry.titleId,sequence:Math.max(0,...chapters.map(c=>c.snapshotSequence||c.sequence))};
  const run=async(path,method,json)=>{if(busy)return;setBusy(true);await act(path,method,json);setBusy(false);};
  const controls=<div className="moon-tracking-actions">
    {tab==="saved"?<><button type="button" disabled={busy||title.unavailable||entry.following} onClick={()=>run("/api/moon-v3/user/following","POST",{titleId:entry.titleId})}>{entry.following?"Following":"Follow title"}</button><button type="button" disabled={busy} onClick={()=>run(`/api/moon-v3/user/saved-titles/${entry.titleId}`,"DELETE")}>Remove saved</button></>:<>
      <label className="moon-tracking-check"><input type="checkbox" checked={entry.dmEnabled} disabled={busy||title.unavailable} onChange={e=>run(`/api/moon-v3/user/following/${entry.titleId}/preferences`,"PATCH",{enabled:e.target.checked})}/>Chapter DMs</label>
      <button type="button" disabled={busy} onClick={()=>run(`/api/moon-v3/user/following/${entry.titleId}`,"DELETE")}>Unfollow</button>
      {entry.dmStatus==="blocked"?<button type="button" disabled={busy} onClick={()=>run("/api/moon-v3/user/following/retry-dms","POST",{})}>Retry blocked DMs</button>:null}
      {entry.dmStatus==="blocked"?<small>Discord couldn’t deliver a DM. Allow DMs from the server, then retry.</small>:entry.dmStatus==="ambiguous"?<small>Delivery needs reconciliation. We won’t resend an uncertain message.</small>:null}
    </>}
  </div>;
  if(tab!=="updates")return <article className="moon-shelf-entry"><CatalogueArtCard title={title} onInfo={onInfo}/>{title.unavailable?<p>Currently unavailable. Your saved state is preserved.</p>:null}{controls}</article>;
  const count=chapters[0]?.totalCount||chapters.length,first=chapters[0],last=chapters.at(-1);
  return <article className="moon-tracking-row moon-update-row"><Link className="moon-tracking-cover" href={buildTitlePathForTitle(title)}><CoverImage title={title.title} coverUrl={title.coverUrl} coverThumbUrl={title.coverThumbUrl} fallbackClassName="moon-tracking-cover-fallback"/></Link><div className="moon-tracking-copy">
    <span className="moon-kicker">{title.libraryTypeLabel||title.libraryTypeSlug} · {count} new {count===1?"chapter":"chapters"}</span><h2><Link href={buildTitlePathForTitle(title)}>{title.title}</Link></h2>
    <p>{first?.label||`Chapter ${first?.chapterNumber}`}{count>1?` – ${first?.lastChapterLabel||last?.label||`Chapter ${last?.chapterNumber}`}`:""}</p><p className="moon-muted">Ready {formatDate(first?.readyAt,{includeTime:true})}</p>
    <div className="moon-tracking-actions">{first?<Link className="moon-button is-primary" href={buildReaderPathForTitle(title,first.chapterId)}>Read new →</Link>:null}<button type="button" disabled={busy} onClick={()=>run("/api/moon-v3/user/following/seen","POST",{snapshots:[snapshot]})}>Mark seen</button></div>
    <details><summary>See new chapters</summary><div className="moon-update-chapters">{chapters.map(c=><Link key={c.chapterId} href={buildReaderPathForTitle(title,c.chapterId)}>{c.label||`Chapter ${c.chapterNumber}`}</Link>)}{count>chapters.length?<Link href={buildTitlePathForTitle(title)}>Showing {chapters.length} of {count} · View all chapters →</Link>:null}</div></details>{controls}
  </div></article>;
}

/** Show independent seen state and per-title DMs without changing chapter read progress. */
export default function FollowingDashboard({initialSearchParams={}}) {
  const {auth,loaded,loginUrl}=useMoonChrome(),{filters,search,setSearch,change,query}=useTrackingPage("/following",initialSearchParams,"updates");
  const {loading,refreshing,error,status,data,refresh}=useMoonJson(`/api/moon-v3/user/following/dashboard?${query}`,{enabled:Boolean(loaded&&auth),keepPreviousData:true});
  const [notice,setNotice]=useState(""),[mutating,setMutating]=useState(false),[info,setInfo]=useState(null);
  const closeInfo=useCallback(()=>setInfo(null),[]);
  const act=async(path,method,json)=>{setMutating(true);try{const result=await requestJson(path,{method,json:json?{...json,requestId:crypto.randomUUID()}:json});setNotice(result.ok?"Updated.":result.payload?.error||"Could not save that change.");if(result.ok)await refresh();}finally{setMutating(false);}};
  const snapshots=(data?.entries||[]).map(e=>({titleId:e.titleId,sequence:Math.max(0,...(e.chapters||[]).map(c=>c.snapshotSequence||c.sequence))}));
  if(!loaded||loading&&!data)return <LoadingView label="Loading your followed titles…"/>;
  if(!auth||status===401)return <AuthRequiredView loginUrl={loginUrl}/>;
  if(status===403)return <ErrorView detail="You do not have access to these titles."/>;
  if(error&&!data)return <ErrorView detail={error} onRetry={refresh}/>;
  return <div className="moon-tracking-page"><header className="moon-tracking-heading"><div><span className="moon-kicker">Your reading radar</span><h1>Following</h1><p>Catch new chapters, manage your follows, and keep titles for later.</p></div><Link className="moon-button" href="/library">Browse library →</Link></header>
    <section className="moon-panel moon-tracking-toolbar"><div className="moon-tracking-tabs" aria-label="Following sections">{tabs.map(t=><button type="button" key={t.id} className={filters.tab===t.id?"is-active":""} aria-pressed={filters.tab===t.id} onClick={()=>change({tab:t.id})}>{t.label}</button>)}</div>
      <div className="moon-tracking-filters"><input aria-label="Search followed or saved titles" type="search" value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search your titles"/><select aria-label="Following library type" value={filters.type} onChange={e=>change({type:e.target.value})}><option value="">All types</option>{types.map(t=><option key={t} value={t}>{t==="oel"?"OEL":t[0].toUpperCase()+t.slice(1)}</option>)}</select><select aria-label="Sort followed titles" value={filters.sort} onChange={e=>change({sort:e.target.value})}><option value="recent">Recently updated</option><option value="title">A–Z</option></select><button type="button" onClick={refresh} disabled={refreshing}>Refresh</button></div>
      {filters.tab==="following"?<label className="moon-tracking-check"><input type="checkbox" checked={data?.defaultDmEnabled!==false} disabled={mutating} onChange={e=>act("/api/moon-v3/user/following/preferences","PATCH",{enabled:e.target.checked})}/>Enable chapter DMs for future follows <small>Existing title settings stay as chosen.</small></label>:null}
      {filters.tab==="updates"?<div className="moon-tracking-actions"><p className="moon-muted">New since you last marked updates seen. Reading history is separate.</p><button type="button" disabled={!snapshots.length||mutating||refreshing} onClick={()=>act("/api/moon-v3/user/following/seen","POST",{snapshots})}>Mark this page seen</button></div>:null}
    </section>
    <div aria-live="polite">{notice?<p className="moon-tracking-notice">{notice}</p>:null}{error?<p role="alert">{error} <button type="button" onClick={refresh}>Retry</button></p>:null}</div>
    <section aria-label={tabs.find(t=>t.id===filters.tab)?.label} aria-busy={refreshing} className={filters.tab==="updates"?"moon-panel moon-tracking-list":"moon-follow-grid"}>
      {data?.entries?.length?data.entries.map(entry=><ShelfEntry key={`${filters.tab}:${entry.titleId}`} entry={entry} tab={filters.tab} act={act} onInfo={setInfo}/>):<EmptyView title={filters.tab==="updates"?"You’re caught up":filters.tab==="saved"?"Nothing saved yet":"Nothing followed yet"} detail={filters.tab==="updates"?"Newly ready chapters from titles you follow will appear here.":"Browse the library to follow titles or save them for later."}/>}
    </section>
    <nav className="moon-tracking-pagination" aria-label="Following pages"><span>{data?.pageInfo?.total??0} titles</span>{filters.cursor!=="0"?<button type="button" onClick={()=>change({cursor:String(Math.max(0,Number(filters.cursor)-20))})}>Previous</button>:null}{data?.pageInfo?.hasMore?<button type="button" onClick={()=>change({cursor:data.pageInfo.nextCursor})}>Next</button>:null}</nav>
    {info?<CatalogueInfoPanel title={info} onClose={closeInfo}/>:null}
  </div>;
}

"use client";
/** @file Reader request dashboard with compact progress and explicit participation controls. */
import {useEffect,useState} from "react";
import dynamic from "next/dynamic";
import RequestCard from "./RequestCard.jsx";
import {requestJson,useMoonJson} from "../../lib/api.js";
import {useMoonChrome} from "../MoonChromeContext.jsx";
import {AuthRequiredView,EmptyView,ErrorView,LoadingView} from "../StateView.jsx";
import TrackingDialog from "./TrackingDialog.jsx";
import {useTrackingPage} from "./useTrackingPage.js";
const RequestWizard=dynamic(()=>import("./RequestWizard.jsx"),{loading:()=> <p>Loading title search…</p>});
const types=["manga","manhwa","manhua","oel"];

/** Display owned and explicitly tracked requests without loading a global request list. */
export default function RequestDashboard({initialSearchParams={}}) {
  const {auth,loaded,loginUrl}=useMoonChrome(),{filters,search,setSearch,change,query}=useTrackingPage("/myrequests",initialSearchParams);
  const {loading,refreshing,error,status,data,refresh}=useMoonJson(`/api/moon-v3/user/requests/dashboard?${query}`,{enabled:Boolean(loaded&&auth),keepPreviousData:true});
  const [wizard,setWizard]=useState(initialSearchParams.new==="1"),[notice,setNotice]=useState("");
  useEffect(()=>{
    if(!auth||filters.tab!=="active")return;
    const tick=()=>{if(document.visibilityState==="visible"&&!refreshing)void refresh();};
    const timer=setInterval(tick,30000);
    document.addEventListener("visibilitychange",tick);
    return ()=>{clearInterval(timer);document.removeEventListener("visibilitychange",tick);};
  },[auth,filters.tab,refresh,refreshing]);
  const act=async(path,method,json)=>{const result=await requestJson(path,{method,json:json?{...json,requestId:crypto.randomUUID()}:json});setNotice(result.ok?"Request updated.":result.payload?.error||"Could not update this request.");if(result.ok)await refresh();};
  if(!loaded||loading&&!data)return <LoadingView label="Loading your requests…"/>;
  if(!auth||status===401)return <AuthRequiredView loginUrl={loginUrl}/>;
  if(status===403)return <ErrorView detail="You do not have access to requests."/>;
  if(error&&!data)return <><ErrorView detail={error}/><button type="button" onClick={refresh}>Retry</button></>;
  return <div className="moon-tracking-page request-hub"><header className="moon-tracking-heading"><div><h1>My Requests</h1></div>{data?.canRequest?<button type="button" className="moon-button is-primary" onClick={()=>setWizard(true)}>＋ Request a title</button>:null}</header>
    <section className="moon-panel moon-tracking-toolbar"><div className="moon-tracking-tabs" aria-label="Request status">{["active","completed","closed"].map(tab=><button key={tab} type="button" aria-pressed={filters.tab===tab} className={filters.tab===tab?"is-active":""} onClick={()=>change({tab})}>{tab==="completed"?"Ready to read":tab[0].toUpperCase()+tab.slice(1)} <small>{data?.tabs?.[tab]??0}</small></button>)}</div>
      <div className="moon-tracking-filters"><input aria-label="Search your requests" type="search" value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search your requests"/><select aria-label="Request library type" value={filters.type} onChange={e=>change({type:e.target.value})}><option value="">All types</option>{types.map(t=><option key={t} value={t}>{t==="oel"?"OEL":t[0].toUpperCase()+t.slice(1)}</option>)}</select><button type="button" disabled={refreshing} onClick={refresh}>{refreshing?"Refreshing…":"Refresh"}</button></div>
    </section>
    <div aria-live="polite">{notice?<p className="moon-tracking-notice">{notice}</p>:null}{error?<p role="alert">{error} <button type="button" onClick={refresh}>Retry</button></p>:null}</div>
    <section className="moon-panel moon-tracking-list" aria-label="Your requests" aria-busy={refreshing}>{data?.requests?.length?data.requests.map((entry,index)=><RequestCard priority={index<3} key={entry.id} entry={entry} act={act}/>):<EmptyView title="No requests here yet" detail="Request a title, or track an existing request to follow its progress."/>}</section>
    <nav className="moon-tracking-pagination" aria-label="Request pages"><span>{data?.pageInfo?.total??0} results</span>{filters.cursor!=="0"?<button type="button" onClick={()=>change({cursor:String(Math.max(0,Number(filters.cursor)-20))})}>Previous</button>:null}{data?.pageInfo?.hasMore?<button type="button" onClick={()=>change({cursor:data.pageInfo.nextCursor})}>Next</button>:null}</nav>
    {wizard&&data?.canRequest?<TrackingDialog title="Request a title" onClose={()=>setWizard(false)}><RequestWizard onDone={message=>{setWizard(false);setNotice(message);change({tab:"active"});void refresh();}}/></TrackingDialog>:null}
  </div>;
}

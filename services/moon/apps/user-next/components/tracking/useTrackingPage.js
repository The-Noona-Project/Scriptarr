"use client";
/** @file URL-owned page state shared by request and following dashboards. */
import {useEffect,useState} from "react";

/** Keep history navigation, search, tabs, and bounded page cursors in the URL. */
export const useTrackingPage = (path,initial={},defaultTab="active") => {
  const normalize=value=>({tab:(defaultTab==="active"?["active","completed","closed"]:["updates","following","saved"]).includes(value.tab)?value.tab:defaultTab,
    q:String(value.q||"").slice(0,200),type:["manga","manhwa","manhua","oel"].includes(value.type)?value.type:"",sort:value.sort==="title"?"title":"recent",cursor:String(Math.max(0,Number.parseInt(value.cursor,10)||0))});
  const [filters,setFilters]=useState(()=>normalize(initial)),[search,setSearch]=useState(initial.q||"");
  useEffect(()=>{const timer=setTimeout(()=>setFilters(current=>current.q===search?current:{...current,q:search,cursor:"0"}),250);return()=>clearTimeout(timer);},[search]);
  useEffect(()=>{const params=new URLSearchParams(Object.entries(filters).filter(([,value])=>value&&value!=="0"));window.history.replaceState(window.history.state,"",`${path}?${params}`);},[filters,path]);
  useEffect(()=>{const restore=()=>{const next=normalize(Object.fromEntries(new URLSearchParams(window.location.search)));setSearch(next.q);setFilters(next);};window.addEventListener("popstate",restore);return()=>window.removeEventListener("popstate",restore);},[]);
  const change=patch=>{window.history.pushState(window.history.state,"",window.location.href);setFilters(current=>({...current,...patch,cursor:patch.cursor||"0"}));};
  return {filters,search,setSearch,change,query:new URLSearchParams({...filters,pageSize:"20"}).toString()};
};

"use client";
/** @file Authorized cover image with bounded recovery after transient failures. */
import {useCallback, useEffect, useRef, useState} from "react";

/** Render stable artwork without falling through to an unauthenticated provider URL.
 * @param {{title?:string,coverUrl?:string,coverThumbUrl?:string,fallbackClassName:string,className?:string,loading?:"eager"|"lazy"}} props Image options.
 * @returns {import("react").ReactNode} Artwork or accessible retry state.
 */
export const CoverImage = ({title="Title",coverUrl="",coverThumbUrl="",fallbackClassName,className="",loading="lazy"}) => {
  const source=coverThumbUrl||coverUrl;
  const [failed,setFailed]=useState(false),[nonce,setNonce]=useState(0),[denied,setDenied]=useState(false);
  const attempts=useRef(0),timer=useRef(null),generation=useRef(0),probing=useRef(false);
  const reset=useCallback(()=>{clearTimeout(timer.current);attempts.current=0;setFailed(false);setNonce(n=>n+1);},[]);
  useEffect(()=>{generation.current++;probing.current=false;setDenied(false);reset();return()=>{generation.current++;clearTimeout(timer.current);};},[source,reset]);
  useEffect(()=>{const online=()=>{if(!denied)reset();};window.addEventListener("online",online);return()=>window.removeEventListener("online",online);},[denied,reset]);
  const handleError=async()=>{
    if(probing.current)return;
    probing.current=true;
    const current=generation.current;
    let status=0;
    try {const response=await fetch(source,{method:"HEAD",cache:"no-store",signal:AbortSignal.timeout(10000)});status=response.status;}catch{}
    if(current!==generation.current)return;
    probing.current=false;
    if(status===401||status===403){setDenied(true);setFailed(true);return;}
    if((status===0||status===200||status===405||status>=500)&&attempts.current<2){
      attempts.current++;timer.current=setTimeout(()=>{if(current===generation.current)setNonce(n=>n+1);},attempts.current===1?1000:3000);
    }else setFailed(true);
  };
  if(!source||failed)return <span className={fallbackClassName} role={source&&!denied?"button":undefined} tabIndex={source&&!denied?0:undefined} aria-label={source&&!denied?`Retry ${title} cover`:`${title} cover unavailable`} onClick={event=>{if(source&&!denied){event.preventDefault();event.stopPropagation();reset();}}} onKeyDown={event=>{if(source&&!denied&&["Enter"," "].includes(event.key)){event.preventDefault();event.stopPropagation();reset();}}}><span>{String(title||"?").trim().charAt(0).toUpperCase()||"?"}</span>{source&&!denied?<small>Retry cover</small>:null}</span>;
  return <img key={`${source}:${nonce}`} className={className||undefined} src={source} alt={`${title} cover`} loading={loading} fetchPriority={loading==="eager"?"high":"auto"} decoding="async" referrerPolicy="no-referrer" onError={handleError}/>;
};
export default CoverImage;

"use client";
/** @file Native modal with keyboard containment and focus restoration. */
import {useEffect,useRef} from "react";

/** Render a dialog only while its owning page selects it. */
export default function TrackingDialog({title,onClose,children}) {
  const ref=useRef(null);
  useEffect(()=>{const node=ref.current,previous=document.activeElement;node.showModal();const old=document.body.style.overflow;document.body.style.overflow="hidden";
    return()=>{node.close();document.body.style.overflow=old;previous?.focus?.();};},[]);
  return <dialog className="moon-tracking-dialog" ref={ref} aria-labelledby="tracking-dialog-title" onCancel={event=>{event.preventDefault();onClose();}}>
    <header><h2 id="tracking-dialog-title">{title}</h2><button type="button" aria-label="Close dialog" onClick={onClose}>×</button></header>{children}
  </dialog>;
}

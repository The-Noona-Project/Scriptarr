"use client";
import {useState,useEffect} from "react";

/**
 * @file Non-blocking loading overlay for the Moon user app.
 */

/**
 * Render the non-blocking loading overlay for user pages.
 *
 * @param {{active: boolean, label?: string}} props
 * @returns {import("react").ReactNode}
 */
export const GlobalLoadingOverlay = ({active, label = "Loading page."}) => {
  const [visible,setVisible]=useState(false);
  useEffect(()=>{
    if(!active){setVisible(false);return;}
    const timer=setTimeout(()=>setVisible(true),350);
    return ()=>clearTimeout(timer);
  },[active]);
  if (!active || !visible) {
    return null;
  }
  return (
    <div className="moon-global-loading-overlay" role="status" aria-live="polite" aria-label={label}>
      <div aria-hidden="true" style={{position:"fixed",inset:"0 0 auto",height:3,background:"linear-gradient(90deg,transparent,#ffc568,transparent)",pointerEvents:"none"}} />
    </div>
  );
};

export default GlobalLoadingOverlay;

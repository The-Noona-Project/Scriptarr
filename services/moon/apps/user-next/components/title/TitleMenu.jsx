"use client";
/** @file Keyboard and outside-click dismissal for title action disclosures. */
import {useEffect, useRef, useState} from "react";
import {TitleIcon} from "./TitleIcon.jsx";

/** Render a native action disclosure without trapping focus or nesting links.
 * @param {{label?: string, children: import("react").ReactNode, compact?: boolean}} props Menu contents.
 * @returns {import("react").ReactNode} Dismissible disclosure.
 */
export const TitleMenu = ({label = "More", children, compact = false}) => {
  const ref = useRef(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return undefined;
    const dismiss = event => {if (ref.current && !ref.current.contains(event.target)) ref.current.open = false;};
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);
  return <details className={`moon-title-menu${compact ? " is-compact" : ""}`} ref={ref} onToggle={event => setOpen(event.currentTarget.open)} onKeyDown={event => {
    if (event.key === "Escape") {event.currentTarget.open = false; event.currentTarget.querySelector("summary")?.focus();}
  }}>
    <summary aria-label={compact ? label : undefined}><TitleIcon name="more" />{!compact && <>{label}<TitleIcon name="chevron" /></>}</summary>
    <div className="moon-title-menu-items" onClick={event => {
      if (event.target.closest("button,a")) ref.current.open = false;
    }}>{children}</div>
  </details>;
};

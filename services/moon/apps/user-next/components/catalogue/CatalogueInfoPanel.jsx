"use client";
/** @file Native modal quick details from the already-authorized compact card payload. */
import {useEffect, useId, useRef} from "react";
import Link from "../AppLink.jsx";
import CoverImage from "../CoverImage.jsx";
import {catalogueCardState} from "../../lib/catalogueCard.js";

/** Show cached compact details with native focus containment and no extra metadata requests.
 * @param {{title:object,onClose:Function}} props Selected card and dismiss callback.
 * @returns {import("react").ReactNode} Desktop side panel/mobile sheet.
 */
export const CatalogueInfoPanel = ({title, onClose}) => {
  const dialog = useRef(null), heading = useId(), state = catalogueCardState(title);
  useEffect(() => {
    const node = dialog.current, opener = document.activeElement, overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    node.showModal();
    return () => {
      node.close(); document.body.style.overflow = overflow;
      if (opener?.isConnected) opener.focus({preventScroll: true});
    };
  }, []);
  return <dialog ref={dialog} className="moon-catalogue-info-panel" aria-labelledby={heading} onClose={onClose}
    onClick={event => {if (event.target === event.currentTarget) {
      const bounds = event.currentTarget.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose();
    }}}>
    <div className="moon-catalogue-info-head"><span>{title.libraryTypeLabel || title.mediaType || "Title"}</span>
      <button type="button" className="moon-button" onClick={onClose} aria-label="Close title info" autoFocus>Close <span aria-hidden="true">×</span></button></div>
    <div className="moon-catalogue-info-hero"><CoverImage title={title.title} coverThumbUrl={title.coverThumbUrl} coverUrl={title.coverUrl}
      fallbackClassName="moon-catalogue-cover-fallback" /><div><h2 id={heading}>{title.title || "Untitled"}</h2>
      {title.author ? <p className="moon-muted">{title.author}</p> : null}<p>{state.readyLabel}</p>
      {state.preparationLabel ? <p className="moon-catalogue-card-status">{state.preparationLabel}</p> : null}</div></div>
    <h3>Summary</h3><p className="moon-catalogue-info-summary">{title.summary || "A summary is not available yet."}</p>
    {Array.isArray(title.tags) && title.tags.length ? <><h3>Tags</h3><ul className="moon-catalogue-info-tags">{title.tags.map(tag => <li key={tag}>{tag}</li>)}</ul></> : null}
    <div className="moon-catalogue-info-actions">{state.readerHref !== state.titleHref ? <Link href={state.readerHref} className="moon-button is-primary">{state.actionLabel}</Link> : null}
      <Link href={state.titleHref} className="moon-button">Open title &amp; full details</Link></div>
  </dialog>;
};
export default CatalogueInfoPanel;

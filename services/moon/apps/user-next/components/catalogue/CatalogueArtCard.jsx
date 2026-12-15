/** @file Cover-led catalogue card with separate reading, title and Info targets. */
import Link from "../AppLink.jsx";
import CoverImage from "../CoverImage.jsx";
import {catalogueCardState} from "../../lib/catalogueCard.js";

/** Render a compact catalogue card without fetching title or chapter details.
 * @param {{title:object,priority?:boolean,onInfo:Function}} props Card data and panel action.
 * @returns {import("react").ReactNode} Cover card.
 */
export const CatalogueArtCard = ({title, priority = false, onInfo}) => {
  const state = catalogueCardState(title), name = title.title || "Untitled";
  return <article className="moon-catalogue-card">
    <Link href={state.readerHref} className="moon-catalogue-card-art" aria-label={`${state.actionLabel} for ${name}`}>
      <CoverImage title={name} coverUrl={title.coverUrl} coverThumbUrl={title.coverThumbUrl}
        fallbackClassName="moon-catalogue-cover-fallback" loading={priority ? "eager" : "lazy"} />
    </Link>
    <div className="moon-catalogue-card-copy">
      <span className="moon-catalogue-card-type">{title.libraryTypeLabel || title.mediaType || "Title"}</span>
      <Link href={state.titleHref} className="moon-catalogue-card-title" title={name}>{name}</Link>
      <span className="moon-catalogue-card-count">{state.readyLabel}</span>
      {state.preparationLabel ? <span className="moon-catalogue-card-status">{state.preparationLabel}</span>
        : state.actionLabel.startsWith("Continue ") ? <Link href={state.readerHref} className="moon-catalogue-card-status">{state.actionLabel}</Link> : null}
    </div>
    <button type="button" className="moon-catalogue-info" onClick={() => onInfo(title)} aria-label={`Info for ${name}`} aria-haspopup="dialog">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 10v7m0-11v1"/></svg>
    </button>
  </article>;
};
export default CatalogueArtCard;

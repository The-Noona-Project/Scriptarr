"use client";
/** @file Cover-led title summary shared across mobile, desktop and ultrawide. */
import {useState} from "react";
import CoverImage from "../CoverImage.jsx";
import {TitleSaveControl} from "../SavedTitles.jsx";
import {buildReaderPathForTitle} from "../../lib/titleRoutes.js";
import {TitleIcon} from "./TitleIcon.jsx";
import {TitleMenu} from "./TitleMenu.jsx";

/** Render source metadata and existing private reading controls.
 * @param {{title: any, following: boolean, primaryChapter: any, latestChapter: any, busy: boolean, onFollow: Function, onRead: Function, onReset: Function, onDetails: Function}} props Title state and existing actions.
 * @returns {import("react").ReactNode} Responsive title hero.
 */
export const TitleHero = ({title, following, primaryChapter, latestChapter, busy, onFollow, onRead, onReset, onDetails}) => {
  const [expanded, setExpanded] = useState(false);
  const total = Math.max(0, Number(title.userState?.totalAvailableChapters) || 0);
  const read = Math.min(total, Math.max(0, Number(title.userState?.readAvailableCount) || 0));
  const percent = total ? Math.round(read / total * 100) : 0;
  const tags = Array.isArray(title.tags) ? title.tags : [];
  const status = {completed: "Series completed", ongoing: "Ongoing series", active: "Ongoing series", hiatus: "On hiatus", cancelled: "Series cancelled"}[String(title.status).toLowerCase()] || title.status;
  return <section className="moon-title-detail-hero">
    <div className="moon-title-cover"><CoverImage title={title.title} coverUrl={title.coverUrl || ""} coverThumbUrl={title.coverThumbUrl || ""} fallbackClassName="moon-title-card-fallback" loading="eager" /></div>
    <div className="moon-title-heading">
      <h1>{title.title}</h1>
      <div className="moon-title-facts"><span>{title.libraryTypeLabel || title.mediaType}</span>{title.releaseLabel && <span>{title.releaseLabel}</span>}{status && <span>{status}</span>}</div>
    </div>
    <div className="moon-title-description">
      <p id="title-synopsis" className={`moon-title-synopsis${expanded ? " is-expanded" : ""}`}>{title.summary || "A description is not available for this title yet."}</p>
      {title.summary && <button className="moon-title-text-button" type="button" aria-expanded={expanded} aria-controls="title-synopsis" onClick={() => setExpanded(value => !value)}>{expanded ? "Read less" : "Read more"}<TitleIcon name="chevron" /></button>}
      {tags.length > 0 && <div className="moon-title-tags">{tags.slice(0, 3).map(tag => <span key={tag}>{tag}</span>)}{tags.length > 3 && <button type="button" onClick={onDetails} aria-label={`Show all ${tags.length} tags`}>+{tags.length - 3}</button>}</div>}
    </div>
    <div className="moon-title-reading-controls">
      <div className="moon-title-primary-actions">
        {primaryChapter ? <a className="moon-title-continue" href={buildReaderPathForTitle(title, primaryChapter.id)}><TitleIcon name="play" />{title.userState?.started ? "Continue" : "Start reading"}<span> · {primaryChapter.label || `Chapter ${primaryChapter.chapterNumber ?? "?"}`}</span></a> : <span className="moon-muted">No readable chapters yet</span>}
        <button type="button" className="moon-title-follow" onClick={onFollow} disabled={busy} aria-pressed={following}><TitleIcon name={following ? "check" : "plus"} />{following ? "Following" : "Follow"}</button>
        <TitleSaveControl key={title.id} titleId={title.id} compact />
        <TitleMenu>
          {latestChapter && <a href={buildReaderPathForTitle(title, latestChapter.id)}>Read latest</a>}
          <button type="button" onClick={onRead} disabled={busy || title.userState?.completed}>Mark title read</button>
          <button className="is-danger" type="button" onClick={onReset} disabled={busy || !title.userState?.started}>Reset reading progress</button>
        </TitleMenu>
      </div>
      <div className="moon-title-reading-progress"><div role="progressbar" aria-label="Chapters read" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={`${read} of ${total} chapters read`}><i style={{width: `${percent}%`}} /></div><span>{read} of {total} chapters read</span></div>
    </div>
  </section>;
};

/** @file Compact chapter navigation with independent selection and state actions. */
import {buildReaderPathForTitle} from "../../lib/titleRoutes.js";
import {formatDate} from "../../lib/date.js";
import {TitleIcon} from "./TitleIcon.jsx";

/** Render a chapter while preserving its canonical reader identity.
 * @param {{title: any, chapter: any, selecting: boolean, selected: boolean, busy: boolean, onSelect: Function, onReadState: Function}} props Chapter and private state actions.
 * @returns {import("react").ReactNode} Accessible chapter list row.
 */
export const TitleChapterRow = ({title, chapter, selecting, selected, busy, onSelect, onReadState}) => {
  const label = chapter.label || `Chapter ${chapter.chapterNumber ?? "?"}`;
  return <div className={`moon-title-chapter-row${selecting ? " is-selecting" : ""} ${chapter.read ? "is-read" : "is-unread"}`}>
    {selecting ? <input aria-label={`Select ${label}`} checked={selected} type="checkbox" onChange={event => onSelect(chapter.id, event.target.checked, event)} /> : <span className="moon-title-chapter-file"><TitleIcon name="file" /></span>}
    <a className="moon-title-chapter-read-link" href={buildReaderPathForTitle(title, chapter.id)} aria-label={`Read ${label}`}>
      <strong>{label}</strong><span className="moon-title-chapter-meta">{chapter.releaseDate && <span>{formatDate(chapter.releaseDate)}</span>}{chapter.pageCount > 0 && <span>{chapter.pageCount} pages</span>}</span><span className="moon-title-open-icon"><TitleIcon name="play" /></span>
    </a>
    <button type="button" className={`moon-title-state-chip ${chapter.read ? "is-read" : "is-unread"}`} onClick={() => onReadState(chapter.id, chapter.read ? "unread" : "read")} aria-label={`Mark ${label} ${chapter.read ? "unread" : "read"}`} disabled={busy}>{chapter.read ? "Read" : "Unread"}</button>
  </div>;
};

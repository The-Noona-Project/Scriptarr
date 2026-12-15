/** @file Reader-safe availability and navigation for compact catalogue cards. */
import {buildReaderPathForTitleTarget, buildTitlePathForTitle} from "./titleRoutes.js";
import {resolveReaderTargetLabel} from "./titleLabels.js";

/** Resolve readable counts independently from downloaded archives and title-wide ingest state.
 * @param {object} title Compact, authorized catalogue projection.
 * @returns {{readyCount:number,readyLabel:string,preparationLabel:string,readerHref:string,titleHref:string,actionLabel:string}} Card state.
 */
export const catalogueCardState = (title = {}) => {
  const readyCount = Math.max(0, Number.parseInt(String(title.ingestedChapterCount || 0), 10) || 0);
  const titleHref = buildTitlePathForTitle(title);
  const readable = readyCount > 0 && Boolean(title.readerTarget?.chapterId);
  const failed = title.ingestStatus === "failed";
  const preparing = ["pending", "running"].includes(title.ingestStatus);
  return {
    readyCount,
    readyLabel: `${readyCount} chapter${readyCount === 1 ? "" : "s"} ready`,
    preparationLabel: failed ? (readyCount ? "Some chapters unavailable" : "Not ready to read")
      : preparing || !readyCount ? (readyCount ? "Preparing more chapters" : "Preparing chapters") : "",
    readerHref: readable ? buildReaderPathForTitleTarget(title) : titleHref,
    titleHref,
    actionLabel: readable ? resolveReaderTargetLabel(title) : "Open title"
  };
};

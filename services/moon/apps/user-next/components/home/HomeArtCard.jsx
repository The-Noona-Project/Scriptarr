"use client";

/**
 * @file Cover-led homepage card for Moon's personalized shelf rows.
 */

import Link from "../AppLink.jsx";
import {HoverCard} from "../UiPrimitives.jsx";
import {buildReaderPath, buildTitlePath} from "../../lib/titleRoutes.js";
import {formatDate, formatProgress} from "../../lib/date.js";
import CoverImage from "../CoverImage.jsx";

const resolveTypeSlug = (item) => item?.libraryTypeSlug || item?.mediaType || "manga";
const resolveTitleId = (item) => item?.id || item?.titleId || item?.mediaId || "";
const resolveTitleHref = (item) => buildTitlePath(resolveTypeSlug(item), resolveTitleId(item));
const resolveArtHref = (item, shelfKind) => {
  const typeSlug = resolveTypeSlug(item);
  const titleId = resolveTitleId(item);
  const chapterId = item?.readerTarget?.chapterId || item?.bookmark?.chapterId || "";

  if (chapterId) {
    return buildReaderPath(typeSlug, titleId, chapterId);
  }

  return buildTitlePath(typeSlug, titleId);
};

const resolveStatusLine = (item, shelfKind) => {
  if (shelfKind === "bookshelf") {
    return item?.chapterLabel || item?.latestChapter || "Continue reading";
  }

  if (item?.latestChapter) {
    if (item?.ingestStatus && item.ingestStatus !== "ready") return "Preparing chapters";
    return `Latest ${item.latestChapter}`;
  }

  if (item?.releaseLabel) {
    return item.releaseLabel;
  }

  return item?.status || "In library";
};

const resolveMetaLine = (item, shelfKind) => {
  if (shelfKind === "bookshelf") {
    return `${formatProgress(item?.positionRatio || 0)} read`;
  }

  const chapterCount = Number.isInteger(item?.ingestedChapterCount) ? item.ingestedChapterCount
    : Number.parseInt(String(item?.chaptersDownloaded || item?.chapterCount || 0), 10) || 0;
  if (chapterCount > 0) {
    return `${chapterCount} chapter${chapterCount === 1 ? "" : "s"}`;
  }

  return item?.libraryTypeLabel || item?.mediaType || "Title";
};

/**
 * Render one art-first homepage card with a hover reveal.
 *
 * @param {{
 *   item: Record<string, any>,
 *   shelfKind: string,
 *   priority?: boolean,
 *   reveal?: boolean
 * }} props
 * @returns {import("react").ReactNode}
 */
export const HomeArtCard = ({item, shelfKind, priority = false, reveal = true}) => {
  const artHref = resolveArtHref(item, shelfKind);
  const titleHref = resolveTitleHref(item);
  const titleText = item?.title || "Untitled";
  const tags = Array.isArray(item?.tags) ? item.tags.filter(Boolean).slice(0, 3) : [];

  const card = (
        <article className="moon-home-art-card">
          <Link href={artHref} className="moon-home-art-card-art" aria-label={`Read ${titleText}`}>
            <CoverImage
              title={titleText}
              coverUrl={item?.coverUrl || ""}
              coverThumbUrl={item?.coverThumbUrl || ""}
              fallbackClassName="moon-home-art-card-fallback"
              loading={priority ? "eager" : "lazy"}
            />
            <div className="moon-home-art-card-shade" />
          </Link>
          <Link href={titleHref} className="moon-home-art-card-copy" aria-label={`Open ${titleText} title page`}>
            <span className="moon-home-art-card-status">{resolveStatusLine(item, shelfKind)}</span>
            <strong className="moon-home-art-card-title">{titleText}</strong>
            <span>{resolveMetaLine(item, shelfKind)}</span>
          </Link>
        </article>
  );
  if (!reveal) return card;
  return (
    <HoverCard
      trigger={card}
      className="moon-home-hover-card"
      direction="column"
      gap="10"
      placement="top-start"
      offsetDistance="12"
      border="neutral-alpha-medium"
      padding="20"
      background="surface"
      shadow="xl"
      radius="xl"
    >
      <span className="moon-kicker">{item?.libraryTypeLabel || item?.mediaType || "Title"}</span>
      <h3>{titleText}</h3>
      <p>{item?.summary || "A richer summary is still being gathered for this title."}</p>
      <div className="moon-home-hover-meta">
        <span>{resolveStatusLine(item, shelfKind)}</span>
        <span>{resolveMetaLine(item, shelfKind)}</span>
        <span>{formatDate(item?.updatedAt || item?.releaseLabel || item?.metadataMatchedAt)}</span>
      </div>
      {tags.length ? (
        <div className="moon-pill-row">
          {tags.map((tag) => (
            <span key={tag} className="moon-pill">{tag}</span>
          ))}
        </div>
      ) : null}
    </HoverCard>
  );
};

export default HomeArtCard;

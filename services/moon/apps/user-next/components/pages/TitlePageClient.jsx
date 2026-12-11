"use client";

import {TitleHero} from "../title/TitleHero.jsx";
import {TitleChapterRow} from "../title/TitleChapterRow.jsx";
import {TitleIcon} from "../title/TitleIcon.jsx";

/**
 * @file Chunked series detail page for Moon's Next user app.
 */

import {startTransition, useCallback, useEffect, useMemo, useRef, useState} from "react";
import {useRouter} from "next/navigation";
import dynamic from "next/dynamic";
import {requestJson, useMoonJson} from "../../lib/api.js";
import {clearPersistentMoonJsonCache} from "../../lib/persistentJsonCache.js";
import {buildReaderPathForTitle, buildTitlePathForTitle} from "../../lib/titleRoutes.js";
import {Flex} from "../UiPrimitives.jsx";
import {useMoonChrome} from "../MoonChromeContext.jsx";
import {AuthRequiredView, EmptyView, ErrorView} from "../StateView.jsx";
import {SourceMetadataDetails} from "../SourceMetadataDetails.jsx";

const CHAPTER_PAGE_SIZE = 40;
const CHAPTER_PAGE_SIZE_MAX = 100;
const normalizeString = (value) => String(value || "").trim();
const summaryFallback = {
  title: null,
  following: false,
  tagPreferences: {likedTags: [], dislikedTags: []},
  primaryChapter: null,
  latestChapter: null
};
const OnceSkeleton = dynamic(
  () => import("@once-ui-system/core/components/Skeleton").then((module) => module.Skeleton),
  {
    ssr: false,
    loading: () => <span className="moon-once-skeleton-fallback" />
  }
);
const OnceInfiniteScroll = dynamic(
  () => import("@once-ui-system/core/components/InfiniteScroll").then((module) => module.InfiniteScroll),
  {
    ssr: false
  }
);

const TitleHeroSkeleton = () => (
  <section className="moon-title-loading" aria-busy="true" aria-label="Loading title summary">
    <div className="moon-title-loading-cover" />
    <div className="moon-title-loading-copy"><span /><span /><span /><span /><div /></div>
  </section>
);

const ChapterRowsSkeleton = () => (
  <div className="moon-title-chapter-list" aria-busy="true" aria-label="Loading chapters">
    {Array.from({length: 8}).map((_, index) => (
      <div className="moon-title-chapter-row moon-title-chapter-row-skeleton" key={index}>
        <OnceSkeleton shape="circle" width="s" height="s" delay={(index % 4) + 1} />
        <div className="moon-title-chapter-main">
          <OnceSkeleton shape="line" width="l" height="s" delay={(index % 4) + 1} />
          <OnceSkeleton shape="line" width="m" height="xs" delay={(index % 4) + 2} />
        </div>
        <div className="moon-title-chapter-meta">
          <OnceSkeleton shape="line" width="s" height="xs" delay={(index % 4) + 1} />
          <OnceSkeleton shape="line" width="s" height="xs" delay={(index % 4) + 2} />
        </div>
      </div>
    ))}
  </div>
);

/**
 * Render the title page.
 *
 * @param {{titleId: string, typeSlug?: string}} props
 * @returns {import("react").ReactNode}
 */
export const TitlePageClient = ({titleId, typeSlug = ""}) => {
  const router = useRouter();
  const {auth, authError, authFailure, recovering: chromeRecovering, retrySession, branding, loaded: chromeLoaded = false, loginUrl} = useMoonChrome();
  const siteName = branding?.siteName || "Scriptarr";
  const {
    loading: summaryLoading,
    recovering: summaryRecovering,
    error: summaryError,
    status: summaryStatus,
    data: summaryData,
    refresh: refreshSummary,
    setData: setSummaryData
  } = useMoonJson(chromeLoaded && auth ? `/api/moon-v3/user/title/${encodeURIComponent(titleId)}/summary` : null, {
    enabled: Boolean(chromeLoaded && auth),
    fallback: summaryFallback,
    deps: [auth?.discordUserId || "", titleId]
  });
  const [busy, setBusy] = useState(false);
  const [activeTab, setActiveTab] = useState("chapters");
  const [chapterFilter, setChapterFilter] = useState("all");
  const [chapterSearch, setChapterSearch] = useState("");
  const [debouncedChapterSearch, setDebouncedChapterSearch] = useState("");
  const [chapterSort, setChapterSort] = useState("oldest");
  const [loadedChapters, setLoadedChapters] = useState([]);
  const [chapterPageInfo, setChapterPageInfo] = useState({
    cursor: "0",
    nextCursor: "",
    hasMore: false,
    pageSize: CHAPTER_PAGE_SIZE,
    total: 0
  });
  const [chaptersLoading, setChaptersLoading] = useState(false);
  const [chaptersLoaded, setChaptersLoaded] = useState(false);
  const [chaptersError, setChaptersError] = useState("");
  const [selecting, setSelecting] = useState(false);
  const [selectedChapterIds, setSelectedChapterIds] = useState(() => new Set());
  const [lastSelectedChapterId, setLastSelectedChapterId] = useState("");
  const [notice, setNotice] = useState("");
  const chapterRequestSeqRef = useRef(0);

  const title = summaryData?.title || null;
  const following = Boolean(summaryData?.following);
  const latestChapter = summaryData?.latestChapter || null;
  const primaryChapter = summaryData?.primaryChapter || latestChapter;
  const selectedIds = useMemo(() => Array.from(selectedChapterIds), [selectedChapterIds]);
  const allLoadedSelected = loadedChapters.length > 0 && loadedChapters.every((chapter) => selectedChapterIds.has(chapter.id));
  const chapterQueryKey = [
    title?.id || titleId,
    chapterSort,
    chapterFilter,
    debouncedChapterSearch
  ].join(":");

  const clearCachedCardPayloads = () => auth?.discordUserId
    ? clearPersistentMoonJsonCache(auth.discordUserId)
    : Promise.resolve(0);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedChapterSearch(chapterSearch);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [chapterSearch]);

  useEffect(() => {
    if (title && title.libraryTypeSlug && typeSlug && typeSlug !== title.libraryTypeSlug) {
      router.replace(buildTitlePathForTitle(title));
    }
  }, [router, title, typeSlug]);

  const fetchChapterPage = useCallback(async ({cursor = "", append = false, pageSize = CHAPTER_PAGE_SIZE} = {}) => {
    if (!title?.id) {
      return false;
    }
    const requestSeq = chapterRequestSeqRef.current + 1;
    chapterRequestSeqRef.current = requestSeq;
    setChaptersLoading(true);
    setChaptersError("");
    const params = new URLSearchParams({
      pageSize: String(Math.min(CHAPTER_PAGE_SIZE_MAX, Math.max(1, pageSize))),
      sort: chapterSort,
      filter: chapterFilter
    });
    if (cursor) {
      params.set("cursor", cursor);
    }
    if (normalizeString(debouncedChapterSearch)) {
      params.set("q", debouncedChapterSearch);
    }
    const result = await requestJson(`/api/moon-v3/user/title/${encodeURIComponent(title.id)}/chapters?${params.toString()}`);
    if (requestSeq !== chapterRequestSeqRef.current) {
      return false;
    }
    setChaptersLoading(false);
    setChaptersLoaded(true);
    if (!result.ok) {
      setChaptersError(result.payload?.error || `${siteName} could not load chapters for this title.`);
      return false;
    }
    const nextRows = Array.isArray(result.payload?.chapters) ? result.payload.chapters : [];
    const nextPageInfo = result.payload?.pageInfo || {
      cursor: "0",
      nextCursor: "",
      hasMore: false,
      pageSize,
      total: nextRows.length
    };
    setLoadedChapters((current) => {
      const merged = Array.from(new Map((append ? [...current, ...nextRows] : nextRows).map(chapter => [chapter.id, chapter])).values());
      const validIds = new Set(merged.map((chapter) => chapter.id));
      setSelectedChapterIds((selected) => new Set(Array.from(selected).filter((chapterId) => validIds.has(chapterId))));
      return merged;
    });
    setChapterPageInfo(nextPageInfo);
    return Boolean(nextPageInfo.hasMore);
  }, [chapterFilter, chapterSort, debouncedChapterSearch, siteName, title?.id]);

  const refreshLoadedChapters = useCallback(async () => {
    const targetPageSize = Math.min(CHAPTER_PAGE_SIZE_MAX, Math.max(CHAPTER_PAGE_SIZE, loadedChapters.length || 0));
    await fetchChapterPage({cursor: "", append: false, pageSize: targetPageSize});
  }, [fetchChapterPage, loadedChapters.length]);

  useEffect(() => {
    setLoadedChapters([]);
    setChapterPageInfo({
      cursor: "0",
      nextCursor: "",
      hasMore: false,
      pageSize: CHAPTER_PAGE_SIZE,
      total: 0
    });
    setChaptersLoaded(false);
    setChaptersError("");
    setSelectedChapterIds(new Set());
    setLastSelectedChapterId("");
    chapterRequestSeqRef.current += 1;
    if (title?.id) {
      void fetchChapterPage({cursor: "", append: false});
    }
  }, [chapterQueryKey, fetchChapterPage, title?.id]);

  if (!chromeLoaded) {
    return <div className="moon-title-page"><p role="status">Checking your session…</p><TitleHeroSkeleton /></div>;
  }

  if (authFailure?.status === 403 || summaryStatus === 403) {
    return <ErrorView title="Access denied" detail="You do not have permission to open this title." />;
  }

  if (authError && !title) {
    return chromeRecovering ? <p role="status">Checking your session…</p> : <ErrorView title="Session check delayed" detail="We could not verify your session. Please try again." onRetry={retrySession} />;
  }

  if (!auth || summaryStatus === 401) {
    return (
      <AuthRequiredView loginUrl={loginUrl} />
    );
  }

  if (summaryError && !title) {
    return <ErrorView detail={summaryError} onRetry={refreshSummary} />;
  }

  if (!title && !summaryLoading) {
    return <EmptyView title="Title unavailable" detail={`${siteName} could not find this series in the current library.`} />;
  }

  const syncSummaryFromPayload = async (result) => {
    if (result.ok && result.payload?.title) {
      setSummaryData((current) => ({
        ...current,
        title: result.payload.title,
        following: result.payload.following ?? current.following,
        tagPreferences: result.payload.tagPreferences || current.tagPreferences,
        primaryChapter: result.payload.primaryChapter ?? current.primaryChapter,
        latestChapter: result.payload.latestChapter ?? current.latestChapter
      }));
      return;
    }
    await refreshSummary();
  };

  const runBusy = (task) => {
    setBusy(true);
    setNotice("");
    startTransition(() => {
      void (async () => {
        try {
          await task();
        } catch {
          setNotice("Could not save this change. Please try again.");
        } finally {
          setBusy(false);
        }
      })();
    });
  };

  const toggleFollow = () => {
    if (!title) {
      return;
    }
    runBusy(async () => {
      const nextResult = following
        ? await requestJson(`/api/moon-v3/user/following/${encodeURIComponent(title.id)}`, {method: "DELETE"})
        : await requestJson("/api/moon-v3/user/following", {
          method: "POST",
          json: {
            titleId: title.id,
            title: title.title,
            latestChapter: title.latestChapter,
            mediaType: title.mediaType,
            libraryTypeLabel: title.libraryTypeLabel,
            libraryTypeSlug: title.libraryTypeSlug
          }
        });
      if (nextResult.ok) {
        await clearCachedCardPayloads();
        setSummaryData((current) => ({
          ...current,
          following: !following,
          title: current.title ? {
            ...current.title,
            userState: {
              ...(current.title.userState || {}),
              following: !following
            }
          } : current.title
        }));
      } else {
        await refreshSummary();
      }
    });
  };

  const updateTagPreference = (tag, preference) => {
    runBusy(async () => {
      const result = await requestJson("/api/moon-v3/user/tag-preferences", {
        method: "PUT",
        json: {tag, preference}
      });
      if (result.ok) {
        await clearCachedCardPayloads();
      }
      await refreshSummary();
    });
  };

  const updateTitleReadState = (mode) => {
    if (!title) {
      return;
    }
    runBusy(async () => {
      const result = await requestJson(`/api/moon-v3/user/title/${encodeURIComponent(title.id)}/${mode}?view=compact`, {
        method: "POST"
      });
      if (result.ok) {
        await clearCachedCardPayloads();
      }
      if (!result.ok) {setNotice(result.payload?.error || "Could not save reading state. Please try again."); return;}
      await syncSummaryFromPayload(result);
      await refreshLoadedChapters();
      setNotice(mode === "read" ? "Title marked read." : "Title reset off your bookshelf.");
    });
  };

  const resetTitleOffShelf = () => {
    const confirmed = window.confirm("Reset this title off your bookshelf? This clears title read state, chapter read state, reader progress, and title bookmarks. Follows stay.");
    if (confirmed) {
      updateTitleReadState("unread");
    }
  };

  const updateChapterReadState = (targetChapterId, mode) => {
    if (!title) {
      return;
    }
    runBusy(async () => {
      const result = await requestJson(
        `/api/moon-v3/user/title/${encodeURIComponent(title.id)}/chapters/${encodeURIComponent(targetChapterId)}/${mode}?view=compact`,
        {method: "POST"}
      );
      if (result.ok) {
        await clearCachedCardPayloads();
      }
      if (!result.ok) {setNotice(result.payload?.error || "Could not save reading state. Please try again."); return;}
      await syncSummaryFromPayload(result);
      await refreshLoadedChapters();
      setNotice(mode === "read" ? "Chapter marked read." : "Chapter marked unread.");
    });
  };

  const toggleChapterSelection = (targetChapterId, checked, event) => {
    const shiftKey = event?.shiftKey || event?.nativeEvent?.shiftKey;
    const loadedIds = loadedChapters.map((chapter) => chapter.id);
    setSelectedChapterIds((current) => {
      const next = new Set(current);
      const lastIndex = loadedIds.indexOf(lastSelectedChapterId);
      const targetIndex = loadedIds.indexOf(targetChapterId);
      if (shiftKey && lastIndex >= 0 && targetIndex >= 0) {
        const [start, end] = lastIndex < targetIndex ? [lastIndex, targetIndex] : [targetIndex, lastIndex];
        for (const chapterId of loadedIds.slice(start, end + 1)) {
          if (checked) {
            next.add(chapterId);
          } else {
            next.delete(chapterId);
          }
        }
      } else if (checked) {
        next.add(targetChapterId);
      } else {
        next.delete(targetChapterId);
      }
      return next;
    });
    setLastSelectedChapterId(targetChapterId);
  };

  const toggleLoadedSelection = () => {
    setSelectedChapterIds((current) => {
      const next = new Set(current);
      if (allLoadedSelected) {
        for (const chapter of loadedChapters) {
          next.delete(chapter.id);
        }
      } else {
        for (const chapter of loadedChapters) {
          next.add(chapter.id);
        }
      }
      return next;
    });
  };

  const runBulkAction = (action) => {
    if (!title || !selectedIds.length) {
      return;
    }
    if (action === "reset") {
      const confirmed = window.confirm(`Reset ${selectedIds.length} selected chapter${selectedIds.length === 1 ? "" : "s"}? This clears selected chapter read state and bookmarks, and clears title progress when it points into the selection.`);
      if (!confirmed) {
        return;
      }
    }
    runBusy(async () => {
      const result = await requestJson(`/api/moon-v3/user/title/${encodeURIComponent(title.id)}/chapters/bulk-read-state?view=compact`, {
        method: "POST",
        json: {
          action,
          chapterIds: selectedIds
        }
      });
      if (result.ok) {
        await clearCachedCardPayloads();
      }
      if (!result.ok) {setNotice(result.payload?.error || "Could not save reading state. Please try again."); return;}
      await syncSummaryFromPayload(result);
      await refreshLoadedChapters();
      if (result.ok) {
        setSelectedChapterIds(new Set());
        const resetDetails = action === "reset"
          ? ` Cleared ${result.payload?.clearedBookmarkCount || 0} bookmark${result.payload?.clearedBookmarkCount === 1 ? "" : "s"}${result.payload?.clearedProgress ? " and reader progress" : ""}.`
          : "";
        setNotice(`${selectedIds.length} loaded chapter${selectedIds.length === 1 ? "" : "s"} updated.${resetDetails}`);
      }
    });
  };

  const renderChapterRow = (chapter) => <TitleChapterRow key={chapter.id} title={title} chapter={chapter} selecting={selecting} selected={selectedChapterIds.has(chapter.id)} busy={busy} onSelect={toggleChapterSelection} onReadState={updateChapterReadState} />;

  return (
    <div className="moon-title-page">
      {summaryRecovering || authError ? <p role="status">Checking your session…</p> : summaryError ? <p role="status">Connection delayed. <button onClick={refreshSummary}>Retry</button></p> : null}
      {title && (title.coverThumbUrl || title.coverUrl) ? <div className="moon-title-backdrop" aria-hidden="true"><img src={title.coverThumbUrl || title.coverUrl} alt="" referrerPolicy="no-referrer" /></div> : null}
      {title ? <>
        <nav className="moon-title-breadcrumb" aria-label="Breadcrumb"><a href="/library">Library</a><span>/</span><a href={`/library?type=${encodeURIComponent(title.libraryTypeSlug || title.mediaType || "")}`}>{title.libraryTypeLabel || title.mediaType}</a></nav>
        <TitleHero key={title.id} title={title} following={following} primaryChapter={primaryChapter} latestChapter={latestChapter} busy={busy} onFollow={toggleFollow} onRead={() => updateTitleReadState("read")} onReset={resetTitleOffShelf} onDetails={() => setActiveTab("details")} />
        {notice ? <p className="moon-title-notice" role="status">{notice}</p> : null}
      </> : <TitleHeroSkeleton />}

      <section className="moon-title-tabs" aria-label="Title sections">
        {[
          {id: "chapters", label: "Chapters"},
          {id: "details", label: "Details"}
        ].map((tab) => (
          <button
            className={activeTab === tab.id ? "is-active" : ""}
            key={tab.id}
            aria-pressed={activeTab === tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </section>

      {activeTab === "chapters" ? (
        <section className="moon-title-chapter-surface">
          <div className="moon-title-chapter-head">
            <h2>Chapters <span>{title?.userState?.totalAvailableChapters ?? chapterPageInfo.total} available</span></h2>
            <div className="moon-title-chapter-tools">
              <label className="moon-title-search"><TitleIcon name="search" /><input aria-label="Find a chapter" value={chapterSearch} placeholder="Find a chapter…" onChange={event => setChapterSearch(event.target.value)} /></label>
              <select aria-label="Filter chapters" value={chapterFilter} onChange={event => setChapterFilter(event.target.value)}><option value="all">All chapters</option><option value="unread">Unread</option><option value="read">Read</option></select>
              <select aria-label="Sort chapters" value={chapterSort} onChange={event => setChapterSort(event.target.value)}><option value="oldest">Oldest first</option><option value="newest">Newest first</option><option value="number-asc">Chapter ascending</option><option value="number-desc">Chapter descending</option></select>
              <button className="moon-title-select" type="button" aria-pressed={selecting} onClick={() => {setSelecting(value => !value); setSelectedChapterIds(new Set());}}><TitleIcon name="select" />{selecting ? "Done" : "Select"}</button>
            </div>
          </div>

          {selecting ? (
            <div className="moon-title-bulk-toolbar">
              <strong>{selectedIds.length} selected</strong>
              <Flex gap="8" wrap>
                <button type="button" onClick={toggleLoadedSelection} disabled={!loadedChapters.length}>{allLoadedSelected ? "Clear loaded" : "Select loaded"}</button>
                <button type="button" onClick={() => runBulkAction("read")} disabled={busy || !selectedIds.length}>Mark read</button>
                <button type="button" onClick={() => runBulkAction("unread")} disabled={busy || !selectedIds.length}>Mark unread</button>
                <button className="is-danger" type="button" onClick={() => runBulkAction("reset")} disabled={busy || !selectedIds.length}>Reset selected</button>
                <button type="button" onClick={() => setSelectedChapterIds(new Set())} disabled={busy}>Clear</button>
              </Flex>
            </div>
          ) : null}

          {chaptersError ? <div role="alert"><ErrorView detail={chaptersError} /><button type="button" onClick={() => fetchChapterPage({cursor: chapterPageInfo.nextCursor, append: loadedChapters.length > 0})} disabled={chaptersLoading}>Retry chapters</button></div> : null}

          {!chaptersLoaded && chaptersLoading ? (
            <ChapterRowsSkeleton />
          ) : loadedChapters.length ? (
            <>
              <div className="moon-title-chapter-list" data-total={chapterPageInfo.total}>
                <OnceInfiniteScroll
                  key={chapterQueryKey}
                  items={loadedChapters}
                  loading={chaptersLoading}
                  threshold={320}
                  loadMore={() => !chaptersLoading && chapterPageInfo.hasMore ? fetchChapterPage({
                    cursor: chapterPageInfo.nextCursor,
                    append: true
                  }) : Promise.resolve(false)}
                  renderItem={renderChapterRow}
                />
              </div>
              <div className="moon-title-chapter-page-foot">
                <span>{loadedChapters.length}/{chapterPageInfo.total || loadedChapters.length} loaded</span>
                {chapterPageInfo.hasMore ? <button type="button" disabled={chaptersLoading} onClick={() => fetchChapterPage({cursor: chapterPageInfo.nextCursor, append: true})}>{chaptersLoading ? "Loading more…" : "Load more chapters"}</button> : null}
              </div>
            </>
          ) : chaptersLoaded && !chaptersError ? (
            <EmptyView title="No chapters match" detail="Adjust the chapter filters or search." />
          ) : !chaptersError ? (
            <ChapterRowsSkeleton />
          ) : null}
        </section>
      ) : null}

      {activeTab === "details" && title ? (
        <section className="moon-title-detail-grid">
          <SourceMetadataDetails titleId={titleId} title={title} />
          <div className="moon-title-detail-panel">
            <span className="moon-kicker">Metadata</span>
            <dl>
              <div><dt>Status</dt><dd>{title.status || "Unknown"}</dd></div>
              <div><dt>Provider</dt><dd>{title.metadataProvider || "Unmatched"}</dd></div>
              <div><dt>Latest chapter</dt><dd>{title.latestChapter || "Unknown"}</dd></div>
              <div><dt>Coverage</dt><dd>{title.chaptersDownloaded || 0}/{title.chapterCount || 0}</dd></div>
            </dl>
          </div>
          <div className="moon-title-detail-panel">
            <span className="moon-kicker">Tag preferences</span>
            {Array.isArray(title.tagPreferences) && title.tagPreferences.length ? (
              <div className="moon-tag-preference-list">
                {title.tagPreferences.map((entry) => (
                  <div key={entry.tag} className={`moon-tag-preference-chip is-${entry.preference || "neutral"}`}>
                    <span className="moon-pill">{entry.tag}</span>
                    <div className="moon-tag-preference-actions">
                      <button type="button" onClick={() => updateTagPreference(entry.tag, "like")} disabled={busy}>Like</button>
                      <button type="button" onClick={() => updateTagPreference(entry.tag, "dislike")} disabled={busy}>Hide</button>
                      {entry.preference ? (
                        <button type="button" onClick={() => updateTagPreference(entry.tag, "clear")} disabled={busy}>Clear</button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="moon-muted">No tag preferences are available for this title.</p>
            )}
          </div>
        </section>
      ) : null}

    </div>
  );
};

export default TitlePageClient;

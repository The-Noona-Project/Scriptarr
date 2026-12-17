"use client";

/**
 * @file Fullscreen reader client backed by split session and page-chunk APIs.
 */

import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {loadMoonChromeContext, loadMoonLoginUrl, requestJson, useMoonJson} from "../lib/api.js";
import {observeReadingGeneration} from "../../shared/readingGeneration.js";
import {useGlobalLoadingActivity} from "../lib/loadingActivity.js";
import {
  READER_INPUT_ACTIONS,
  createReaderInputState,
  resolveGamepadActions,
  resolveKeyboardAction,
  resolvePointerSwipe
} from "../lib/inputController.js";
import {
  beginReaderPageRequest,
  completeReaderPageRequest,
  hasReaderPageImages,
  hasReaderPageWindow,
  hasReaderPageRequestForChapter,
  invalidateReaderPageRequestsForChapter,
  mergeReaderPageRequestPages,
  resolvePagedReaderWindowIndexes,
  resolveReaderPreloadConfig,
  resolveReaderPreloadPlan,
  resolveWebtoonLoadMoreAction,
  warmReaderPageImages
} from "../lib/pageChunks.js";
import {buildReaderPath, buildReaderPathForTitle} from "../lib/routes.js";
import {startReaderLiveInvalidation} from "../lib/live.js";
import {countDecodedReaderPages, readerTelemetryNow, recordReaderTelemetry} from "../lib/readerTelemetry.js";
import ReaderControls from "./ReaderControls.jsx";
import GlobalLoadingOverlay from "./GlobalLoadingOverlay.jsx";
import ReaderSettings from "./ReaderSettings.jsx";
import ReaderStage from "./ReaderStage.jsx";
import {readerPageImageKey} from "../lib/pageSegments.js";
import {ReaderInitialSkeleton} from "./ReaderSkeleton.jsx";
import {readerRouteKey, readerSessionContentKey, planReaderSessionRefresh, mergeReaderSessionMetadata,
  mergeReaderSessionBookmarks, dropReaderChapterPages, clearReaderChapterCaches, isReaderSessionCurrent,
  createReaderSeekRequest} from "../lib/sessionRefresh.js";
import {webtoonSeekWindow, updateWebtoonCandidates, selectWebtoonPage, visibleWebtoonPage, createWebtoonSeekAnchor,
  alignWebtoonSeekAnchor, cancelsWebtoonSeek} from "../lib/webtoonPosition.js";

const PAGE_CHUNK_SIZE = 18;
const CHAPTER_RAIL_PAGE_SIZE = 60;
const WARM_IMAGE_CONCURRENCY = 4;
const WARM_IMAGE_TIMEOUT_MS = 15_000;
const IMAGE_WARM_STATE_MAX_ENTRIES = 360;
const IMAGE_WARM_STATE_PRUNE_TARGET = 240;
const IMAGE_WARM_ERROR_TTL_MS = 60_000;
const DEFAULT_PRELOAD_CONFIG = resolveReaderPreloadConfig();
const PAGE_FITS = ["width", "height", "contain"];
const DIRECTIONS = ["ltr", "rtl"];

const normalizeArray = (value) => Array.isArray(value) ? value : [];
const normalizeLayoutMode = (value) => ["single", "double", "manga-double", "webtoon"].includes(value) ? value : "webtoon";
const pagesPerStep = (layoutMode) => layoutMode === "double" || layoutMode === "manga-double" ? 2 : 1;
const pageRatio = (pageIndex, pageCount) => pageIndex / Math.max(1, Math.max(1, pageCount) - 1);
const clampPage = (value, pageCount) => Math.max(0, Math.min(value, Math.max(0, pageCount - 1)));
const cssEscape = (value) => globalThis.CSS?.escape?.(String(value)) || String(value).replace(/"/g, "\\\"");

const sessionUrlFor = (titleId, chapterId) =>
  `/api/moon-v3/user/reader/title/${encodeURIComponent(titleId)}/chapter/${encodeURIComponent(chapterId)}/session`;

const mergeReaderChromeResult = (current, nextValue) => {
  const denied = [401, 403].includes(nextValue.authFailure?.status);
  const auth = denied ? null : nextValue.auth || (nextValue.authError ? current.auth : null);
  return {
    ...current,
    ...nextValue,
    auth,
    branding: nextValue.branding || current.branding,
    loginUrl: auth ? "" : nextValue.loginUrl || current.loginUrl,
    loaded: true
  };
};

const pagesUrlFor = (titleId, chapterId, {cursor = 0, pageSize = PAGE_CHUNK_SIZE, rev = ""} = {}) => {
  const params = new URLSearchParams({
    cursor: String(cursor),
    pageSize: String(pageSize)
  });
  if (rev) {
    params.set("rev", rev);
  }
  return `/api/moon-v3/user/reader/title/${encodeURIComponent(titleId)}/chapter/${encodeURIComponent(chapterId)}/pages?${params.toString()}`;
};

const chapterRowsUrlFor = (titleId, cursor = "") => {
  const params = new URLSearchParams({
    pageSize: String(CHAPTER_RAIL_PAGE_SIZE),
    sort: "number-desc"
  });
  if (cursor) {
    params.set("cursor", cursor);
  }
  return `/api/moon-v3/user/title/${encodeURIComponent(titleId)}/chapters?${params.toString()}`;
};

const mergeChapterRows = (current = [], incoming = []) => {
  const byId = new Map();
  for (const chapter of current) {
    if (chapter?.id) {
      byId.set(chapter.id, chapter);
    }
  }
  for (const chapter of incoming) {
    if (chapter?.id) {
      byId.set(chapter.id, chapter);
    }
  }
  return Array.from(byId.values());
};

const normalizeBootSession = (session) => session?.chapter?.id ? session : null;

const bootLayoutModeFor = (session) => {
  const preferences = session?.preferences || {};
  return normalizeLayoutMode(preferences.layoutMode || (preferences.readingMode === "paged" ? "single" : "webtoon"));
};

const bootBookmarkPageFor = (session) => clampPage(
  Number.isInteger(session?.progress?.bookmark?.pageIndex) ? session.progress.bookmark.pageIndex : 0,
  session?.pageCount || 1
);

const createBootPageState = (session, pagesPayload) => {
  if (!session?.chapter?.id || !Array.isArray(pagesPayload?.pages) || !pagesPayload.pages.length) {
    return new Map();
  }
  return new Map([[session.chapter.id, {
    pages: pagesPayload.pages,
    pageInfo: pagesPayload.pageInfo || null,
    loading: false,
    error: "",
    pageRevision: pagesPayload.pageRevision || session.pageRevision || ""
  }]]);
};

const runWarmImageJobs = async (jobs = []) => {
  const results = [];
  let cursor = 0;
  const workers = Array.from({length: Math.min(WARM_IMAGE_CONCURRENCY, jobs.length)}, async () => {
    while (cursor < jobs.length) {
      const jobIndex = cursor;
      cursor += 1;
      results[jobIndex] = await jobs[jobIndex]();
    }
  });
  await Promise.all(workers);
  return results.filter(Boolean);
};

const abortImageWarmEntry = (entry) => {
  entry?.controller?.abort?.();
};

const clearImageWarmState = (state) => {
  for (const entry of state.values()) {
    abortImageWarmEntry(entry);
  }
  state.clear();
};

const pruneImageWarmState = (state, {chapterId = ""} = {}) => {
  const now = Date.now();
  for (const [key, entry] of state.entries()) {
    const isOldError = entry?.status === "error" && now - Number(entry.updatedAt || 0) > IMAGE_WARM_ERROR_TTL_MS;
    const isOtherChapter = chapterId && entry?.chapterId && entry.chapterId !== chapterId;
    if (isOldError || isOtherChapter) {
      abortImageWarmEntry(entry);
      state.delete(key);
    }
  }
  if (state.size <= IMAGE_WARM_STATE_MAX_ENTRIES) {
    return;
  }
  const removable = Array.from(state.entries())
    .sort((left, right) => Number(left[1]?.updatedAt || 0) - Number(right[1]?.updatedAt || 0));
  for (const [key, entry] of removable) {
    if (state.size <= IMAGE_WARM_STATE_PRUNE_TARGET) {
      break;
    }
    abortImageWarmEntry(entry);
    state.delete(key);
  }
};

/**
 * Render the dedicated fullscreen reader app for one title chapter.
 *
 * @param {{titleId: string, chapterId: string, typeSlug?: string, initialSessionData?: any, initialPagesData?: any}} props
 * @returns {import("react").ReactNode}
 */
export const ReaderAppClient = ({titleId, chapterId, typeSlug = "", initialSessionData = null, initialPagesData = null}) => {
  const bootSession = normalizeBootSession(initialSessionData);
  useEffect(() => {if (bootSession) observeReadingGeneration({payload:bootSession});}, [bootSession?.readingGeneration]);
  const bootChapterId = bootSession?.chapter?.id || chapterId;
  const bootLayoutMode = bootLayoutModeFor(bootSession);
  const bootBookmarkPage = bootBookmarkPageFor(bootSession);
  const bootPageState = createBootPageState(bootSession, initialPagesData);
  const [chrome, setChrome] = useState({auth: null, authError: "", loaded: false, loginUrl: "", branding: {siteName: "Scriptarr"}});
  const {
    loading,
    refreshing,
    recovering,
    error,
    status: sessionStatus,
    data: initialSession,
    refresh: refreshInitialSession
  } = useMoonJson(chrome.loaded && chrome.auth ? sessionUrlFor(titleId, chapterId) : null, {
    enabled: Boolean(chrome.loaded && chrome.auth),
    fallback: bootSession,
    deps: [chrome.auth?.discordUserId || "", titleId, chapterId],
    keepPreviousData: true,
    telemetry: {type: "session-fetch", titleId, chapterId}
  });
  const [accessStatus, setAccessStatus] = useState(0);
  const status = accessStatus || sessionStatus;
  useEffect(() => {setAccessStatus(0);}, [titleId, chapterId, chrome.auth?.discordUserId]);
  const [layoutMode, setLayoutMode] = useState(bootLayoutMode);
  const [readingDirection, setReadingDirection] = useState(DIRECTIONS.includes(bootSession?.preferences?.readingDirection) ? bootSession.preferences.readingDirection : "ltr");
  const [pageFit, setPageFit] = useState(PAGE_FITS.includes(bootSession?.preferences?.pageFit) ? bootSession.preferences.pageFit : "width");
  const [showSidebar, setShowSidebar] = useState(bootSession?.preferences?.showSidebar === true);
  const [showPageNumbers, setShowPageNumbers] = useState(bootSession?.preferences?.showPageNumbers !== false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [sessionMap, setSessionMap] = useState(() => bootSession ? new Map([[bootSession.chapter.id, bootSession]]) : new Map());
  const [pageState, setPageState] = useState(() => bootPageState);
  const [webtoonChapterIds, setWebtoonChapterIds] = useState(() => bootSession ? [bootSession.chapter.id] : []);
  const [bookmarks, setBookmarks] = useState(() => Array.isArray(bootSession?.bookmarks) ? bootSession.bookmarks : []);
  const [activeChapterId, setActiveChapterId] = useState(bootChapterId);
  const [activePageIndex, setActivePageIndex] = useState(bootBookmarkPage);
  const [pagedChapterId, setPagedChapterId] = useState(bootChapterId);
  const [pagedPageIndex, setPagedPageIndex] = useState(bootBookmarkPage);
  const [chapterRows, setChapterRows] = useState([]);
  const [chapterPageInfo, setChapterPageInfo] = useState(null);
  const [chapterRowsLoading, setChapterRowsLoading] = useState(false);
  const [preloadConfig, setPreloadConfig] = useState(DEFAULT_PRELOAD_CONFIG);
  const [preparingMessage, setPreparingMessage] = useState("");
  const sessionCache = useRef(new Map());
  const pageStateRef = useRef(pageState);
  const pageRequestTokensRef = useRef(new Set());
  const pageRequestSeqRef = useRef(0);
  const pageLoadEpochRef = useRef(0);
  const imageWarmStateRef = useRef(new Map());
  const pageObserverRef = useRef(/** @type {IntersectionObserver | null} */ (null));
  const pointerStartRef = useRef(/** @type {{x: number, y: number} | null} */ (null));
  const inputStateRef = useRef(createReaderInputState());
  const settingsRef = useRef(/** @type {HTMLElement | null} */ (null));
  const [pendingScroll, setPendingScrollState] = useState(null);
  const pendingScrollRef = useRef(null);
  const preparingSeekRef = useRef(null);
  const passiveSeekAnchorRef = useRef(null);
  const sessionRefreshRef = useRef(null);
  const sessionVersionsRef = useRef(new Map(bootSession ? [[bootChapterId, readerSessionContentKey(bootSession)]] : []));
  const readingPositionRef = useRef(null);
  readingPositionRef.current = {activeChapterId, activePageIndex, pagedChapterId, pagedPageIndex, layoutMode};
  const routeKey = readerRouteKey({userId: chrome.auth?.discordUserId || "", titleId, chapterId});
  const setPendingScroll = useCallback((request) => {
    pendingScrollRef.current = request;
    passiveSeekAnchorRef.current = null;
    preparingSeekRef.current = request ? {...createWebtoonSeekAnchor(request), startedAt: Date.now(),
      version: sessionVersionsRef.current.get(request.chapterId)} : null;
    setPendingScrollState(request);
  }, []);
  const cancelWebtoonSeek = useCallback(() => setPendingScroll(null), [setPendingScroll]);
  const scrollDirectionRef = useRef("forward");
  const activeWebtoonPageRef = useRef({chapterId: bootChapterId, pageIndex: bootBookmarkPage});
  const bootPagesPendingRef = useRef(bootPageState.size > 0);
  const loginRedirectingRef = useRef(false);

  const title = initialSession?.title || null;
  const isPaged = layoutMode !== "webtoon";
  const currentPagedSession = sessionMap.get(pagedChapterId) || initialSession;
  const activeSession = sessionMap.get(activeChapterId) || currentPagedSession || initialSession;
  const activePageCount = Math.max(1, Number.parseInt(String(activeSession?.pageCount || 1), 10) || 1);
  const activePageDisplayIndex = isPaged ? pagedPageIndex : activePageIndex;
  const currentPageEntry = pageState.get(pagedChapterId) || {pages: [], pageInfo: null, loading: false, error: ""};
  const lastWebtoonChapterId = webtoonChapterIds[webtoonChapterIds.length - 1] || "";
  const lastWebtoonSession = lastWebtoonChapterId ? sessionMap.get(lastWebtoonChapterId) : null;
  const lastWebtoonEntry = lastWebtoonChapterId ? pageState.get(lastWebtoonChapterId) : null;
  const lastWebtoonLoadAction = resolveWebtoonLoadMoreAction({
    session: lastWebtoonSession,
    entry: lastWebtoonEntry
  });
  const webtoonLoadMoreReady = !isPaged && lastWebtoonLoadAction.ready && !lastWebtoonLoadAction.done;
  const loadingActivity = useGlobalLoadingActivity();
  const pageMetadataLoading = useMemo(
    () => Array.from(pageState.values()).some((entry) => Boolean(entry?.loading)),
    [pageState]
  );
  const webtoonLoadMoreKey = [
    lastWebtoonChapterId,
    lastWebtoonSession?.pageRevision || "",
    lastWebtoonEntry?.pageInfo?.nextCursor || "",
    lastWebtoonEntry?.error || ""
  ].join(":");
  const spreadSize = pagesPerStep(layoutMode);
  const spreadStart = layoutMode === "single" ? pagedPageIndex : Math.max(0, pagedPageIndex - (pagedPageIndex % spreadSize));
  const spreadDirection = layoutMode === "manga-double" || readingDirection === "rtl" ? "rtl" : "ltr";
  const visualRtl = layoutMode === "manga-double" || readingDirection === "rtl";

  const spreadPages = useMemo(() => {
    const byIndex = new Map(currentPageEntry.pages.map((page) => [page.index, page]));
    const total = Math.max(1, Number.parseInt(String(currentPagedSession?.pageCount || 1), 10) || 1);
    return Array.from({length: Math.min(spreadSize, Math.max(1, total - spreadStart))}, (_value, offset) => {
      const index = spreadStart + offset;
      return byIndex.get(index) || {index, missing: true, label: `Page ${index + 1}`};
    });
  }, [currentPageEntry.pages, currentPagedSession?.pageCount, spreadSize, spreadStart]);

  const webtoonChapters = useMemo(() =>
    webtoonChapterIds.map((id) => {
      const session = sessionMap.get(id);
      const pages = pageState.get(id);
      return session ? {
        ...session,
        pages: pages?.pages || [],
        loading: pages?.loading || false,
        error: pages?.error || ""
      } : null;
    }).filter(Boolean), [pageState, sessionMap, webtoonChapterIds]);

  const setSession = useCallback((session) => {
    if (!session?.chapter?.id) {
      return;
    }
    setSessionMap((current) => new Map(current).set(session.chapter.id, session));
  }, []);

  const setReaderPageState = useCallback((updater) => {
    setPageState((current) => {
      const next = updater(current);
      pageStateRef.current = next;
      return next;
    });
  }, []);

  useEffect(() => {
    if (!chrome.auth || !title?.id) {
      return undefined;
    }
    let refreshTimer = 0;
    const stopLiveInvalidation = startReaderLiveInvalidation({
      onInvalidate: (payload) => {
        if (!normalizeArray(payload.domains).some((domain) => ["library", "follow", "reader"].includes(domain))) {
          return;
        }
        window.clearTimeout(refreshTimer);
        refreshTimer = window.setTimeout(() => {
          void refreshInitialSession();
        }, 500);
      }
    });
    return () => {
      window.clearTimeout(refreshTimer);
      stopLiveInvalidation();
    };
  }, [chrome.auth, refreshInitialSession, title?.id]);

  const fetchSession = useCallback(async (nextChapterId) => {
    const key = String(nextChapterId || "").trim();
    if (!key) {
      return null;
    }
    const existing = sessionMap.get(key);
    if (existing && isReaderSessionCurrent(sessionVersionsRef.current, existing)) {
      return existing;
    }
    const cached = sessionCache.current.get(key);
    if (cached) {
      return cached;
    }
    const promise = requestJson(sessionUrlFor(titleId, key), {
      telemetry: {type: "session-fetch", titleId, chapterId: key}
    }).then((result) => {
      if (sessionCache.current.get(key) !== promise) return null;
      if (!result.ok) {
        if (result.status === 403 && result.payload?.code === "READER_REQUIRED") window.location.replace("/login?returnTo="+encodeURIComponent(window.location.pathname+window.location.search));
      else if ([401, 403].includes(result.status)) setAccessStatus(result.status);
        throw new Error(result.payload?.error || "Could not load that chapter.");
      }
      sessionVersionsRef.current.set(result.payload.chapter.id, readerSessionContentKey(result.payload));
      setSession(result.payload);
      return result.payload;
    });
    sessionCache.current.set(key, promise);
    promise.catch(() => {if (sessionCache.current.get(key) === promise) sessionCache.current.delete(key);});
    return promise;
  }, [sessionMap, setSession, titleId]);

  const loadPages = useCallback(async (session, {cursor = 0, replace = false, pageSize = PAGE_CHUNK_SIZE} = {}) => {
    if (!session?.chapter?.id) {
      return null;
    }
    if (!isReaderSessionCurrent(sessionVersionsRef.current, session)) return null;
    const key = session.chapter.id;
    const requestEpoch = pageLoadEpochRef.current;
    pageRequestSeqRef.current += 1;
    const requestToken = beginReaderPageRequest(pageRequestTokensRef.current, {
      epoch: requestEpoch,
      chapterId: key,
      cursor,
      pageSize,
      pageRevision: session.pageRevision || "",
      replace,
      requestId: pageRequestSeqRef.current
    });
    setReaderPageState((current) => {
      const next = new Map(current);
      const entry = next.get(key) || {pages: [], pageInfo: null, loading: false, error: ""};
      next.set(key, {...entry, loading: true, error: ""});
      return next;
    });

    const result = await requestJson(pagesUrlFor(titleId, key, {
      cursor,
      pageSize,
      rev: session.pageRevision || ""
    }), {
      telemetry: {
        type: "page-chunk-fetch",
        titleId,
        chapterId: key,
        cursor,
        pageSize
      }
    });
    if (!completeReaderPageRequest(pageRequestTokensRef.current, requestToken)) {
      return null;
    }
    if (!isReaderSessionCurrent(sessionVersionsRef.current, session)) return null;
    const stillLoading = hasReaderPageRequestForChapter(pageRequestTokensRef.current, {
      epoch: requestEpoch,
      chapterId: key
    });
    if (!result.ok) {
      if (result.status === 403 && result.payload?.code === "READER_REQUIRED") window.location.replace("/login?returnTo="+encodeURIComponent(window.location.pathname+window.location.search));
      else if ([401, 403].includes(result.status)) setAccessStatus(result.status);
      setReaderPageState((current) => {
        const next = new Map(current);
        const entry = next.get(key) || {pages: [], pageInfo: null, loading: false, error: ""};
        next.set(key, {...entry, loading: stillLoading, errorCursor: cursor, errorPageSize: pageSize, error: result.payload?.error || "Could not load these pages."});
        return next;
      });
      return null;
    }

    setReaderPageState((current) => {
      const next = new Map(current);
      const entry = next.get(key) || {pages: [], pageInfo: null, loading: false, error: ""};
      const pageRevision = result.payload.pageRevision || session.pageRevision || "";
      next.set(key, {
        pages: mergeReaderPageRequestPages({
          currentPages: entry.pages,
          incomingPages: result.payload.pages || [],
          replace,
          currentRevision: entry.pageRevision || "",
          nextRevision: pageRevision
        }),
        pageInfo: result.payload.pageInfo || null,
        loading: stillLoading,
        error: "",
        pageRevision
      });
      return next;
    });
    return result.payload;
  }, [setReaderPageState, titleId]);

  const ensurePageWindow = useCallback(async (nextChapterId, nextPageIndex, nextSession = null) => {
    const session = nextSession || await fetchSession(nextChapterId);
    if (!session) {
      return;
    }
    const pageCount = Math.max(1, Number.parseInt(String(session.pageCount || 1), 10) || 1);
    const start = Math.max(0, Math.min(nextPageIndex, pageCount - 1));
    const alignedStart = layoutMode === "single" ? start : Math.max(0, start - (start % pagesPerStep(layoutMode)));
    const entry = pageStateRef.current.get(session.chapter.id);
    const plan = resolveReaderPreloadPlan({
      layoutMode,
      activeIndex: alignedStart,
      pageCount,
      loadedPages: entry?.pages || [],
      chunkSize: PAGE_CHUNK_SIZE,
      aheadCount: PAGE_CHUNK_SIZE - 1,
      previousCushion: 0
    });
    if (!plan.metadataRequests.length || entry?.loading) {
      return;
    }
    await Promise.all(plan.metadataRequests.map((request) =>
      loadPages(session, {cursor: request.cursor, pageSize: request.pageSize})
    ));
  }, [fetchSession, layoutMode, loadPages]);

  const warmPageImages = useCallback(async (session, indexes = [], {retryFailures = false} = {}) => {
    if (!session?.chapter?.id || !indexes.length) {
      return [];
    }
    const entry = pageStateRef.current.get(session.chapter.id);
    if (!entry?.pages?.length) {
      return [];
    }
    const warmJobs = indexes.map((index) => {
      const page = entry.pages.find((candidate) => candidate.index === index && candidate.src);
      if (!page) {
        return null;
      }
      return () => {
        const warmKey = `${session.chapter.id}:${page.index}:${readerPageImageKey(page)}`;
        const current = imageWarmStateRef.current.get(warmKey);
        if (current?.status === "ready") {
          return Promise.resolve({index: page.index, ok: true, cached: true});
        }
        if (current?.status === "loading" && current.promise) {
          return current.promise;
        }
        if (current?.status === "error" && !retryFailures) {
          return Promise.resolve({index: page.index, ok: false, cached: true});
        }
        const controller = new AbortController();
        const finishWarmState = (status, result) => {
          const latest = imageWarmStateRef.current.get(warmKey);
          if (latest?.controller !== controller) {
            return result;
          }
          imageWarmStateRef.current.set(warmKey, {
            status,
            chapterId: session.chapter.id,
            pageIndex: page.index,
            updatedAt: Date.now()
          });
          pruneImageWarmState(imageWarmStateRef.current, {chapterId: session.chapter.id});
          return result;
        };
        const promise = warmReaderPageImages([page], [page.index], {
          signal: controller.signal,
          timeoutMs: WARM_IMAGE_TIMEOUT_MS,
          onMetric: (metric) => recordReaderTelemetry({
            ...metric,
            titleId: title?.id || "",
            chapterId: session.chapter.id,
            layoutMode
          })
        }).then((results) => {
          const result = results[0] || {index: page.index, ok: false};
          return finishWarmState(result.ok ? "ready" : "error", result);
        }, () => {
          return finishWarmState("error", {index: page.index, ok: false});
        });
        imageWarmStateRef.current.set(warmKey, {
          status: "loading",
          chapterId: session.chapter.id,
          pageIndex: page.index,
          controller,
          promise,
          updatedAt: Date.now()
        });
        pruneImageWarmState(imageWarmStateRef.current, {chapterId: session.chapter.id});
        return promise;
      };
    }).filter(Boolean);

    return runWarmImageJobs(warmJobs);
  }, [layoutMode, title?.id]);

  const waitForPageImageMetadata = useCallback((session, indexes = [], {timeoutMs = 5000} = {}) => new Promise((resolve) => {
    if (!session?.chapter?.id || !indexes.length) {
      resolve(false);
      return;
    }
    const startedAt = Date.now();
    const tick = () => {
      const entry = pageStateRef.current.get(session.chapter.id);
      if (hasReaderPageImages(entry?.pages || [], indexes)) {
        resolve(true);
        return;
      }
      if (!entry?.loading || Date.now() - startedAt >= timeoutMs) {
        resolve(false);
        return;
      }
      window.setTimeout(tick, 50);
    };
    tick();
  }), []);

  const preparePagedPage = useCallback(async (session, pageIndex, {message = "Preparing page."} = {}) => {
    if (!session?.chapter?.id) {
      return false;
    }
    const pageCount = Math.max(1, Number.parseInt(String(session.pageCount || 1), 10) || 1);
    const indexes = resolvePagedReaderWindowIndexes({layoutMode, pageIndex, pageCount});
    if (!indexes.length) {
      return false;
    }
    const startedAt = readerTelemetryNow();
    const requestEpoch = pageLoadEpochRef.current;
    let ready = false;
    let reason = "ready";
    setPreparingMessage(message);
    try {
      await ensurePageWindow(session.chapter.id, indexes[0], session);
      if (!await waitForPageImageMetadata(session, indexes)) {
        reason = "metadata_unavailable";
        return false;
      }
      const results = await warmPageImages(session, indexes, {retryFailures: true});
      ready = requestEpoch === pageLoadEpochRef.current && isReaderSessionCurrent(sessionVersionsRef.current, session)
        && indexes.every((index) => results.some((result) => result.index === index && result.ok));
      reason = ready ? "ready" : "decode_unavailable";
      return ready;
    } finally {
      const durationMs = readerTelemetryNow() - startedAt;
      if (!ready || durationMs >= 250) {
        recordReaderTelemetry({
          type: "caught-buffer",
          titleId: title?.id || "",
          chapterId: session.chapter.id,
          layoutMode,
          pageIndex,
          activeIndex: pageIndex,
          pageCount,
          durationMs,
          ok: ready,
          reason,
          phase: message
        });
      }
      setPreparingMessage("");
    }
  }, [ensurePageWindow, layoutMode, title?.id, waitForPageImageMetadata, warmPageImages]);

  const chromeRequestRef = useRef(null);
  const retrySession = useCallback(async () => {
    chromeRequestRef.current?.abort();
    const controller = new AbortController();
    chromeRequestRef.current = controller;
    const signal = controller.signal;
    const returnTo = `${window.location.pathname}${window.location.search}`;
    setChrome(current => ({...current, recovering: true}));
    const nextValue = await loadMoonChromeContext(returnTo, {signal});
    if (!signal?.aborted) setChrome(current => ({...mergeReaderChromeResult(current, nextValue), recovering: false}));
  }, []);

  useEffect(() => {
    void retrySession();
    return () => chromeRequestRef.current?.abort();
  }, [retrySession]);

  useEffect(() => {
    if (typeof window === "undefined" || loginRedirectingRef.current) {
      return;
    }
    if (chrome.authFailure?.code === "READER_REQUIRED") {
      loginRedirectingRef.current = true;
      window.location.replace("/login?returnTo="+encodeURIComponent(window.location.pathname+window.location.search));
      return;
    }
    const shouldRedirectForChrome = chrome.authFailure?.status === 401 || (chrome.loaded && !chrome.auth && !chrome.authError && chrome.authFailure?.status !== 403);
    const shouldRedirectForApi = status === 401;
    if (!shouldRedirectForChrome && !shouldRedirectForApi) {
      return;
    }
    loginRedirectingRef.current = true;
    const returnTo = `${window.location.pathname}${window.location.search}`;
    const fallbackLoginUrl = chrome.loginUrl || `/login?returnTo=${encodeURIComponent(returnTo)}`;
    void loadMoonLoginUrl(returnTo).then((loginUrl) => {
      window.location.replace(loginUrl || fallbackLoginUrl);
    }, () => {
      window.location.replace(fallbackLoginUrl);
    });
  }, [chrome.auth, chrome.authError, chrome.authFailure?.code, chrome.loaded, chrome.loginUrl, status]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection || {};
    const readEnvironment = () => ({
      saveData: connection.saveData === true,
      effectiveType: connection.effectiveType || "",
      viewportWidth: window.innerWidth,
      deviceMemory: navigator.deviceMemory || 0
    });
    const updatePreloadConfig = () => setPreloadConfig(resolveReaderPreloadConfig(readEnvironment()));
    updatePreloadConfig();
    window.addEventListener("resize", updatePreloadConfig);
    connection.addEventListener?.("change", updatePreloadConfig);
    return () => {
      window.removeEventListener("resize", updatePreloadConfig);
      connection.removeEventListener?.("change", updatePreloadConfig);
    };
  }, []);

  useEffect(() => () => {
    clearImageWarmState(imageWarmStateRef.current);
  }, []);

  useEffect(() => {
    if ([401, 403].includes(status) || [401, 403].includes(chrome.authFailure?.status)) {
      sessionCache.current.clear(); clearImageWarmState(imageWarmStateRef.current);
      sessionVersionsRef.current.clear(); pageRequestTokensRef.current.clear(); pageLoadEpochRef.current += 1;
      setSessionMap(new Map()); setReaderPageState(() => new Map());
    }
  }, [status, chrome.authFailure?.status, setReaderPageState]);

  useEffect(() => {
    if (!initialSession?.chapter?.id) {
      return;
    }
    const denied = status === 401 || status === 403;
    if (denied) return;
    if (status && status !== 200 && !denied) return;
    const position = readingPositionRef.current;
    const plan = planReaderSessionRefresh({previous: sessionRefreshRef.current, routeKey, session: initialSession, ...position});
    sessionRefreshRef.current = denied ? null : {routeKey, session: initialSession};
    if (!denied && plan.kind !== "bootstrap") {
      setSessionMap((current) => mergeReaderSessionMetadata(current, initialSession));
      setBookmarks((current) => mergeReaderSessionBookmarks(current, initialSession, {titleId, chapterId}));
      if (plan.kind === "invalidate") {
        const changedId = initialSession.chapter.id;
        sessionVersionsRef.current.set(changedId, readerSessionContentKey(initialSession));
        clearReaderChapterCaches({chapterId: changedId, sessionCache: sessionCache.current, warmState: imageWarmStateRef.current});
        invalidateReaderPageRequestsForChapter(pageRequestTokensRef.current, {epoch: pageLoadEpochRef.current, chapterId: changedId});
        pageStateRef.current = dropReaderChapterPages(pageStateRef.current, changedId);
        setReaderPageState((current) => dropReaderChapterPages(current, changedId));
        if (position.activeChapterId === changedId) {
          setActivePageIndex(plan.activePageIndex);
          activeWebtoonPageRef.current = {chapterId: changedId, pageIndex: plan.activePageIndex};
        }
        if (position.pagedChapterId === changedId) setPagedPageIndex(plan.pagedPageIndex);
        if (position.layoutMode === "webtoon" && position.activeChapterId === changedId) setPendingScroll(createReaderSeekRequest(changedId, plan.activePageIndex));
        const selected = position.layoutMode === "webtoon" ? position.activeChapterId === changedId : position.pagedChapterId === changedId;
        const cursor = selected ? (position.layoutMode === "webtoon" ? plan.activePageIndex : plan.pagedPageIndex) : 0;
        void loadPages(initialSession, {cursor, replace: true});
      }
      return;
    }
    const preferences = initialSession.preferences || {};
    const nextLayoutMode = normalizeLayoutMode(preferences.layoutMode || (preferences.readingMode === "paged" ? "single" : "webtoon"));
    const bookmarkPage = clampPage(
      Number.isInteger(initialSession?.progress?.bookmark?.pageIndex) ? initialSession.progress.bookmark.pageIndex : 0,
      initialSession.pageCount || 1
    );
    const hydratedBootPageState = bootPagesPendingRef.current ? createBootPageState(initialSession, initialPagesData) : new Map();
    const hasHydratedBootPages = hydratedBootPageState.size > 0;
    bootPagesPendingRef.current = false;
    sessionCache.current.clear();
    pageLoadEpochRef.current += 1;
    sessionVersionsRef.current.clear();
    sessionVersionsRef.current.set(initialSession.chapter.id, readerSessionContentKey(initialSession));
    pageRequestTokensRef.current.clear();
    clearImageWarmState(imageWarmStateRef.current);
    setSessionMap(new Map([[initialSession.chapter.id, initialSession]]));
    setReaderPageState(() => hydratedBootPageState);
    setWebtoonChapterIds([initialSession.chapter.id]);
    setPendingScroll(null);
    setBookmarks(Array.isArray(initialSession.bookmarks) ? initialSession.bookmarks : []);
    setLayoutMode(nextLayoutMode);
    setReadingDirection(DIRECTIONS.includes(preferences.readingDirection) ? preferences.readingDirection : "ltr");
    setPageFit(PAGE_FITS.includes(preferences.pageFit) ? preferences.pageFit : "width");
    setShowSidebar(preferences.showSidebar === true);
    setShowPageNumbers(preferences.showPageNumbers !== false);
    setActiveChapterId(initialSession.chapter.id);
    activeWebtoonPageRef.current = {chapterId: initialSession.chapter.id, pageIndex: bookmarkPage};
    scrollDirectionRef.current = "forward";
    setActivePageIndex(bookmarkPage);
    setPagedChapterId(initialSession.chapter.id);
    setPagedPageIndex(bookmarkPage);
    const initialWindow = nextLayoutMode === "webtoon" ? webtoonSeekWindow({pageIndex: bookmarkPage,
      pageCount: initialSession.pageCount, chunkSize: PAGE_CHUNK_SIZE,
      previousCushion: DEFAULT_PRELOAD_CONFIG.previousCushion, aheadCount: DEFAULT_PRELOAD_CONFIG.aheadCount})
      : {cursor: Math.max(0, bookmarkPage - (bookmarkPage % pagesPerStep(nextLayoutMode))), pageSize: PAGE_CHUNK_SIZE};
    const bootPages = hydratedBootPageState.get(initialSession.chapter.id)?.pages || [];
    const needsWindow = nextLayoutMode === "webtoon" && bookmarkPage > 0
      ? !hasReaderPageWindow(bootPages, initialWindow.cursor, initialWindow.pageSize, initialSession.pageCount || 1)
      : !hasHydratedBootPages || initialWindow.cursor > 0;
    if (needsWindow) {
      void loadPages(initialSession, {...initialWindow, replace: true});
    }
    if (!denied && nextLayoutMode === "webtoon" && bookmarkPage > 0) setPendingScroll(createReaderSeekRequest(initialSession.chapter.id, bookmarkPage));
  }, [initialPagesData, initialSession, loadPages, routeKey, setPendingScroll, setReaderPageState, status]);

  useEffect(() => {
    if (!title || !activeChapterId) {
      return;
    }
    const nextPath = buildReaderPath(title.libraryTypeSlug || title.mediaType || typeSlug || "manga", title.id, activeChapterId);
    if (window.location.pathname !== nextPath) {
      window.history.replaceState(null, "", nextPath);
    }
  }, [activeChapterId, title, typeSlug]);

  useEffect(() => {
    if (!title || !activeSession?.chapter?.id || pendingScroll) {
      return;
    }
    const pageCount = Math.max(1, Number.parseInt(String(activeSession.pageCount || 1), 10) || 1);
    const pageIndex = clampPage(activePageDisplayIndex, pageCount);
    const timer = setTimeout(() => {
      void requestJson("/api/moon-v3/user/reader/progress", {
        method: "PUT",
        json: {
          mediaId: title.id,
          chapterLabel: activeSession.chapter?.label || "Chapter",
          positionRatio: pageRatio(pageIndex, pageCount),
          bookmark: {
            titleId: title.id,
            chapterId: activeSession.chapter.id,
            pageIndex
          }
        }
      });
    }, 350);
    return () => clearTimeout(timer);
  }, [activePageDisplayIndex, activeSession, pendingScroll, title]);

  useEffect(() => {
    const cancel = (event) => { if (cancelsWebtoonSeek(event)) cancelWebtoonSeek(); };
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) window.addEventListener(type, cancel, {capture: true, passive: true});
    return () => { for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) window.removeEventListener(type, cancel, true); };
  }, [cancelWebtoonSeek]);

  useEffect(() => {
    if (isPaged || typeof IntersectionObserver === "undefined") {
      pageObserverRef.current?.disconnect();
      pageObserverRef.current = null;
      return;
    }
    const nodes = Array.from(document.querySelectorAll("[data-reader-page]"));
    const candidates = new Set();
    let frame = 0, closed = false, realign = true;
    const findPage = (request) => document.querySelector(`[data-reader-page][data-chapter-id="${cssEscape(request.chapterId)}"][data-page-index="${request.pageIndex}"]`);
    const geometry = () => ({findPage, viewportHeight: window.innerHeight,
      scrollBy: (options) => window.scrollBy(options), getScrollY: () => window.scrollY,
      getMaxScrollY: () => Math.max(0, document.documentElement.scrollHeight - window.innerHeight)});
    const update = () => {
      frame = 0;
      if (closed || pendingScrollRef.current) return;
      const anchor = passiveSeekAnchorRef.current;
      const currentAnchor = anchor && anchor.version === sessionVersionsRef.current.get(anchor.request.chapterId)
        && anchor.request.chapterId === readingPositionRef.current.activeChapterId ? anchor : null;
      if (anchor && !currentAnchor) passiveSeekAnchorRef.current = null;
      if (currentAnchor && realign) alignWebtoonSeekAnchor(currentAnchor, geometry());
      realign = false;
      const selected = (currentAnchor && visibleWebtoonPage(findPage(currentAnchor.request), window.innerHeight))
        || selectWebtoonPage(candidates, window.innerHeight);
      if (!selected) return;
      const previous = activeWebtoonPageRef.current;
      if (previous.chapterId === selected.chapterId && previous.pageIndex === selected.pageIndex) return;
      activeWebtoonPageRef.current = {chapterId: selected.chapterId, pageIndex: selected.pageIndex};
      scrollDirectionRef.current = selected.chapterId === previous.chapterId && selected.pageIndex < previous.pageIndex ? "backward" : "forward";
      setActiveChapterId(selected.chapterId);
      setActivePageIndex(selected.pageIndex);
    };
    const schedule = (withAlignment = false) => {
      realign ||= withAlignment;
      if (!closed && !frame) frame = window.requestAnimationFrame(update);
    };
    const rebuild = () => {
      pageObserverRef.current?.disconnect();
      candidates.clear();
      // Observe the whole viewport, including short pages at document edges. Rank using a height-based pixel band.
      const observer = new IntersectionObserver((entries) => {
        if (closed || pageObserverRef.current !== observer) return;
        updateWebtoonCandidates(candidates, entries);
        schedule(false);
      }, {rootMargin: "0px", threshold: 0});
      pageObserverRef.current = observer;
      for (const node of nodes) observer.observe(node);
      schedule(true);
    };
    const onScroll = () => schedule(false);
    const onResize = () => rebuild();
    rebuild();
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => schedule(true));
    const flow = document.querySelector(".reader-webtoon-flow");
    if (flow) resize?.observe(flow);
    window.addEventListener("scroll", onScroll, {passive: true});
    window.addEventListener("resize", onResize);
    return () => {
      closed = true;
      pageObserverRef.current?.disconnect();
      resize?.disconnect();
      if (frame) window.cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
    };
  }, [chapterId, isPaged, pageState, pendingScroll, webtoonChapterIds]);

  useEffect(() => {
    if (!isPaged && pendingScrollRef.current) return;
    const session = isPaged ? currentPagedSession : activeSession;
    const activeIndex = isPaged ? pagedPageIndex : activePageIndex;
    if (!session?.chapter?.id) {
      return;
    }
    const pageCount = Math.max(1, Number.parseInt(String(session.pageCount || 1), 10) || 1);
    const entry = pageState.get(session.chapter.id);
    const plan = resolveReaderPreloadPlan({
      layoutMode,
      activeIndex,
      pageCount,
      loadedPages: entry?.pages || [],
      chunkSize: PAGE_CHUNK_SIZE,
      aheadCount: preloadConfig.aheadCount,
      previousCushion: preloadConfig.previousCushion,
      scrollDirection: scrollDirectionRef.current
    });
    recordReaderTelemetry({
      type: "preload-queue",
      titleId: title?.id || "",
      chapterId: session.chapter.id,
      layoutMode,
      direction: scrollDirectionRef.current,
      activeIndex,
      pageCount,
      queueDepth: plan.metadataRequests.length + plan.warmIndexes.length,
      metadataRequestCount: plan.metadataRequests.length,
      warmRequestCount: plan.warmIndexes.length,
      inFlightPageRequests: pageRequestTokensRef.current.size,
      ...countDecodedReaderPages(imageWarmStateRef.current.values(), {
        chapterId: session.chapter.id,
        activeIndex
      })
    });
    if (!entry?.loading) {
      for (const request of plan.metadataRequests) {
        void loadPages(session, {cursor: request.cursor, pageSize: request.pageSize});
      }
    }
    void warmPageImages(session, plan.warmIndexes);
    if (!isPaged || !plan.prefetchNextChapter || !session.nextChapterId) {
      return;
    }
    void fetchSession(session.nextChapterId).then((nextSession) => {
      if (!nextSession?.chapter?.id) {
        return;
      }
      const nextEntry = pageState.get(nextSession.chapter.id);
      if (nextEntry?.loading || hasReaderPageWindow(nextEntry?.pages || [], 0, Math.min(3, nextSession.pageCount || 1), nextSession.pageCount || 1)) {
        return;
      }
      void loadPages(nextSession, {cursor: 0, pageSize: PAGE_CHUNK_SIZE, replace: true});
    });
  }, [
    activePageIndex,
    activeSession,
    currentPagedSession,
    fetchSession,
    isPaged,
    layoutMode,
    loadPages,
    pageState,
    pagedPageIndex,
    pendingScroll,
    preloadConfig.aheadCount,
    preloadConfig.previousCushion,
    title?.id,
    warmPageImages
  ]);

  useEffect(() => {
    if (!pendingScroll) return;
    const anchor = preparingSeekRef.current;
    if (isPaged || !anchor || pendingScroll.chapterId !== activeChapterId
      || anchor.version !== sessionVersionsRef.current.get(pendingScroll.chapterId)) { cancelWebtoonSeek(); return; }
    let frame = 0, closed = false;
    const align = () => {
      if (closed || preparingSeekRef.current !== anchor) return;
      if (Date.now() - anchor.startedAt > 30000) { cancelWebtoonSeek(); return; }
      const result = alignWebtoonSeekAnchor(anchor, {
        findPage: (request) => document.querySelector(`[data-reader-page][data-chapter-id="${cssEscape(request.chapterId)}"][data-page-index="${request.pageIndex}"]`),
        viewportHeight: window.innerHeight, scrollBy: (options) => window.scrollBy(options), getScrollY: () => window.scrollY,
        getMaxScrollY: () => Math.max(0, document.documentElement.scrollHeight - window.innerHeight),
        metadataLoading: hasReaderPageRequestForChapter(pageRequestTokensRef.current, {epoch: pageLoadEpochRef.current, chapterId: pendingScroll.chapterId})
      });
      if (result.settled) {
        passiveSeekAnchorRef.current = anchor;
        preparingSeekRef.current = null;
        pendingScrollRef.current = null;
        setPendingScrollState(null);
        return;
      }
      frame = window.requestAnimationFrame(align);
    };
    frame = window.requestAnimationFrame(align);
    return () => { closed = true; window.cancelAnimationFrame(frame); };
  }, [activeChapterId, cancelWebtoonSeek, isPaged, pageState, pendingScroll]);

  const persistPreference = useCallback(async (next = {}) => {
    if (!title) {
      return;
    }
    await requestJson("/api/moon-v3/user/reader/preferences", {
      method: "PUT",
      json: {
        typeSlug: title.libraryTypeSlug || title.mediaType || typeSlug || "manga",
        titleId: title.id,
        layoutMode,
        readingDirection,
        pageFit,
        showSidebar,
        showPageNumbers,
        ...next
      }
    });
  }, [layoutMode, pageFit, readingDirection, showPageNumbers, showSidebar, title, typeSlug]);

  const loadChapterRows = useCallback(async ({append = false} = {}) => {
    if (!title?.id || chapterRowsLoading) {
      return;
    }
    const cursor = append ? chapterPageInfo?.nextCursor || "" : "";
    if (append && !cursor) {
      return;
    }
    setChapterRowsLoading(true);
    const result = await requestJson(chapterRowsUrlFor(title.id, cursor));
    if (result.ok) {
      setChapterRows((current) => append ? mergeChapterRows(current, result.payload?.chapters || []) : result.payload?.chapters || []);
      setChapterPageInfo(result.payload?.pageInfo || null);
    }
    setChapterRowsLoading(false);
  }, [chapterPageInfo?.nextCursor, chapterRowsLoading, title?.id]);

  useEffect(() => {
    if ((settingsOpen || showSidebar) && title?.id && !chapterRows.length && !chapterRowsLoading) {
      void loadChapterRows();
    }
  }, [chapterRows.length, chapterRowsLoading, loadChapterRows, settingsOpen, showSidebar, title?.id]);

  const openPagedChapter = useCallback(async (nextChapterId, nextPageIndex = 0) => {
    cancelWebtoonSeek();
    const session = await fetchSession(nextChapterId);
    if (!session || !title) {
      return;
    }
    const safePageIndex = clampPage(nextPageIndex, session.pageCount || 1);
    const ready = await preparePagedPage(session, safePageIndex, {message: "Preparing chapter."});
    if (!ready) {
      return;
    }
    setPagedChapterId(nextChapterId);
    setPagedPageIndex(safePageIndex);
    setActiveChapterId(nextChapterId);
    setActivePageIndex(safePageIndex);
    window.history.replaceState(null, "", buildReaderPathForTitle(title, nextChapterId));
  }, [cancelWebtoonSeek, fetchSession, preparePagedPage, title]);

  const goPreviousPaged = useCallback(async () => {
    const step = pagesPerStep(layoutMode);
    if (pagedPageIndex > 0) {
      const nextIndex = Math.max(0, pagedPageIndex - step);
      const ready = await preparePagedPage(currentPagedSession, nextIndex, {message: "Preparing previous page."});
      if (!ready) {
        return;
      }
      setPagedPageIndex(nextIndex);
      setActivePageIndex(nextIndex);
      return;
    }
    if (currentPagedSession?.previousChapterId) {
      const previousSession = await fetchSession(currentPagedSession.previousChapterId);
      if (previousSession) {
        await openPagedChapter(previousSession.chapter.id, Math.max(0, (previousSession.pageCount || 1) - 1));
      }
    }
  }, [currentPagedSession, fetchSession, layoutMode, openPagedChapter, pagedPageIndex, preparePagedPage]);

  const goNextPaged = useCallback(async () => {
    const step = pagesPerStep(layoutMode);
    const pageCount = Math.max(1, Number.parseInt(String(currentPagedSession?.pageCount || 1), 10) || 1);
    if (pagedPageIndex + step < pageCount) {
      const nextIndex = Math.min(pageCount - 1, pagedPageIndex + step);
      const ready = await preparePagedPage(currentPagedSession, nextIndex, {message: "Preparing next page."});
      if (!ready) {
        return;
      }
      setPagedPageIndex(nextIndex);
      setActivePageIndex(nextIndex);
      return;
    }
    if (currentPagedSession?.nextChapterId) {
      await openPagedChapter(currentPagedSession.nextChapterId, 0);
    }
  }, [currentPagedSession, layoutMode, openPagedChapter, pagedPageIndex, preparePagedPage]);

  const goVisualNext = useCallback(() => {
    cancelWebtoonSeek();
    if (!isPaged) {
      window.scrollBy({top: Math.round(window.innerHeight * 0.88), behavior: "smooth"});
      return;
    }
    void (visualRtl ? goPreviousPaged() : goNextPaged());
  }, [cancelWebtoonSeek, goNextPaged, goPreviousPaged, isPaged, visualRtl]);

  const goVisualPrevious = useCallback(() => {
    cancelWebtoonSeek();
    if (!isPaged) {
      window.scrollBy({top: -Math.round(window.innerHeight * 0.88), behavior: "smooth"});
      return;
    }
    void (visualRtl ? goNextPaged() : goPreviousPaged());
  }, [cancelWebtoonSeek, goNextPaged, goPreviousPaged, isPaged, visualRtl]);

  const addBookmark = useCallback(async () => {
    if (!title || !activeSession?.chapter?.id) {
      return;
    }
    const bookmarkPage = isPaged ? pagedPageIndex : activePageIndex;
    const result = await requestJson("/api/moon-v3/user/reader/bookmarks", {
      method: "POST",
      json: {
        titleId: title.id,
        chapterId: activeSession.chapter.id,
        pageIndex: bookmarkPage,
        label: `${activeSession.chapter.label || "Chapter"} - Page ${bookmarkPage + 1}`
      }
    });
    if (result.ok) {
      const bookmarksResult = await requestJson(`/api/moon-v3/user/reader/bookmarks?titleId=${encodeURIComponent(title.id)}`);
      if (bookmarksResult.ok) {
        setBookmarks(Array.isArray(bookmarksResult.payload?.bookmarks) ? bookmarksResult.payload.bookmarks : []);
      }
    }
  }, [activePageIndex, activeSession, isPaged, pagedPageIndex, title]);

  const loadMoreWebtoon = useCallback(async () => {
    if (pendingScrollRef.current) return null;
    const lastChapterId = webtoonChapterIds[webtoonChapterIds.length - 1];
    const lastSession = sessionMap.get(lastChapterId);
    const current = pageState.get(lastChapterId);
    const action = resolveWebtoonLoadMoreAction({session: lastSession, entry: current});
    if (!action.ready) {
      recordReaderTelemetry({
        type: "caught-buffer",
        titleId: title?.id || "",
        chapterId: lastChapterId,
        layoutMode,
        activeIndex: activePageIndex,
        ok: false,
        reason: "webtoon_chunk_not_ready"
      });
      return null;
    }
    if (action.done) {
      return false;
    }
    if (Object.hasOwn(action, "cursor")) {
      if (action.cursor === "" || action.cursor == null) {
        return null;
      }
      if (!await loadPages(lastSession, {cursor: action.cursor, replace: action.replace === true})) throw new Error("Connection delayed. Retry loading these pages.");
      return true;
    }
    const nextSession = await fetchSession(action.nextChapterId);
    if (!nextSession) {
      return null;
    }
    setWebtoonChapterIds((currentIds) => currentIds.includes(nextSession.chapter.id) ? currentIds : [...currentIds, nextSession.chapter.id]);
    if (!await loadPages(nextSession, {cursor: 0, replace: true})) throw new Error("Connection delayed. Retry loading these pages.");
    return true;
  }, [activePageIndex, fetchSession, layoutMode, loadPages, pageState, sessionMap, title?.id, webtoonChapterIds]);

  const handleSeek = useCallback((nextIndex) => {
    const safeIndex = clampPage(nextIndex, activePageCount);
    if (isPaged) {
      void (async () => {
        const ready = await preparePagedPage(currentPagedSession, safeIndex, {message: "Preparing page."});
        if (!ready) {
          return;
        }
        setPagedPageIndex(safeIndex);
        setActivePageIndex(safeIndex);
      })();
      return;
    }
    setActivePageIndex(safeIndex);
    setPendingScroll(createReaderSeekRequest(activeChapterId, safeIndex));
    const current = pageState.get(activeChapterId);
    const {cursor, pageSize} = webtoonSeekWindow({pageIndex: safeIndex, pageCount: activePageCount, chunkSize: PAGE_CHUNK_SIZE,
      previousCushion: preloadConfig.previousCushion, aheadCount: preloadConfig.aheadCount});
    if (!hasReaderPageWindow(current?.pages || [], cursor, pageSize, activePageCount)) {
      recordReaderTelemetry({
        type: "caught-buffer",
        titleId: title?.id || "",
        chapterId: activeChapterId,
        layoutMode,
        pageIndex: safeIndex,
        activeIndex: activePageIndex,
        pageCount: activePageCount,
        ok: false,
        reason: "seek_metadata_missing"
      });
      void loadPages(activeSession, {cursor, pageSize});
    }
  }, [activeChapterId, activePageCount, activePageIndex, activeSession, currentPagedSession, isPaged, layoutMode, loadPages, pageState, preloadConfig.aheadCount, preloadConfig.previousCushion, preparePagedPage, setPendingScroll, title?.id]);

  const updateLayoutMode = (value) => {
    cancelWebtoonSeek();
    const nextValue = normalizeLayoutMode(value);
    setLayoutMode(nextValue);
    void persistPreference({layoutMode: nextValue, readingMode: nextValue === "webtoon" ? "infinite" : "paged"});
  };

  const updateReadingDirection = (value) => {
    const nextValue = DIRECTIONS.includes(value) ? value : "ltr";
    setReadingDirection(nextValue);
    void persistPreference({readingDirection: nextValue});
  };

  const updatePageFit = (value) => {
    cancelWebtoonSeek();
    const nextValue = PAGE_FITS.includes(value) ? value : "width";
    setPageFit(nextValue);
    void persistPreference({pageFit: nextValue});
  };

  const applyAction = useCallback((action) => {
    switch (action) {
      case READER_INPUT_ACTIONS.NEXT:
        if (!settingsOpen) {
          goVisualNext();
        }
        break;
      case READER_INPUT_ACTIONS.PREVIOUS:
        if (!settingsOpen) {
          goVisualPrevious();
        }
        break;
      case READER_INPUT_ACTIONS.TOGGLE_SETTINGS:
        setSettingsOpen((value) => !value);
        break;
      case READER_INPUT_ACTIONS.CLOSE_SETTINGS:
        setSettingsOpen(false);
        if (document.fullscreenElement) {
          void document.exitFullscreen?.();
        }
        break;
      case READER_INPUT_ACTIONS.TOGGLE_CONTROLS:
        setControlsVisible((value) => !value);
        break;
      case READER_INPUT_ACTIONS.BOOKMARK:
        void addBookmark();
        break;
      case READER_INPUT_ACTIONS.FULLSCREEN:
        void document.documentElement.requestFullscreen?.();
        break;
      case READER_INPUT_ACTIONS.SETTINGS_SCROLL_DOWN:
        settingsRef.current?.scrollBy?.({top: 120, behavior: "smooth"});
        break;
      case READER_INPUT_ACTIONS.SETTINGS_SCROLL_UP:
        settingsRef.current?.scrollBy?.({top: -120, behavior: "smooth"});
        break;
      default:
        break;
    }
  }, [addBookmark, goVisualNext, goVisualPrevious, settingsOpen]);

  useEffect(() => {
    const onKeyDown = (event) => {
      const action = resolveKeyboardAction(event);
      if (!action) {
        return;
      }
      event.preventDefault();
      applyAction(action);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [applyAction]);

  useEffect(() => {
    let frame = 0;
    const pollGamepad = () => {
      const actions = resolveGamepadActions(navigator.getGamepads?.() || [], inputStateRef.current, {
        settingsOpen,
        documentHidden: document.visibilityState === "hidden"
      });
      for (const action of actions) {
        applyAction(action);
      }
      frame = window.requestAnimationFrame(pollGamepad);
    };
    const onGamepadConnected = () => {
      inputStateRef.current.connected = true;
    };
    const onGamepadDisconnected = () => {
      inputStateRef.current = createReaderInputState();
    };
    window.addEventListener("gamepadconnected", onGamepadConnected);
    window.addEventListener("gamepaddisconnected", onGamepadDisconnected);
    frame = window.requestAnimationFrame(pollGamepad);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("gamepadconnected", onGamepadConnected);
      window.removeEventListener("gamepaddisconnected", onGamepadDisconnected);
    };
  }, [applyAction, settingsOpen]);

  useEffect(() => {
    const hideTimer = setTimeout(() => {
      if (!settingsOpen) {
        setControlsVisible(false);
      }
    }, 2600);
    return () => clearTimeout(hideTimer);
  }, [controlsVisible, settingsOpen]);

  const onPointerDown = (event) => {
    pointerStartRef.current = {x: event.clientX, y: event.clientY};
    setControlsVisible(true);
  };

  const onPointerUp = (event) => {
    const action = resolvePointerSwipe(pointerStartRef.current, {x: event.clientX, y: event.clientY});
    pointerStartRef.current = null;
    if (action) {
      applyAction(action);
    }
  };

  if (chrome.authFailure?.code === "READER_REQUIRED") return <p role="status">Opening Discord access help…</p>;
  if (status === 403 || chrome.authFailure?.status === 403) {
    return <main className="reader-app"><div className="reader-empty-panel"><h2>Access denied</h2><p>You do not have permission to read this title.</p><a href="/library">Back to library</a></div></main>;
  }

  if (!chrome.loaded || (loading && !initialSession)) {
    return <><p role="status">{recovering || chrome.recovering ? "Checking your session…" : "Opening reader…"}</p><ReaderInitialSkeleton /></>;
  }

  if (chrome.loaded && chrome.authError && !chrome.auth) {
    const returnTo = typeof window === "undefined" ? "/reader" : `${window.location.pathname}${window.location.search}`;
    const loginHref = chrome.loginUrl || `/login?returnTo=${encodeURIComponent(returnTo)}`;
    return (
      <main className="reader-app">
        <div className="reader-empty-panel">
          <p role="status">{chrome.recovering ? "Checking your session…" : "Session check delayed. Please try again."}</p>
          <button type="button" disabled={chrome.recovering} onClick={() => retrySession()}>Retry</button> <a href="/library">Back to library</a>
        </div>
      </main>
    );
  }

  if (!chrome.auth || status === 401) {
    return <ReaderInitialSkeleton />;
  }

  if (error && !initialSession) {
    return <main className="reader-app"><div className="reader-empty-panel"><p>{error}</p><button type="button" onClick={refreshInitialSession}>Retry</button> <a href="/library">Back to library</a></div></main>;
  }

  if (!title || !initialSession) {
    return <main className="reader-app"><div className="reader-empty-panel">Reader unavailable.</div></main>;
  }

  return (
    <main
      className={`reader-app ${controlsVisible || settingsOpen || refreshing ? "has-visible-controls" : ""}`.trim()}
      data-layout={layoutMode}
      data-fit={pageFit}
      data-sidebar={showSidebar}
      onMouseMove={() => setControlsVisible(true)}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
    >
      {recovering || chrome.authError ? <div role="status">Checking your session…</div> : error ? <div role="status">Connection delayed. <button type="button" onClick={refreshInitialSession}>Retry</button></div> : null}
      <GlobalLoadingOverlay
        active={loadingActivity.active || chapterRowsLoading || pageMetadataLoading}
        label={loadingActivity.active ? loadingActivity.label : chapterRowsLoading ? "Loading chapters." : "Loading pages."}
      />
      <div className="reader-tap-zone is-previous" onClick={goVisualPrevious} aria-hidden="true" />
      <div className="reader-tap-zone is-next" onClick={goVisualNext} aria-hidden="true" />

      <ReaderControls
        title={title}
        activeChapter={activeSession?.chapter || initialSession.chapter}
        activePageIndex={activePageDisplayIndex}
        pageCount={activePageCount}
        onBookmark={addBookmark}
        onSettings={() => setSettingsOpen((value) => !value)}
        onFullscreen={() => document.documentElement.requestFullscreen?.()}
        onPrevious={goVisualPrevious}
        onNext={goVisualNext}
        onSeek={handleSeek}
      />

      <ReaderStage
        title={title}
        layoutMode={layoutMode}
        pageFit={pageFit}
        spreadDirection={spreadDirection}
        isPaged={isPaged}
        spreadPages={spreadPages}
        pagedChapterId={pagedChapterId}
        webtoonChapters={webtoonChapters}
        showPageNumbers={showPageNumbers}
        loadingPages={currentPageEntry.loading}
        pageError={currentPageEntry.error}
        onRetryPages={id => {
          const session = sessionMap.get(id), entry = pageState.get(id);
          return loadPages(session, {cursor: entry?.errorCursor ?? 0, pageSize: entry?.errorPageSize ?? PAGE_CHUNK_SIZE, replace: !entry?.pages?.length});
        }}
        loadMoreReady={webtoonLoadMoreReady && !pendingScroll}
        loadMoreKey={webtoonLoadMoreKey}
        loadMore={loadMoreWebtoon}
      />

      {preparingMessage ? (
        <div className="reader-preparing" role="status" aria-live="polite">
          {preparingMessage}
        </div>
      ) : null}

      <ReaderSettings
        containerRef={settingsRef}
        title={title}
        activeChapterId={activeChapterId}
        bookmarks={bookmarks}
        chapterRows={chapterRows}
        chapterPageInfo={chapterPageInfo}
        chapterRowsLoading={chapterRowsLoading}
        isOpen={settingsOpen}
        pinned={showSidebar}
        isPaged={isPaged}
        layoutMode={layoutMode}
        readingDirection={readingDirection}
        pageFit={pageFit}
        showPageNumbers={showPageNumbers}
        onClose={() => setSettingsOpen(false)}
        onLayoutMode={updateLayoutMode}
        onReadingDirection={updateReadingDirection}
        onPageFit={updatePageFit}
        onPinned={(value) => {
          setShowSidebar(value);
          void persistPreference({showSidebar: value});
        }}
        onPageNumbers={(value) => {
          setShowPageNumbers(value);
          void persistPreference({showPageNumbers: value});
        }}
        onOpenPagedChapter={openPagedChapter}
        onLoadMoreChapters={() => loadChapterRows({append: true})}
      />
    </main>
  );
};

export default ReaderAppClient;

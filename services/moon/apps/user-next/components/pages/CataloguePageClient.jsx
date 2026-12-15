"use client";
/** @file URL-owned catalogue controls and recoverable, stable paged results. */
import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import dynamic from "next/dynamic";
import {requestJson, useMoonJson} from "../../lib/api.js";
import {CATALOGUE_VIEW_STORAGE_KEY, buildBrowseLetterState, buildCatalogueApiUrl, buildCataloguePageUrl,
  normalizeCatalogueSearchParams, normalizeCatalogueView} from "../../lib/browse.js";
import {canAppendCataloguePage, catalogueFailureMessage, validCataloguePage} from "../../lib/catalogueState.js";
import {getLibraryTypes} from "../../lib/navigationRoutes.js";
import {clearPersistentMoonJsonCacheForStatus} from "../../lib/persistentJsonCache.js";
import {mergePagedTitleRows} from "../../lib/titleList.js";
import {useMoonChrome} from "../MoonChromeContext.jsx";
import {AuthRequiredView, EmptyView} from "../StateView.jsx";
import {TitleCardGridSkeleton, TitleListInfiniteScroll, TitleRowListSkeleton} from "../TitleListLoading.jsx";
import LibraryTitleRow from "../LibraryTitleRow.jsx";
import CatalogueArtCard from "../catalogue/CatalogueArtCard.jsx";
import "../../app/catalogue-overview.css";

const CatalogueInfoPanel = dynamic(() => import("../catalogue/CatalogueInfoPanel.jsx"), {ssr: false});

const readView = () => {try {return window.localStorage.getItem(CATALOGUE_VIEW_STORAGE_KEY) || "";} catch {return "";}};
const saveView = view => {try {window.localStorage.setItem(CATALOGUE_VIEW_STORAGE_KEY, view);} catch { /* URL remains authoritative. */ }};

/** Render compact controls, accepted results and explicit recovery states.
 * @param {{initialSearchParams?: object, initialTypeSlug?: string, entry?: string}} props Initial route.
 * @returns {import("react").ReactNode} Library.
 */
export const CataloguePageClient = ({initialSearchParams = {}, initialTypeSlug = "", entry = "library"} = {}) => {
  const {auth, loaded: chromeLoaded = false, loginUrl, libraryTypes: chromeTypes = []} = useMoonChrome();
  const [filters, setFilters] = useState(() => normalizeCatalogueSearchParams(initialSearchParams,
    {fallbackType: initialTypeSlug, fallbackView: "grid"}));
  const [search, setSearch] = useState(filters.query);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [page, setPage] = useState(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState("");
  const [authFailure, setAuthFailure] = useState(0);
  const [infoTitle, setInfoTitle] = useState(null);
  const closeInfo = useCallback(() => setInfoTitle(null), []);
  const historyMode = useRef("replace"), filterButton = useRef(null), moreRequest = useRef(null), moreSequence = useRef(0);
  const requestKey = useMemo(() => buildCatalogueApiUrl(filters), [filters]);
  const currentRequest = useRef(requestKey); currentRequest.current = requestKey;
  const {loading, refreshing, error, status, data, dataUrl, dirty, refresh} = useMoonJson(requestKey, {
    enabled: Boolean(chromeLoaded && auth), keepPreviousData: true,
    persistentCache: {userKey: auth?.discordUserId, scope: "library"}, fallback: null,
    liveMode: "manual", validatePayload: validCataloguePage, timeoutMs: 15000
  });
  useEffect(() => {
    if (!filters.explicitView) {const saved = readView(); if (["grid", "rows"].includes(saved)) setFilters(current => ({...current, view: saved}));}
    // Apply the saved preference only on mount; URL history owns later navigation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const timer = setTimeout(() => {const query = search.trim(); setFilters(current => current.query === query ? current : {...current, query});}, 250);
    return () => clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    const url = buildCataloguePageUrl(filters);
    if (url !== window.location.pathname + window.location.search) window.history[historyMode.current === "push" ? "pushState" : "replaceState"](window.history.state, "", url);
    historyMode.current = "replace";
  }, [filters]);
  useEffect(() => {
    const restore = () => {
      historyMode.current = "replace";
      const match = window.location.pathname.match(/^\/library\/([^/?#]+)/);
      const next = normalizeCatalogueSearchParams(new URLSearchParams(window.location.search),
        {fallbackType: match?.[1] || "", fallbackView: "grid"});
      setSearch(next.query); setFilters(next);
    };
    window.addEventListener("popstate", restore); return () => window.removeEventListener("popstate", restore);
  }, []);
  useEffect(() => {setInfoTitle(null);}, [requestKey, auth?.discordUserId]);
  useEffect(() => {if (validCataloguePage(data)) setPage({...data, titles: mergePagedTitleRows([], data.titles, {append: false}), requestKey: dataUrl, userKey: auth?.discordUserId});}, [data, dataUrl, auth?.discordUserId]);
  useEffect(() => {
    moreSequence.current++; moreRequest.current?.abort(); moreRequest.current = null; setLoadingMore(false); setMoreError("");
    return () => moreRequest.current?.abort();
  }, [requestKey]);
  const change = patch => {historyMode.current = "push"; setFilters(current => ({...current, ...patch}));};
  const reset = () => {setSearch(""); change({query: "", type: "all", letter: "", sort: "title"});};
  const updateView = view => {const next = normalizeCatalogueView(view); saveView(next); change({view: next});};
  const loadMore = useCallback(async () => {
    const cursor = page?.pageInfo?.nextCursor;
    if (moreRequest.current || refreshing || error || page?.requestKey !== requestKey || !page?.pageInfo?.hasMore || !cursor) return false;
    const sequence = ++moreSequence.current, controller = new AbortController(); moreRequest.current = controller;
    setLoadingMore(true); setMoreError(""); const deadline = setTimeout(() => controller.abort(), 15000);
    try {
      const result = await requestJson(buildCatalogueApiUrl({...filters, cursor}), {signal: controller.signal});
      if (sequence !== moreSequence.current || requestKey !== currentRequest.current) return false;
      if ([401, 403].includes(result.status)) {
        await clearPersistentMoonJsonCacheForStatus(result.status, auth?.discordUserId);
        setAuthFailure(result.status); setPage(null); return false;
      }
      if (!result.ok || !canAppendCataloguePage(result.payload, cursor)) {setMoreError("Could not load more titles. Try again."); return false;}
      setPage(current => ({...current, titles: mergePagedTitleRows(current.titles, result.payload.titles, {append: true}), pageInfo: result.payload.pageInfo}));
      return Boolean(result.payload.pageInfo.hasMore);
    } finally {clearTimeout(deadline); if (sequence === moreSequence.current) {moreRequest.current = null; setLoadingMore(false);}}
  }, [auth?.discordUserId, error, filters, page, refreshing, requestKey]);
  const effectiveStatus = authFailure || status;
  const shownPage = effectiveStatus === 401 || effectiveStatus === 403 || page?.userKey !== auth?.discordUserId ? null : page;
  const titles = shownPage?.titles || [], pending = !chromeLoaded || loading || refreshing || shownPage?.requestKey !== requestKey;
  const initialLoading = (!chromeLoaded || loading || refreshing) && !shownPage, isGrid = filters.view === "grid";
  const facets = shownPage?.facets?.byType || shownPage?.counts?.byType || {};
  const types = new Map(chromeTypes.map(type => [type.slug, type])); for (const type of getLibraryTypes(facets)) types.set(type.slug, type);
  const letters = buildBrowseLetterState(shownPage?.counts?.byLetter), activeFilters = Number(filters.type !== "all") + Number(Boolean(filters.letter));
  const matches = shownPage?.pageInfo?.total, retry = () => {moreSequence.current++; moreRequest.current?.abort(); moreRequest.current = null; setLoadingMore(false); setMoreError(""); void refresh();};
  if (chromeLoaded && (!auth || effectiveStatus === 401)) return <AuthRequiredView loginUrl={loginUrl} />;
  return <div className="moon-page-grid moon-browse-page moon-catalogue-page moon-catalogue-overview">
    <section className="moon-panel moon-section moon-browse-hero">
      <div className="moon-catalogue-heading">
      <div className="moon-section-head moon-browse-hero-head"><h1>Library</h1><span className="moon-muted" aria-live="polite">{shownPage
        ? `${titles.length} loaded · ${matches} ${matches === 1 ? "result" : "results"}` : error ? "Library unavailable" : "Loading titles…"}</span></div>
      <div className="moon-browse-search-shell"><svg className="moon-catalogue-search-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg><input className="moon-search-bar" type="search" value={search} onChange={event => setSearch(event.target.value)}
        placeholder="Search titles, tags, or creators" aria-label="Search the full catalogue" />
        {search ? <button className="moon-catalogue-clear" type="button" aria-label="Clear search" onClick={() => setSearch("")}>×</button> : null}</div>
      </div>
      <div className="moon-browse-filter-row" aria-label="Filter by media type">{[{slug: "all", label: "All"}, ...types.values()].map(type =>
        <button key={type.slug} type="button" className={`moon-pill moon-filter-pill ${filters.type === type.slug ? "is-active" : ""}`} aria-pressed={filters.type === type.slug}
          onClick={() => change({type: type.slug})}><span>{type.label}</span>{type.slug !== "all" && shownPage ? <small>{facets[type.slug] || 0}</small> : null}</button>)}</div>
      <div className="moon-catalogue-toolbar">
        <button ref={filterButton} type="button" className="moon-button moon-catalogue-filter-trigger" aria-expanded={filtersOpen} aria-controls="catalogue-options"
          onClick={() => setFiltersOpen(open => !open)}>Filters{activeFilters ? ` (${activeFilters})` : ""}</button>
        <label className="moon-catalogue-sort">Sort <select aria-label="Sort library" value={filters.sort} onChange={event => change({sort: event.target.value})}>
          <option value="title">A–Z</option><option value="recent">Recently updated</option></select></label>
        <div className="moon-catalogue-view-toggle" aria-label="Catalogue view">{["grid", "rows"].map(view => <button key={view} type="button"
          className={`moon-segment-button ${filters.view === view ? "is-active" : ""}`} aria-pressed={filters.view === view} onClick={() => updateView(view)}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">{view === "grid" ? <path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z"/> : <path d="M3 5h2m3 0h13M3 12h2m3 0h13M3 19h2m3 0h13"/>}</svg>{view === "grid" ? "Grid" : "Rows"}</button>)}</div>
        <button className="moon-button is-secondary moon-catalogue-refresh" type="button" onClick={retry} disabled={loading || refreshing || effectiveStatus === 403}
          aria-label={refreshing ? "Refreshing library" : "Refresh library"} title="Refresh library"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5"/><path d="M5 8a8 8 0 0 1 13-3l2 3M4 16l2 3a8 8 0 0 0 13-3"/></svg></button>
      </div>
      <div className={`moon-catalogue-options ${filtersOpen ? "is-open" : ""}`} id="catalogue-options" onKeyDown={event => {
        if (event.key === "Escape") {setFiltersOpen(false); filterButton.current?.focus();}}}>
        <nav className="moon-browse-letter-index" aria-label="Browse by letter"><button type="button" className={`moon-browse-letter-button ${!filters.letter ? "is-active" : ""}`}
          aria-pressed={!filters.letter} onClick={() => change({letter: ""})}>All</button>{letters.map(letter => <button key={letter.letter} type="button"
            className={`moon-browse-letter-button ${filters.letter === letter.letter ? "is-active" : ""}`} aria-pressed={filters.letter === letter.letter}
            disabled={Boolean(shownPage && !pending && letter.disabled && filters.letter !== letter.letter)} onClick={() => change({letter: letter.letter})}>{letter.letter}</button>)}</nav>
      </div>
      <div className="moon-catalogue-actions">{search || activeFilters || filters.sort !== "title" ? <button className="moon-button is-secondary" type="button" onClick={reset}>Reset filters</button> : null}
        {filters.letter ? <span className="moon-pill">Letter {filters.letter}</span> : null}</div>
    </section>
    <section className="moon-panel moon-section moon-browse-results" aria-busy={initialLoading || refreshing}>
      {error || authFailure ? <div className="moon-catalogue-notice" role="status"><p>{catalogueFailureMessage(effectiveStatus)}{titles.length ? " Showing previously loaded results." : ""}</p>
        {effectiveStatus !== 403 ? <button className="moon-button" type="button" onClick={retry}>Retry</button> : null}</div> : null}
      {!error && dirty ? <div className="moon-catalogue-notice" role="status">Library updated. <button className="moon-button is-secondary" type="button" onClick={retry}>Refresh results</button></div> : null}
      {!error && shownPage?.requestKey !== requestKey && titles.length ? <p className="moon-muted" role="status">Updating filters… Previous results remain visible.</p> : null}
      {initialLoading ? (isGrid ? <TitleCardGridSkeleton count={8} /> : <TitleRowListSkeleton count={5} />) : titles.length ? <>
        <div className={isGrid ? "moon-browse-grid" : "moon-library-title-list"}><TitleListInfiniteScroll key={`${requestKey}:${shownPage.requestKey}:${Boolean(moreError)}`} items={titles} loading={loadingMore}
          threshold={360} className="moon-infinite-list-sentinel" loadMore={moreError || pending || error ? async () => false : loadMore}
          renderItem={(title, index) => isGrid ? <CatalogueArtCard key={title.id} title={title} priority={index < 8} onInfo={setInfoTitle} /> : <LibraryTitleRow key={title.id} title={title} priority={index < 8} onInfo={setInfoTitle} />} /></div>
        {moreError ? <p className="moon-inline-error" role="status">{moreError}</p> : null}
        {shownPage.pageInfo.hasMore ? <div className="moon-browse-load-more"><button className="moon-button" type="button" disabled={loadingMore || pending || Boolean(error)}
          onClick={loadMore}>{loadingMore ? "Loading…" : moreError ? "Retry loading more" : "Load more"}</button></div> : null}
      </> : !error && shownPage && !pending ? <><EmptyView title="No titles match these filters" detail="Try a different search, type, or letter." />
        <button type="button" className="moon-button" onClick={reset}>Reset filters</button></> : null}
    </section>
    {infoTitle && shownPage ? <CatalogueInfoPanel key={infoTitle.id} title={infoTitle} onClose={closeInfo} /> : null}
  </div>;
};
export default CataloguePageClient;

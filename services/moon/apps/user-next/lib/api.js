"use client";

/**
 * @file Client-side Moon API helpers and hooks for the Next user app.
 */

import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {
  clearPersistentMoonJsonCache,
  clearPersistentMoonJsonCacheForStatus,
  isPersistentMoonJsonCacheable,
  readPersistentMoonJsonCache,
  writePersistentMoonJsonCache
} from "./persistentJsonCache.js";
import {buildMoonLoginPageHref, normalizeLoginReturnTo} from "./loginReturnTo.js";
import {LIVE_INVALIDATE_EVENT, shouldRefreshUrlForLiveDomains} from "./live.js";
import {beginGlobalLoadingActivity} from "./loadingActivity.js";
import {readingGenerationHeaders, observeReadingGeneration} from "../../shared/readingGeneration.js";
import {requestWithReadRecovery} from "../../shared/readRecovery.js";

/**
 * Perform a same-origin JSON request against Moon.
 *
 * @param {string} url
 * @param {RequestInit & {json?: unknown}} [options]
 * @returns {Promise<{ok: boolean, status: number, payload: any}>}
 */
const requestOnce = async (url, options = {}) => {
  try {
    const {json, ...fetchOptions} = options;
    const response = await fetch(url, {
      ...fetchOptions,
      headers: {
        ...readingGenerationHeaders(),
        ...(json == null ? {} : {"Content-Type": "application/json"}),
        ...(options.headers || {})
      },
      body: json == null ? options.body : JSON.stringify(json),
      cache: "no-store"
    });

    const text = await response.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = {raw: text};
      }
    }

    observeReadingGeneration({payload});
    return {
      ok: response.ok,
      status: response.status,
      payload
    };
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return {
        ok: false,
        status: 0,
        payload: {
          aborted: true,
          error: "This request was cancelled because a newer one started."
        }
      };
    }
    return {
      ok: false,
      status: 0,
      payload: {
        error: error instanceof Error ? error.message : String(error)
      }
    };
  }
};

/** Recover supported read-only requests without replaying mutations.
 * @param {string} url Same-origin URL.
 * @param {object} [options] Fetch options.
 * @returns {Promise<object>} Parsed response.
 */
export const requestJson = (url, options = {}) => requestWithReadRecovery(requestOnce, url, options);

/**
 * Normalize a user-facing return path before sending it to Moon auth routes.
 *
 * @param {string} [returnTo]
 * @returns {string}
 */
export const normalizeMoonReturnTo = (returnTo = "/") => {
  return normalizeLoginReturnTo(returnTo);
};

/**
 * Build the local Moon route that starts Discord OAuth in the current browser.
 *
 * @param {string} [returnTo]
 * @returns {string}
 */
export const buildMoonLoginHref = (returnTo = "/") =>
  buildMoonLoginPageHref(returnTo);

/**
 * Clear Moon's local auth session cookie.
 *
 * @returns {Promise<{ok: boolean, status: number, payload: any}>}
 */
export const logoutMoonSession = async () => {
  const result = await requestJson("/api/moon/auth/logout", {
    method: "POST"
  });
  await clearPersistentMoonJsonCache();
  return result;
};

/**
 * Fetch a Moon JSON endpoint whenever its dependencies change.
 *
 * @template T
 * @param {string | null} url
 * @param {{enabled?: boolean, fallback?: T, deps?: unknown[], keepPreviousData?: boolean, persistentCache?: false | {userKey?: string, scope?: string}, liveMode?: "auto" | "manual", validatePayload?: Function, timeoutMs?: number}} [options]
 * @returns {{
 *   loading: boolean,
 *   refreshing: boolean,
 *   error: string,
 *   status: number,
 *   data: T,
 *   dataUrl: string,
 *   dirty: boolean,
 *   refresh: () => Promise<void>,
 *   setData: import("react").Dispatch<import("react").SetStateAction<T>>
 * }}
 */
export const useMoonJson = (url, {enabled = true, fallback = /** @type {T} */ (null), deps = [], keepPreviousData = false, persistentCache = false, liveMode = "auto", validatePayload, timeoutMs = 0} = {}) => {
  const [loading, setLoading] = useState(Boolean(enabled && url));
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState(0);
  const [data, setData] = useState(fallback);
  const [dataUrl, setDataUrl] = useState("");
  const [dataUserKey, setDataUserKey] = useState("");
  const [dirty, setDirty] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const fallbackRef = useRef(fallback);
  const controllerRef = useRef(null);
  const requestSeqRef = useRef(0);
  const hasLoadedRef = useRef(false);
  const loadedUrlRef = useRef(url);
  const persistentUserKey = persistentCache && typeof persistentCache === "object"
    ? String(persistentCache.userKey || "")
    : "";
  const persistentScope = persistentCache && typeof persistentCache === "object"
    ? String(persistentCache.scope || "")
    : "";
  const persistentEnabled = Boolean(persistentUserKey && url && isPersistentMoonJsonCacheable(url));
  const persistentUserKeyRef = useRef(persistentUserKey);
  const persistentScopeRef = useRef(persistentScope);
  fallbackRef.current = fallback;
  persistentUserKeyRef.current = persistentUserKey;
  persistentScopeRef.current = persistentScope;

  const resolvePersistentCacheOptions = useCallback(() => {
    const nextUserKey = persistentUserKeyRef.current;
    const nextScope = persistentScopeRef.current;
    return {
      enabled: Boolean(nextUserKey && url && isPersistentMoonJsonCacheable(url)),
      userKey: nextUserKey,
      scope: nextScope
    };
  }, [url]);

  const fetchValue = useCallback(async () => {
    setRecovering(false);
    if (loadedUrlRef.current !== url) {
      loadedUrlRef.current = url; hasLoadedRef.current = false;
      setData(fallbackRef.current); setDataUrl(""); setError(""); setStatus(0);
    }
    requestSeqRef.current += 1;
    const requestSeq = requestSeqRef.current;
    controllerRef.current?.abort?.();
    controllerRef.current = null;

    if (!enabled || !url) {
      setLoading(false);
      setRefreshing(false);
      setError("");
      setStatus(0);
      setData(fallbackRef.current);
      setDataUrl("");
      hasLoadedRef.current = false;
      return;
    }

    const controller = new AbortController();
    controllerRef.current = controller;
    let loadedPersistentCache = false;
    const initialPersistentCache = resolvePersistentCacheOptions();
    if (initialPersistentCache.enabled) {
      const cachedPayload = await readPersistentMoonJsonCache({
        url,
        userKey: initialPersistentCache.userKey,
        scope: initialPersistentCache.scope
      });
      if (requestSeq !== requestSeqRef.current || controller.signal.aborted || initialPersistentCache.userKey !== persistentUserKeyRef.current) {
        return;
      }
      if (cachedPayload != null && (!validatePayload || validatePayload(cachedPayload))) {
        hasLoadedRef.current = true;
        loadedPersistentCache = true;
        setData(cachedPayload); setDataUrl(url); setDataUserKey(initialPersistentCache.userKey);
        setError("");
        setStatus(200);
      }
    }

    const shouldRefresh = loadedPersistentCache || (keepPreviousData && hasLoadedRef.current);
    setLoading(!shouldRefresh);
    setRefreshing(shouldRefresh);
    const endLoadingActivity = shouldRefresh ? () => {} : beginGlobalLoadingActivity("Loading page data.");
    let timedOut = false;
    const deadline = timeoutMs > 0 ? setTimeout(() => {timedOut = true; controller.abort();}, timeoutMs) : null;
    try {
      let result = await requestJson(url, {signal: controller.signal, onRecovery: value => {
        if (requestSeq === requestSeqRef.current && !controller.signal.aborted) setRecovering(Boolean(value));
      }});
      if (timedOut) result = {ok: false, status: 503, payload: {error: "The request took too long. Please try again."}};
      if (result.ok && validatePayload && !validatePayload(result.payload)) result = {ok: false, status: 503, payload: {error: "The library is temporarily unavailable. Please try again."}};
      if (requestSeq !== requestSeqRef.current || initialPersistentCache.userKey !== persistentUserKeyRef.current) {
        return;
      }
      if (result.payload?.aborted) {
        setLoading(false);
        setRefreshing(false);
        return;
      }
      if (!result.ok) {
        await clearPersistentMoonJsonCacheForStatus(result.status, initialPersistentCache.userKey);
        if (requestSeq !== requestSeqRef.current || initialPersistentCache.userKey !== persistentUserKeyRef.current) return;
        if (loadedPersistentCache && ![401, 403].includes(result.status)) {
          if (liveMode === "manual") setError(result.payload?.error || "Could not refresh saved results. Please try again.");
          setStatus(result.status);
          setLoading(false);
          setRefreshing(false);
          return;
        }
        setError(result.payload?.error || "Scriptarr could not finish loading this page.");
        setStatus(result.status);
        if ([401, 403].includes(result.status)) {
          setData(fallbackRef.current);
          setDataUrl("");
          hasLoadedRef.current = false;
        }
        setLoading(false);
        setRefreshing(false);
        return;
      }

      hasLoadedRef.current = true;
      setData(result.payload);
      setDataUrl(url);
      setDataUserKey(initialPersistentCache.userKey);
      setDirty(false);
      setError("");
      setStatus(result.status);
      setLoading(false);
      setRefreshing(false);
    } finally {
      if (deadline) clearTimeout(deadline);
      endLoadingActivity();
    }
  }, [enabled, keepPreviousData, liveMode, resolvePersistentCacheOptions, persistentUserKey, persistentScope, timeoutMs, url, validatePayload]);

  useEffect(() => {
    void fetchValue();
    return () => {
      controllerRef.current?.abort?.();
    };
  }, [fetchValue, ...deps]);

  useEffect(() => {
    if (!enabled || !url || typeof window === "undefined") {
      return undefined;
    }
    const onLiveInvalidate = (event) => {
      if (hasLoadedRef.current && shouldRefreshUrlForLiveDomains(url, event.detail?.domains || [])) {
        if (liveMode === "manual") setDirty(true); else void fetchValue();
      }
    };
    window.addEventListener(LIVE_INVALIDATE_EVENT, onLiveInvalidate);
    return () => window.removeEventListener(LIVE_INVALIDATE_EVENT, onLiveInvalidate);
  }, [enabled, fetchValue, liveMode, url]);

  useEffect(() => {
    if (!persistentEnabled || !hasLoadedRef.current || dataUrl !== url || dataUserKey !== persistentUserKey) {
      return;
    }
    void writePersistentMoonJsonCache({
      url,
      userKey: persistentUserKey,
      scope: persistentScope,
      payload: data
    });
  }, [data, dataUrl, dataUserKey, persistentEnabled, persistentScope, persistentUserKey, url]);

  return {loading, refreshing, recovering, error, status, data: persistentEnabled && dataUserKey !== persistentUserKey ? fallback : data, dataUrl, dirty, refresh: fetchValue, setData};
};

/**
 * Fetch the collapsed Moon chrome bootstrap payload.
 *
 * @returns {Promise<{
 *   branding: any,
 *   auth: any,
 *   loaded: boolean,
 *   bootstrap: any,
 *   libraryTypes: Array<{slug: string, label: string, count: number}>,
 *   authError: string,
 *   bootstrapError: string,
 *   loginUrl: string
 * }>}
 */
export const loadMoonChromeContext = async (returnTo = "/", options = {}) => {
  const normalizedReturnTo = normalizeMoonReturnTo(returnTo);
  const chrome = await requestJson(`/api/moon/chrome/bootstrap?returnTo=${encodeURIComponent(normalizedReturnTo)}`, options);
  const payload = chrome.ok ? chrome.payload || {} : {};
  const user = payload.user || payload.auth?.user || (payload.auth?.authenticated ? payload.auth : null);

  return {
    branding: payload.branding || {siteName: "Scriptarr"},
    auth: user,
    loaded: true,
    bootstrap: payload.bootstrap || null,
    libraryTypes: [],
    authError: payload.errors?.auth || (!chrome.ok && ![401, 403].includes(chrome.status) ? "Session verification is temporarily unavailable." : ""),
    authFailure: payload.authFailure || (!chrome.ok ? {status: chrome.status || 503, code: "SESSION_UNAVAILABLE", retryable: ![401, 403].includes(chrome.status)} : null),
    bootstrapError: payload.errors?.bootstrap || "",
    loginUrl: user ? "" : buildMoonLoginHref(normalizedReturnTo)
  };
};

/**
 * Resolve the same-origin Moon route that starts Discord OAuth.
 *
 * @param {string} [returnTo]
 * @returns {Promise<string>}
 */
export const loadMoonLoginUrl = async (returnTo = "/") => {
  return buildMoonLoginHref(returnTo);
};

/**
 * Memoize a simple lowercase search key.
 *
 * @param {unknown} value
 * @returns {string}
 */
export const useSearchKey = (value) =>
  useMemo(() => String(value || "").trim().toLowerCase(), [value]);

export default {
  buildMoonLoginHref,
  loadMoonChromeContext,
  loadMoonLoginUrl,
  normalizeMoonReturnTo,
  logoutMoonSession,
  requestJson,
  useMoonJson,
  useSearchKey
};

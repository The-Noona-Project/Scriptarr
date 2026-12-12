"use client";

/**
 * @file Client-side Moon API helpers for the dedicated reader app.
 */

import {useCallback, useEffect, useRef, useState} from "react";
import {beginGlobalLoadingActivity} from "./loadingActivity.js";
import {readerTelemetryNow, recordReaderTelemetry} from "./readerTelemetry.js";
import {readingGenerationHeaders, observeReadingGeneration} from "../../shared/readingGeneration.js";
import {requestWithReadRecovery} from "../../shared/readRecovery.js";

/**
 * Perform a same-origin JSON request through Moon.
 *
 * @param {string} url
 * @param {RequestInit & {json?: unknown, telemetry?: Record<string, unknown>}} [options]
 * @returns {Promise<{ok: boolean, status: number, payload: any}>}
 */
const requestOnce = async (url, options = {}) => {
  const startedAt = readerTelemetryNow();
  const telemetry = options.telemetry || null;
  try {
    const {json, telemetry: _telemetry, ...fetchOptions} = options;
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
    const result = {
      ok: response.ok,
      status: response.status,
      payload
    };
    if (telemetry) {
      recordReaderTelemetry({
        ...telemetry,
        ok: result.ok,
        status: result.status,
        durationMs: readerTelemetryNow() - startedAt
      });
    }
    return result;
  } catch (error) {
    if (telemetry) {
      recordReaderTelemetry({
        ...telemetry,
        ok: false,
        status: 0,
        durationMs: readerTelemetryNow() - startedAt,
        reason: error instanceof Error ? error.name || error.message : "request_error"
      });
    }
    if (error instanceof Error && error.name === "AbortError") {
      return {
        ok: false,
        status: 0,
        payload: {
          aborted: true,
          error: "This reader request was cancelled because a newer one started."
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

/** Recover supported read-only requests without replaying progress writes.
 * @param {string} url Same-origin URL.
 * @param {object} [options] Fetch options.
 * @returns {Promise<object>} Parsed response.
 */
export const requestJson = (url, options = {}) => requestWithReadRecovery(requestOnce, url, options);

/**
 * Fetch a Moon JSON endpoint whenever dependencies change.
 *
 * @template T
 * @param {string | null} url
 * @param {{enabled?: boolean, fallback?: T, deps?: unknown[], keepPreviousData?: boolean, telemetry?: Record<string, unknown>}} [options]
 * @returns {{
 *   loading: boolean,
 *   refreshing: boolean,
 *   error: string,
 *   status: number,
 *   data: T,
 *   refresh: () => Promise<void>,
 *   setData: import("react").Dispatch<import("react").SetStateAction<T>>
 * }}
 */
export const useMoonJson = (url, {enabled = true, fallback = /** @type {T} */ (null), deps = [], keepPreviousData = false, telemetry = null} = {}) => {
  const [loading, setLoading] = useState(Boolean(enabled && url));
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState(0);
  const [recovering, setRecovering] = useState(false);
  const [data, setData] = useState(fallback);
  const fallbackRef = useRef(fallback);
  const telemetryRef = useRef(telemetry);
  const controllerRef = useRef(null);
  const requestSeqRef = useRef(0);
  const hasLoadedRef = useRef(false);
  fallbackRef.current = fallback;
  telemetryRef.current = telemetry;

  const fetchValue = useCallback(async () => {
    setRecovering(false);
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
      hasLoadedRef.current = false;
      return;
    }

    const controller = new AbortController();
    controllerRef.current = controller;
    const shouldRefresh = keepPreviousData && hasLoadedRef.current;
    setLoading(!shouldRefresh);
    setRefreshing(shouldRefresh);
    const endLoadingActivity = shouldRefresh ? () => {} : beginGlobalLoadingActivity("Loading reader state.");
    try {
      const result = await requestJson(url, {signal: controller.signal, telemetry: telemetryRef.current, onRecovery: value => {
        if (requestSeq === requestSeqRef.current && !controller.signal.aborted) setRecovering(Boolean(value));
      }});
      if (requestSeq !== requestSeqRef.current) {
        return;
      }
      if (result.payload?.aborted) {
        setLoading(false);
        setRefreshing(false);
        return;
      }
      if (!result.ok) {
        setError(result.payload?.error || "Scriptarr could not finish loading the reader.");
        setStatus(result.status);
        if ([401, 403].includes(result.status)) {
          setData(null);
          hasLoadedRef.current = false;
        }
        setLoading(false);
        setRefreshing(false);
        return;
      }

      hasLoadedRef.current = true;
      setData(result.payload);
      setError("");
      setStatus(result.status);
      setLoading(false);
      setRefreshing(false);
    } finally {
      endLoadingActivity();
    }
  }, [enabled, keepPreviousData, url]);

  useEffect(() => {
    void fetchValue();
    return () => {
      controllerRef.current?.abort?.();
    };
  }, [fetchValue, ...deps]);

  return {loading, refreshing, recovering, error, status, data, refresh: fetchValue, setData};
};

const normalizeReturnTo = (returnTo = "/reader") => {
  const trimmed = typeof returnTo === "string" ? returnTo.trim() : "";
  if (!trimmed || /[\\\u0000-\u001f\u007f]/.test(trimmed)) {
    return "/reader";
  }
  let decoded = "";
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    return "/reader";
  }
  if (!decoded.startsWith("/") || decoded.startsWith("//") || decoded.startsWith("/api/") || /[\\\u0000-\u001f\u007f]/.test(decoded)) {
    return "/reader";
  }
  try {
    const parsed = new URL(decoded, "https://moon.local");
    return parsed.origin === "https://moon.local"
      ? `${parsed.pathname}${parsed.search}${parsed.hash}`
      : "/reader";
  } catch {
    return "/reader";
  }
};

/**
 * Fetch the collapsed Moon chrome context without mounting user-app chrome.
 *
 * @param {string} [returnTo]
 * @returns {Promise<{branding: any, auth: any, bootstrap: any, loginUrl: string}>}
 */
export const loadMoonChromeContext = async (returnTo = "/reader", options = {}) => {
  const chrome = await requestJson(`/api/moon/chrome/bootstrap?returnTo=${encodeURIComponent(normalizeReturnTo(returnTo))}`, options);
  const payload = chrome.ok ? chrome.payload || {} : {};
  const user = payload.user || payload.auth?.user || (payload.auth?.authenticated ? payload.auth : null);

  return {
    branding: payload.branding || {siteName: "Scriptarr"},
    auth: user,
    loaded: true,
    bootstrap: payload.bootstrap || null,
    authError: payload.errors?.auth || payload.errors?.bootstrap || (!chrome.ok && ![401, 403].includes(chrome.status) ? "Session verification is temporarily unavailable." : ""),
    authFailure: payload.authFailure || (!chrome.ok ? {status: chrome.status || 503, code: "SESSION_UNAVAILABLE", retryable: ![401, 403].includes(chrome.status)} : null),
    loginUrl: ""
  };
};

/**
 * Fetch a Discord OAuth URL only for signed-out reader states.
 *
 * @param {string} [returnTo]
 * @returns {Promise<string>}
 */
export const loadMoonLoginUrl = async (returnTo = "/reader") => {
  return `/login?returnTo=${encodeURIComponent(normalizeReturnTo(returnTo))}`;
};

export default {
  loadMoonChromeContext,
  loadMoonLoginUrl,
  requestJson,
  useMoonJson
};

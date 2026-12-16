/**
 * @file Normalize brokered Raven download runtime settings.
 */

export const RAVEN_DOWNLOAD_RUNTIME_KEY = "raven.download.runtime";
export const MIN_ACTIVE_TITLE_DOWNLOADS = 1;
export const MAX_ACTIVE_TITLE_DOWNLOADS = 8;
export const DEFAULT_ACTIVE_TITLE_DOWNLOADS = 2;

const normalizeString = (value, fallback = "") => {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || fallback;
};

const toInteger = (value, fallback) => {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isInteger(parsed) ? parsed : fallback;
};

/**
 * Normalize Raven download runtime settings from Vault.
 *
 * @param {Record<string, unknown> | null | undefined} value
 * @returns {{key: string, activeTitleDownloads: number, minActiveTitleDownloads: number, maxActiveTitleDownloads: number}}
 */
export const normalizeRavenDownloadRuntimeSettings = (value) => {
  const activeTitleDownloads = toInteger(value?.activeTitleDownloads, DEFAULT_ACTIVE_TITLE_DOWNLOADS);
  return {
    key: RAVEN_DOWNLOAD_RUNTIME_KEY,
    activeTitleDownloadsPerType: Math.max(1, Math.min(4, toInteger(value?.activeTitleDownloadsPerType, 1))),
    minActiveTitleDownloadsPerType: 1, maxActiveTitleDownloadsPerType: 4,
    activeTitleDownloads: Math.max(MIN_ACTIVE_TITLE_DOWNLOADS, Math.min(MAX_ACTIVE_TITLE_DOWNLOADS, activeTitleDownloads)),
    minActiveTitleDownloads: MIN_ACTIVE_TITLE_DOWNLOADS,
    maxActiveTitleDownloads: MAX_ACTIVE_TITLE_DOWNLOADS
  };
};

/**
 * Validate an admin-supplied active title download count.
 *
 * @param {unknown} value
 * @returns {{ok: true, value: number} | {ok: false, error: string}}
 */
export const validateActiveTitleDownloads = (value) => {
  const normalized = typeof value === "number" && Number.isFinite(value)
    ? String(value)
    : normalizeString(value);
  const parsed = Number.parseInt(normalized, 10);
  if (!Number.isInteger(parsed) || String(parsed) !== normalized) {
    return {ok: false, error: "activeTitleDownloads must be an integer from 1 to 8."};
  }
  if (parsed < MIN_ACTIVE_TITLE_DOWNLOADS || parsed > MAX_ACTIVE_TITLE_DOWNLOADS) {
    return {ok: false, error: "activeTitleDownloads must be between 1 and 8."};
  }
  return {ok: true, value: parsed};
};

/** Validate a supplied all-type bulk lane limit. @param {unknown} value Requested cap.
 * @returns {{ok:boolean,value?:number,error?:string}} Validation result. */
export const validateActiveTitleDownloadsPerType = value => {
  const normalized=typeof value === "number" ? String(value) : normalizeString(value);
  return ["1","2","3","4"].includes(normalized) ? {ok:true,value:Number(normalized)}
    : {ok:false,error:"activeTitleDownloadsPerType must be 1, 2, 3 or 4."};
};

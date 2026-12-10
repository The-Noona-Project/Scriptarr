/** @file Reader response boundary: download and metadata origins remain admin-only. */
import {readerChapterLabel, readerSynopsis} from "./readerChapterLabel.mjs";
const sourceKeys = new Set(["sourceurl", "currentsourceurl", "workkey", "requestworkkey"]);
const artworkKeys = new Set(["coverurl", "coverthumburl", "thumbnailurl", "imageurl", "avatarurl", "logourl"]);

/** Build a detached reader projection without changing durable download identities.
 * @param {any} value JSON response value.
 * @param {string} publicBaseUrl Configured first-party website origin.
 * @returns {any} JSON safe for reader and automation clients.
 */
export const withoutReaderSources = (value, publicBaseUrl) => {
  const origin = new URL(publicBaseUrl).origin;
  const firstParty = url => {
    if (typeof url !== "string" || !url) return true;
    try {const parsed = new URL(url, origin); return parsed.origin === origin && !parsed.username && !parsed.password;}
    catch {return false;}
  };
  const synopsis = value => readerSynopsis(value
    .replace(/<a\b[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (link, url, label) => firstParty(url) ? link : label)
    .replace(/\[([^\]]*)\]\((https?:\/\/[^)]+)\)/gi, (link, label, url) => firstParty(url) ? link : label)
    .replace(/https?:\/\/[^\s<>"')]+/gi, url => firstParty(url) ? url : ""));
  const project = entry => {
    if (Array.isArray(entry)) return entry.map(project);
    if (!entry || typeof entry !== "object") return entry;
    const result = {};
    if (entry.details?.selectedDownload && Object.hasOwn(entry, "status")) {
      result.hasDownloadSelection = Boolean(entry.details.selectedDownload.titleUrl);
    }
    for (const [key, child] of Object.entries(entry)) {
      const normalized = key.replace(/[_-]/g, "").toLowerCase();
      if (sourceKeys.has(normalized)) continue;
      if (/(?:url|uri|href)$/i.test(key) && !artworkKeys.has(normalized) && !firstParty(child)) continue;
      result[key] = typeof child === "string" && /^(?:summary|synopsis|description)$/i.test(key) ? synopsis(child)
        : key === "chapterLabel" && typeof child === "string" ? readerChapterLabel({label: child}) : project(child);
    }
    if (Object.hasOwn(entry, "label") && Object.hasOwn(entry, "chapterNumber")) result.label = readerChapterLabel(entry);
    return result;
  };
  return project(value);
};

/** Install source filtering only on reader JSON; admin and internal brokers retain evidence.
 * @param {string} publicBaseUrl Configured website URL.
 * @returns {import("express").RequestHandler} Outbound JSON middleware.
 */
export const readerSourcePrivacy = publicBaseUrl => (req, res, next) => {
  if (/^\/api\/(?:moon-v3\/user(?:\/|$)|public\/v1(?:\/|$)|library(?:\/|$)|requests(?:\/|$)|reader(?:\/|$))/i.test(req.path)) {
    const json = res.json;
    res.json = function (body) {return json.call(this, withoutReaderSources(body, publicBaseUrl));};
  }
  next();
};

/**
 * @file Short-lived previews for editions that have no catalogue title ID yet.
 * @typedef {import("express").Request} BrowserRequest
 * @typedef {{results?: Array<{coverUrl?:string,coverThumbUrl?:string}>}} SearchPayload
 */
import {createHash, randomUUID} from "node:crypto";

const hosts = new Set(["uploads.mangadex.org", "s4.anilist.co", "cdn.mangaupdates.com", "cdn.anime-planet.com"]);
/** @param {string} token Session cookie. @returns {string} In-memory session binding without the raw cookie. */
const fingerprint = token => createHash("sha256").update(token).digest("hex");

/**
 * Issue previews only from authenticated search results. Never take an upstream URL from a browser.
 * @param {object} options Request proxy dependencies.
 * @param {(req:BrowserRequest)=>string} options.getSessionToken Read the current session cookie.
 * @param {(req:BrowserRequest,path:string)=>Promise<{status:number,ok:boolean,payload:object|null}>} options.fetchSageJson Check access with the current session.
 * @param {ReturnType<typeof import("./coverCache.mjs").createCoverCache>} options.ensureCoverCached Bounded WebP cache.
 * @returns {{decorate:(req:BrowserRequest,payload:SearchPayload)=>SearchPayload,serve:import("express").RequestHandler}} Paired search and image handlers.
 */
export function createRequestArtwork({getSessionToken, fetchSageJson, ensureCoverCached}) {
  const previews = new Map();
  const checks = new Map();

  /**
   * @param {BrowserRequest} req Authenticated reader search.
   * @param {SearchPayload} payload Successful broker search response.
   * @returns {SearchPayload} Same response with session-bound thumbnail paths for eligible covers.
   */
  function decorate(req, payload) {
    const token = getSessionToken(req);
    if (!token || !Array.isArray(payload?.results)) return payload;
    const session = fingerprint(token);
    for (const entry of payload.results) {
      if (!entry?.coverUrl || !URL.canParse(entry.coverUrl)) continue;
      const url = new URL(entry.coverUrl);
      if (url.protocol !== "https:" || url.username || url.password || url.port || !hosts.has(url.hostname)) continue;
      const key = randomUUID();
      if (previews.size >= 4096) previews.delete(previews.keys().next().value);
      previews.set(key, {session, coverUrl:url.href, expires:Date.now()+30*60_000});
      entry.coverThumbUrl = "/api/moon-v3/user/requests/artwork/"+key+".webp";
    }
    return payload;
  }

  /**
   * Reauthorize even cached previews. Missing, expired or foreign handles never contact the image host.
   * @param {BrowserRequest} req Image GET or HEAD with an opaque key in the route.
   * @param {import("express").Response} res Private WebP response or an HTTP error without upstream details.
   * @returns {Promise<import("express").Response>} Completed image or error response.
   */
  async function serve(req,res) {
    res.set("Cache-Control","private, no-store");
    const token = getSessionToken(req);
    if (!token) return res.sendStatus(401);
    const preview = previews.get(req.params.key);
    if (!preview || preview.expires <= Date.now() || preview.session !== fingerprint(token)) return res.sendStatus(404);
    try {
      // Coalesce concurrent checks from one results grid, never reuse a previous authorization.
      if (!checks.has(preview.session)) {
        checks.set(preview.session, fetchSageJson(req,"/api/auth/status").finally(()=>checks.delete(preview.session)));
      }
      const auth = await checks.get(preview.session);
      if (!auth.ok || auth.payload?.authenticated !== true) {
        return res.sendStatus([401,403].includes(auth.status) ? auth.status : 503);
      }
      const cached = await ensureCoverCached({titleId:"request-preview",coverUrl:preview.coverUrl,redirect:"error"});
      return res.type("image/webp").send(cached.buffer);
    } catch {
      return res.sendStatus(502);
    }
  }
  return {decorate,serve};
}

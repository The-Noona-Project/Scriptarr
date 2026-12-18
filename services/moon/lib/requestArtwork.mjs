/** Short-lived previews for editions that have no catalogue title ID yet. */
import {createHash, randomUUID} from "node:crypto";

const hosts = new Set(["uploads.mangadex.org", "s4.anilist.co", "cdn.mangaupdates.com", "cdn.anime-planet.com"]);
const fingerprint = token => createHash("sha256").update(token).digest("hex");

/** Only issue previews from authenticated search results. Never take an upstream URL from a browser. */
export function createRequestArtwork({getSessionToken, fetchSageJson, ensureCoverCached}) {
  const previews = new Map();
  const checks = new Map();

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

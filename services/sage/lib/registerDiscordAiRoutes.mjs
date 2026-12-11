/** @file Portal-authenticated AI moderation and staff case routes. */
import {isNoonaChatAllowed} from "./noonaChatAccess.mjs";
import {readPortalDiscordSettings} from "./portalDiscordSettings.mjs";
/** Register scoped AI routes without browser access to internal services.
 * @param {object} app Express application.
 * @param {{moderation: object, requireService: Function, config: object, vaultClient: object}} options Broker, authentication and moderation owner.
 * @returns {void} Routes are registered in place.
 */
export const registerDiscordAiRoutes = (app, {moderation, requireService, config, vaultClient}) => {
  const auth = requireService(["scriptarr-portal"]), root = "/api/internal/portal/ai";
  const route = (path, work) => app.post(root + path, auth, async (req, res) => {
    try {res.json(await work(req.body || {}));}
    catch (e) {res.status(e.status || 503).json({error: e.status < 500 ? e.message : "AI operation temporarily unavailable."});}
  });
  route("/access", async p => {
    const account = await vaultClient.getUserByDiscordId(p.user?.discordUserId || "");
    return {allowed: isNoonaChatAllowed(account, await readPortalDiscordSettings(vaultClient), p)};
  });
  route("/assess", p => moderation.assess(p));
  route("/pending", () => moderation.pending());
  route("/cases", async p => ({cases: await moderation.cases(p.actor)}));
  route("/preview", p => moderation.preview(p.caseId, p.actor, p.action, p));
  route("/decide", p => moderation.confirm(p.caseId, p.actor, p.action, {...p, requireRequest: true}));
  route("/snapshot", p => moderation.snapshot(p.caseId));
  route("/changed", p => moderation.sourceChanged(p.caseId));
  route("/rendered", p => moderation.rendered(p.caseId, p.revision));
  route("/healthcheck", p => moderation.checkHealth(p.actor));
  route("/plan", p => moderation.plan(p.caseId, p.target));
  route("/claim", p => moderation.claim(p.caseId, p.action, p.target));
  route("/receipt", p => moderation.receipt(p.caseId, p.action, p));
  app.get(root + "/art/:id", auth, async (req, res) => {
    try {
      const row = await vaultClient.getRavenTitleSummary(req.params.id);
      if (!row || row.nsfw === true || row.isAdult === true) {res.sendStatus(404); return;}
      const token = config.serviceTokens?.["scriptarr-raven"] || config.serviceToken;
      const response = await fetch(`${config.ravenBaseUrl}/v1/library/${encodeURIComponent(req.params.id)}/notification-art`,
        {headers: {Authorization: `Bearer ${token}`}, redirect: "error", signal: AbortSignal.timeout(15000)});
      const mime = response.headers.get("content-type")?.split(";")[0];
      if (!response.ok || !["image/jpeg", "image/png", "image/webp"].includes(mime)) {await response.body?.cancel(); res.sendStatus(503); return;}
      const chunks = []; let bytes = 0;
      for await (const chunk of response.body) {bytes += chunk.length; if (bytes > 2 * 1024 * 1024) throw new Error("Artwork too large."); chunks.push(chunk);}
      res.set({"Content-Type": mime, "Cache-Control": "no-store"}).end(Buffer.concat(chunks));
    } catch {res.status(503).json({error: "Artwork unavailable."});}
  });
};

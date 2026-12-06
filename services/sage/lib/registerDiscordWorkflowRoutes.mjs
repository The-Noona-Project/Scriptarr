/** @file Portal-only onboarding receipts and trivia artwork/delivery brokerage. */
import {sageFetch} from "./httpTransport.mjs";

/** Register durable Discord workflow endpoints without expanding broker assembly.
 * @param {object} app Express app.
 * @param {{config: object, vaultClient: object, requireService: Function, triviaService: object, readPortalDiscordSettings: Function}} options Trusted service dependencies.
 * @returns {void}
 */
export const registerDiscordWorkflowRoutes = (app, {config, vaultClient, requireService, triviaService, readPortalDiscordSettings}) => {
  const route = (method, path, action) => app[method](`/api/internal/portal/${path}`, requireService(["scriptarr-portal"]), async (req, res) => {
    try { await action(req, res); }
    catch (error) { if (res.headersSent) res.destroy(); else res.status(error.status || 503).json({error: error.status < 500 ? error.message : "Discord workflow temporarily unavailable."}); }
  });
  route("post", "onboarding", async (req, res) => {
    const settings = await readPortalDiscordSettings(), input = req.body || {}, onboarding = settings.onboarding;
    const joinedAt = Date.parse(input.joinedAt), activated = Date.parse(onboarding.readerRoleEnabledAt);
    if (input.guildId !== settings.guildId || input.bot || (!onboarding.autoReaderRoleEnabled && !onboarding.channelId) || (onboarding.autoReaderRoleEnabled && !onboarding.readerRoleId)
      || !Number.isFinite(joinedAt) || (onboarding.autoReaderRoleEnabled && (!Number.isFinite(activated) || joinedAt < activated)) || joinedAt > Date.now() + 60000 || !/^\d{5,25}$/.test(input.discordUserId || "")) {
      res.json({ignored: true}); return;
    }
    const key = `${input.guildId}:${input.discordUserId}:${new Date(joinedAt).toISOString()}`;
    for (let attempt = 0; attempt < 8; attempt++) {
      const state = (await vaultClient.getSetting("portal.onboarding.state"))?.value || {revision: 0, joins: {}};
      const current = state.joins?.[key] || {key, discordUserId: input.discordUserId, joinedAt: new Date(joinedAt).toISOString(), roleId: onboarding.autoReaderRoleEnabled ? onboarding.readerRoleId : "", roleRequired: onboarding.autoReaderRoleEnabled, ...(!onboarding.autoReaderRoleEnabled ? {roleHandled: true} : {})};
      const patch = input.patch || {};
      if (patch.roleAttemptId && current.roleAttemptId && !current.roleRetryable && patch.roleAttemptId !== current.roleAttemptId) {res.json(current); return;}
      // A handled role is terminal: retries never override a subsequent moderation decision.
      const next = {...current, ...(current.roleHandled ? {} : {roleAttemptedAt: patch.roleAttemptedAt || current.roleAttemptedAt, roleAttemptId: patch.roleAttemptId || current.roleAttemptId, roleHandled: patch.roleHandled === true, roleRetryable: patch.roleRetryable ?? (patch.roleAttemptedAt ? false : current.roleRetryable) ?? false}),
        welcomeAttemptedAt: current.welcomeAttemptedAt || patch.welcomeAttemptedAt || "",
        messageId: current.messageId || patch.messageId || "", channelId: current.channelId || patch.channelId || ""};
      try {
        if (JSON.stringify(current) === JSON.stringify(next) && state.joins?.[key]) {res.json(next); return;}
        const committed = await vaultClient.commitPortalState("portal.onboarding.state", state.revision || 0, {...state, joins: {...state.joins, [key]: next}});
        if (!committed.committed) throw Object.assign(new Error("Onboarding state changed."), {status: 409});
        res.json(next); return;
      } catch (error) { if (error.status !== 409 || attempt === 7) throw error; }
    }
  });
  route("post", "trivia/rounds/:roundId/update", async (req, res) => res.json(await triviaService.updateRound(req.params.roundId, req.body)));
  route("post", "trivia/delivery/:key", async (req, res) => res.json(await triviaService.delivery(req.params.key, req.body)));
  route("get", "trivia/rounds/:roundId/art", async (req, res) => {
    const titleId = await triviaService.artworkTitle(req.params.roundId);
    if (!titleId) {res.status(404).end(); return;}
    const token = config.serviceTokens?.["scriptarr-raven"] || config.serviceToken;
    const response = await sageFetch(`${config.ravenBaseUrl}/v1/library/${encodeURIComponent(titleId)}/notification-art`, {headers: {Authorization: `Bearer ${token}`}, redirect: "error", signal: AbortSignal.timeout(25000)});
    const mime = response.headers.get("content-type")?.split(";")[0];
    if (!response.ok || !["image/jpeg", "image/png", "image/webp"].includes(mime)) {await response.body?.cancel(); res.status(503).end(); return;}
    const chunks = []; let size = 0;
    for await (const chunk of response.body) {size += chunk.length; if (size > 2 * 1024 * 1024) throw new Error("Artwork exceeds its bound."); chunks.push(Buffer.from(chunk));}
    res.setHeader("Cache-Control", "no-store"); res.type(mime).end(Buffer.concat(chunks));
  });
};

/** @file Authenticated reader actions shared by Moon and Portal. */
import {getReaderEngagement} from "./readerEngagement.mjs";
import {readPortalDiscordSettings} from "./portalDiscordSettings.mjs";

/** Mount scoped reader actions and durable DM phases without exposing storage clients.
 * @param {object} app Express application.
 * @param {{vaultClient: object, config: object, requireService?: Function, requireUser?: Function}} options Authentication, broker and site dependencies.
 * @returns {object} Shared engagement service.
 */
export const registerReaderEngagementRoutes = (app, {vaultClient, config, requireService, requireUser}) => {
  const reader = getReaderEngagement(vaultClient, config);
  const route = (method, path, auth, action) => app[method](path, auth, async (req, res) => {
    try {res.json(await action(req));}
    catch (error) {res.status(error.status || 503).json({error: error.status < 500 ? error.message : "Reader action temporarily unavailable."});}
  });
  if (requireService) {
    const auth = requireService(["scriptarr-portal"]), prefix = "/api/internal/portal";
    const user = async req => {
      const id = req.body?.discordUserId || req.query.discordUserId;
      if (typeof id !== "string" || !/^\d{1,25}$/.test(id) || !await vaultClient.getUserByDiscordId(id)) throw Object.assign(new Error("A registered reader is required."), {status: 403});
      return id;
    };
    route("post", `${prefix}/engagement/retry-dms`, auth, async req => reader.retryDms(await user(req)));
    route("post", `${prefix}/engagement/action`, auth, async req => reader.action(await user(req), req.body.titleId, req.body.action, req.body.requestId));
    route("post", `${prefix}/engagement/notification-action`, auth, async req => reader.notificationAction(await user(req), req.body.notificationId, req.body.requestId));
    route("post", `${prefix}/engagement/reaction`, auth, async req => reader.reaction(await user(req), req.body));
    route("get", `${prefix}/engagement/state/:titleId`, auth, async req => reader.state(await user(req), req.params.titleId));
    route("get", `${prefix}/saved-titles`, auth, async req => reader.saved(await user(req), req.query));
    route("post", `${prefix}/notifications/follows/prepare`, auth, async () => {
      const settings = await readPortalDiscordSettings(vaultClient);
      return settings.notifications.readerActionsEnabled ? reader.prepare() : await reader.hasStarted() ? {ok: true, disabled: true} : {ok: true, legacy: true};
    });
    for (const action of ["begin", "delivery", "blocked"]) route("post", `${prefix}/notifications/follows/:id/${action}`, auth,
      req => action === "begin" ? reader.begin(req.params.id) : action === "delivery" ? reader.record(req.params.id, req.body || {}) : reader.block(req.params.id));
    route("get", `${prefix}/engagement/message`, auth, async req => {
      if (!/^\d{1,25}$/.test(req.query.messageId || "")) throw Object.assign(new Error("A message is required."), {status: 400});
      const message = await vaultClient.getJob(`portal_release_message_${req.query.messageId}`);
      if (!message || message.payload.channelId !== req.query.channelId) throw Object.assign(new Error("Release message not found."), {status: 404});
      return message.payload;
    });
  }
  if (requireUser) {
    const auth = (req, res, next) => requireUser(req, res, next);
    const prefix = "/api/moon-v3/user";
    route("get", `${prefix}/saved-titles`, auth, req => reader.saved(req.user.discordUserId, req.query));
    route("post", `${prefix}/saved-titles`, auth, req => reader.action(req.user.discordUserId, req.body.titleId, "save"));
    route("delete", `${prefix}/saved-titles/:id`, auth, req => reader.action(req.user.discordUserId, req.params.id, "unsave"));
    route("get", `${prefix}/engagement/:id`, auth, req => reader.state(req.user.discordUserId, req.params.id));
  }
  return reader;
};

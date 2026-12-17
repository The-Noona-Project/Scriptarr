/** @file Persist managed notification-role setup and idempotent self-role decisions. */
import {createHash} from "node:crypto";
import {readPortalDiscordSettings, normalizePortalDiscordSettings, PORTAL_DISCORD_KEY} from "./portalDiscordSettings.mjs";

const instances = new WeakMap();
const types = ["manga", "manhwa", "manhua", "oel", "trivia"];
const setupKeys = ["notificationRoleChannelId", "notificationRoleMessageId", "notificationRoleIdsByLibraryType", "notificationRolesEnabledAt"];

/** Mount the Portal-only setup journal or the authenticated admin reconcile action.
 * @param {object} app Express application.
 * @param {{vaultClient: object, config: object, requireService?: Function, requireUser?: Function, requireAdminGrant?: Function, serviceJson?: Function}} options Configuration, authentication, transport and storage.
 * @returns {void} No return value.
 */
export const registerNotificationRoleRoutes = (app, {vaultClient: vault, config, requireService, requireUser, requireAdminGrant, serviceJson}) => {
  if (!instances.has(vault)) instances.set(vault, {tail: Promise.resolve()});
  const gate = instances.get(vault);
  const serial = work => {const next = gate.tail.catch(() => {}).then(work); gate.tail = next; return next;};
  const wrap = work => async (req, res) => {
    try {res.json(await work(req));} catch (error) {res.status(error.status || 503).json({error: error.status < 500 ? error.message : "Notification roles temporarily unavailable."});}
  };
  const fail = message => {throw Object.assign(new Error(message), {status: 409});};
  if (requireService) {
    const prefix = "/api/internal/portal/notification-roles", auth = requireService(["scriptarr-portal"]);
    app.get(prefix + "/setup", auth, wrap(async () => ({settings: await (async () => {const s = await readPortalDiscordSettings(vault); return {...s.notifications, triviaRoleId: s.trivia.alertRoleId};})(),
      setup: (await vault.getJob("portal_notification_roles"))?.result || {}})));
    app.post(prefix + "/setup", auth, wrap(req => serial(async () => {
      const settings = await readPortalDiscordSettings(vault), old = await vault.getJob("portal_notification_roles");
      const patch = req.body || {}, notifications = {...settings.notifications};
      for (const key of setupKeys) {
        if (Object.hasOwn(old?.result.notifications || {}, key)) notifications[key] = old.result.notifications[key];
        if (Object.hasOwn(patch, key)) notifications[key] = patch[key];
      }
      const trivia = {...settings.trivia, alertRoleId: patch.triviaRoleId ?? old?.result.triviaRoleId ?? settings.trivia.alertRoleId};
      const normalized = normalizePortalDiscordSettings({...settings, notifications, trivia});
      // Journal the full intent before updating its settings projection.
      const result = {...old?.result, notifications: normalized.notifications, triviaRoleId: normalized.trivia.alertRoleId,
        ...(Object.hasOwn(patch, "panelAttemptedAt") ? {panelAttemptedAt: String(patch.panelAttemptedAt || "")} : {})};
      await vault.upsertJob("portal_notification_roles", {jobId: "portal_notification_roles", ownerService: "scriptarr-sage",
        kind: "portal-role-setup", requestedBy: "scriptarr-portal", status: "running", payload: {guildId: settings.guildId}, result});
      await vault.setSetting(PORTAL_DISCORD_KEY, normalized);
      return {settings: {...normalized.notifications, triviaRoleId: normalized.trivia.alertRoleId}, setup: result};
    })));
    app.post(prefix + "/intent", auth, wrap(req => serial(async () => {
      const {discordUserId: user, type, requestId, desired, applied} = req.body || {};
      const settings = await readPortalDiscordSettings(vault);
      const interaction = /^(\d{1,25}):(manga|manhwa|manhua|oel|trivia)$/.exec(requestId || "");
      if (!/^\d{1,25}$/.test(user || "") || !types.includes(type) || !interaction || interaction[2] !== type) fail("Invalid notification-role action.");
      const roleId = type === "trivia" ? settings.trivia.alertRoleId : settings.notifications.notificationRoleIdsByLibraryType[type];
      if (!roleId) fail("This notification role is not configured.");
      const id = "notification_role_action_" + createHash("sha256").update(requestId).digest("hex"), old = await vault.getJob(id);
      if (old && (old.payload.discordUserId !== user || old.payload.type !== type || old.payload.roleId !== roleId)) fail("This role action has different ownership or settings.");
      const key = `portal.roleIntent.${user}.${type}`, intent = old?.payload || {discordUserId: user, type, roleId, desired: desired === true};
      if (!old) {
        if (typeof desired !== "boolean") fail("A desired membership is required.");
        await vault.upsertJob(id, {jobId: id, ownerService: "scriptarr-sage", kind: "portal-role-action", requestedBy: user,
          status: "running", payload: intent, result: {phase: "claimed"}});
      }
      const current = (await vault.getSetting(key))?.value;
      // Discord snowflakes order explicit clicks, allowing interrupted marker writes to heal without replaying older intent.
      if (!current || /^\d{1,25}:/.test(current) && BigInt(current.split(":")[0]) < BigInt(interaction[1])) await vault.setSetting(key, requestId);
      const superseded = (await vault.getSetting(key))?.value !== requestId;
      if (applied && !superseded) await vault.upsertJob(id, {...old, jobId: id, ownerService: "scriptarr-sage", kind: "portal-role-action",
        requestedBy: user, payload: intent, status: "completed", result: {phase: "applied"}});
      return {...intent, superseded};
    })));
  }
  if (requireUser) app.post("/api/moon-v3/admin/discord/notification-roles/reconcile", (req, res, next) => requireUser(req, res, next),
    requireAdminGrant("discord", "write"), wrap(async req => {
      if(req.authMethod==="api-key"||!(req.user?.isOwner||req.user?.role==="owner")) throw Object.assign(new Error("Owner session required."),{status:403});
      const result = await serviceJson(config.portalBaseUrl, "/api/runtime/discord/notification-roles/reconcile", {method: "POST", body: {}, timeoutMs: 60000});
      if (!result.ok) throw Object.assign(new Error(result.payload?.error || "Notification-role setup failed."), {status: result.status || 503});
      return result.payload;
    }));
};

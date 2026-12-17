import express from "express";
import {createLogger, requestDiagnostics} from "@scriptarr/logging";
import {resolveVaultConfig} from "./config.mjs";
import {serviceAuth} from "./serviceAuth.mjs";
import {createStore} from "./createStore.mjs";
import {DEFAULT_EVENT_RETENTION_DAYS} from "./vaultEvents.mjs";
import {registerConversionRoutes} from "./registerConversionRoutes.mjs";
import {registerReaderTrackingRoutes} from "./registerReaderTrackingRoutes.mjs";

const JSON_BODY_LIMIT = "10mb";
const EVENT_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SESSION_PRUNE_INTERVAL_MS = Math.max(
  60 * 1000,
  Number.parseInt(String(process.env.SCRIPTARR_SESSION_PRUNE_INTERVAL_MS || 15 * 60 * 1000), 10) || 15 * 60 * 1000
);
const requireJson = express.json({limit: JSON_BODY_LIMIT});
const readQueryList = (query, key) => {
  const value = query[key];
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry)).filter(Boolean);
  }
  return value ? [String(value)] : [];
};
const sendStoreError = (logger, res, error, context = {}) => {
  if (error?.code === "OWNER_ALREADY_CLAIMED") {
    logger.warn("Owner claim was rejected because an owner already exists.", context);
    res.status(409).json({error: "Owner already claimed.", code: error.code});
    return true;
  }
  if (error?.code === "REQUEST_REVISION_CONFLICT") {
    logger.warn("Request review revision conflict.", context);
    res.status(409).json({error: "Request revision conflict.", code: error.code});
    return true;
  }
  if (error?.code === "REQUEST_WORK_KEY_CONFLICT") {
    logger.warn("Request create or update hit an active work-key conflict.", {
      ...context,
      requestId: error?.requestId,
      workKeyKind: error?.workKeyKind
    });
    res.status(409).json({
      error: "That title is already queued or has an active request.",
      code: error.code,
      ...(error?.requestId ? {requestId: error.requestId} : {}),
      ...(error?.workKey ? {workKey: error.workKey} : {}),
      ...(error?.workKeyKind ? {workKeyKind: error.workKeyKind} : {})
    });
    return true;
  }
  if (["PROTECTED_OWNER", "DEFAULT_GROUP_REQUIRED", "PERMISSION_GROUP_CONFLICT", "UNKNOWN_PERMISSION_GROUP", "API_KEY_CONFLICT", "API_KEY_REQUIRED", "DATABASE_SETTING_INVALID"].includes(error?.code)) {
    logger.warn("Vault rejected an access-control mutation.", {
      ...context,
      code: error.code
    });
    res.status(409).json({error: error.message, code: error.code});
    return true;
  }
  return false;
};

const runTimedStoreOperation = async (logger, config, operation, action) => {
  const startedAt = Date.now();
  try {
    const result = await action();
    const durationMs = Date.now() - startedAt;
    if (durationMs >= config.slowStoreOperationMs) {
      logger.warn("Vault store operation was slow.", {
        operation,
        durationMs,
        thresholdMs: config.slowStoreOperationMs
      });
    }
    return result;
  } catch (error) {
    logger.warn("Vault store operation failed.", {
      operation,
      durationMs: Date.now() - startedAt,
      error
    });
    throw error;
  }
};

export const createVaultApp = async ({
  logger = createLogger("VAULT"),
  config: configOverride = null,
  storeFactory = createStore
} = {}) => {
  const config = configOverride || resolveVaultConfig();
  const store = storeFactory({...config, logger});
  await store.init();
  const pruneExpiredSessions = async (reason) => {
    if (typeof store.pruneExpiredSessions !== "function") {
      return;
    }
    try {
      const result = await store.pruneExpiredSessions();
      if (result?.removed) {
        logger.info("Vault pruned expired sessions.", {
          reason,
          removed: result.removed
        });
      }
    } catch (error) {
      logger.warn("Vault failed to prune expired sessions.", {
        reason,
        error
      });
    }
  };
  await pruneExpiredSessions("startup");
  const eventPruneTimer = setInterval(() => {
    void store.pruneEvents(DEFAULT_EVENT_RETENTION_DAYS).catch((error) => {
      logger.warn("Vault failed to prune expired durable events.", {
        retentionDays: DEFAULT_EVENT_RETENTION_DAYS,
        error
      });
    });
  }, EVENT_PRUNE_INTERVAL_MS);
  eventPruneTimer.unref?.();
  const sessionPruneTimer = setInterval(() => {
    void pruneExpiredSessions("interval");
  }, SESSION_PRUNE_INTERVAL_MS);
  sessionPruneTimer.unref?.();
  let mysqlKeepAliveRunning = false;
  const mysqlKeepAliveTimer = config.driver === "mysql" && config.mysqlKeepAliveIntervalMs > 0
    ? setInterval(() => {
      if (mysqlKeepAliveRunning) {
        logger.warn("Vault MySQL keepalive skipped because the previous probe is still running.");
        return;
      }
      mysqlKeepAliveRunning = true;
      void runTimedStoreOperation(logger, config, "mysql-keepalive", () => store.health())
        .catch((error) => {
          logger.warn("Vault MySQL keepalive failed.", {error});
        })
        .finally(() => {
          mysqlKeepAliveRunning = false;
        });
    }, config.mysqlKeepAliveIntervalMs)
    : null;
  mysqlKeepAliveTimer?.unref?.();

  const app = express();
  app.use(requestDiagnostics(logger));
  const auth = serviceAuth(config);

  app.get("/health", async (_req, res) => {
    try {
      const health = await runTimedStoreOperation(logger, config, "health", () => store.health());
      res.status(health.ready === false ? 503 : 200).json({ok: health.ready !== false, service: "scriptarr-vault", driver: store.driver, ...health});
    } catch {
      res.status(503).json({ok: false, service: "scriptarr-vault", driver: store.driver, ready: false, degraded: true, reason: "database_unavailable"});
    }
  });

  app.get("/api/public/bootstrap-status", async (_req, res) => {
    res.json(await store.getBootstrapStatus(process.env.SUPERUSER_ID || ""));
  });

  app.use("/api/service", auth);

  app.post("/api/service/users/upsert-discord", requireJson, async (req, res) => {
    try {
      const user = await store.upsertDiscordUser(req.body);
      res.json(user);
    } catch (error) {
      if (sendStoreError(logger, res, error, {discordUserId: req.body?.discordUserId})) {
        return;
      }
      throw error;
    }
  });

  app.patch("/api/service/users/:discordUserId/profile", requireJson, async (req, res) => {
    try {
      const user = await store.updateDiscordUserProfile(req.params.discordUserId, {
        username: req.body?.username,
        avatarUrl: req.body?.avatarUrl
      });
      if (!user) {
        res.status(404).json({error: "User not found."});
        return;
      }
      res.json(user);
    } catch (error) {
      if (sendStoreError(logger, res, error, {discordUserId: req.params.discordUserId})) {
        return;
      }
      throw error;
    }
  });

  app.get("/api/service/users", async (_req, res) => {
    res.json(await store.listUsers());
  });

  app.get("/api/service/access", async (_req, res) => {
    res.json(await store.getAccessOverview());
  });

  app.get("/api/service/permission-groups", async (_req, res) => {
    res.json(await store.listPermissionGroups());
  });

  app.post("/api/service/permission-groups", requireJson, async (req, res) => {
    try {
      res.status(201).json(await store.createPermissionGroup(req.body || {}));
    } catch (error) {
      if (sendStoreError(logger, res, error, {groupId: req.body?.id || req.body?.name})) {
        return;
      }
      throw error;
    }
  });

  app.patch("/api/service/permission-groups/:groupId", requireJson, async (req, res) => {
    try {
      const group = await store.updatePermissionGroup(req.params.groupId, req.body || {});
      if (!group) {
        res.status(404).json({error: "Permission group not found."});
        return;
      }
      res.json(group);
    } catch (error) {
      if (sendStoreError(logger, res, error, {groupId: req.params.groupId})) {
        return;
      }
      throw error;
    }
  });

  app.delete("/api/service/permission-groups/:groupId", async (req, res) => {
    try {
      const group = await store.deletePermissionGroup(req.params.groupId);
      if (!group) {
        res.status(404).json({error: "Permission group not found."});
        return;
      }
      res.json(group);
    } catch (error) {
      if (sendStoreError(logger, res, error, {groupId: req.params.groupId})) {
        return;
      }
      throw error;
    }
  });

  app.put("/api/service/users/:discordUserId/groups", requireJson, async (req, res) => {
    try {
      const user = await store.assignUserGroups(
        req.params.discordUserId,
        Array.isArray(req.body?.groupIds) ? req.body.groupIds : []
      );
      if (!user) {
        res.status(404).json({error: "User not found."});
        return;
      }
      res.json(user);
    } catch (error) {
      if (sendStoreError(logger, res, error, {discordUserId: req.params.discordUserId})) {
        return;
      }
      throw error;
    }
  });

  app.get("/api/service/api-keys", async (req, res) => {
    res.json(await store.listApiKeys({
      kind: req.query.kind ? String(req.query.kind) : "",
      ownerDiscordUserId: req.query.ownerDiscordUserId ? String(req.query.ownerDiscordUserId) : "",
      includeRevoked: req.query.includeRevoked !== "false"
    }));
  });

  app.post("/api/service/api-keys", requireJson, async (req, res) => {
    try {
      res.status(201).json(await store.createApiKey(req.body || {}));
    } catch (error) {
      if (sendStoreError(logger, res, error, {apiKeyName: req.body?.name})) {
        return;
      }
      throw error;
    }
  });

  app.post("/api/service/api-keys/resolve", requireJson, async (req, res) => {
    const apiKey = await store.resolveApiKey(req.body?.keyHash);
    if (!apiKey) {
      res.status(404).json({error: "API key not found."});
      return;
    }
    res.json(apiKey);
  });

  app.get("/api/service/api-keys/:apiKeyId", async (req, res) => {
    const apiKey = await store.getApiKey(req.params.apiKeyId);
    if (!apiKey) {
      res.status(404).json({error: "API key not found."});
      return;
    }
    res.json(apiKey);
  });

  app.patch("/api/service/api-keys/:apiKeyId", requireJson, async (req, res) => {
    const apiKey = await store.updateApiKey(req.params.apiKeyId, req.body || {});
    if (!apiKey) {
      res.status(404).json({error: "API key not found."});
      return;
    }
    res.json(apiKey);
  });

  app.delete("/api/service/api-keys/:apiKeyId", async (req, res) => {
    const apiKey = await store.revokeApiKey(req.params.apiKeyId);
    if (!apiKey) {
      res.status(404).json({error: "API key not found."});
      return;
    }
    res.json(apiKey);
  });

  app.delete("/api/service/users/:discordUserId", async (req, res) => {
    try {
      const user = await store.deleteUser(req.params.discordUserId);
      if (!user) {
        res.status(404).json({error: "User not found."});
        return;
      }
      res.json(user);
    } catch (error) {
      if (sendStoreError(logger, res, error, {discordUserId: req.params.discordUserId})) {
        return;
      }
      throw error;
    }
  });

  app.get("/api/service/users/by-discord/:discordUserId", async (req, res) => {
    const user = await store.getUserByDiscordId(req.params.discordUserId);
    if (!user) {
      logger.warn("Discord user lookup missed.", {
        discordUserId: req.params.discordUserId
      });
      res.status(404).json({error: "User not found."});
      return;
    }
    res.json(user);
  });

  app.post("/api/service/sessions", requireJson, async (req, res) => {
    res.json(await store.createSession(req.body));
  });

  app.get("/api/service/sessions/:token", async (req, res) => {
    const user = await store.getUserForSession(req.params.token);
    if (!user) {
      logger.warn("Session lookup missed.", {
        token: req.params.token
      });
      res.status(404).json({error: "Session not found."});
      return;
    }
    res.json(user);
  });

  app.delete("/api/service/sessions/:token", async (req, res) => {
    const session = await store.clearSession(req.params.token);
    if (!session) {
      res.status(404).json({error: "Session not found."});
      return;
    }
    res.json(session);
  });

  app.delete("/api/service/sessions/user/:discordUserId", async (req, res) => {
    res.json(await store.clearSessionsForUser(req.params.discordUserId));
  });

  app.get("/api/service/settings/:key", async (req, res) => {
    const setting = await runTimedStoreOperation(
      logger,
      config,
      `settings.get:${req.params.key}`,
      () => store.getSetting(req.params.key)
    );
    res.json(setting || {key: req.params.key, value: null});
  });

  app.post("/api/service/portal-state/:key", requireJson, async (req, res) => {
    const result = await store.commitPortalState(req.params.key, req.body.expectedRevision, req.body.value);
    res.status(result.committed ? 200 : 409).json(result);
  });

  app.put("/api/service/settings/:key", requireJson, async (req, res) => {
    res.json(await store.setSetting(req.params.key, req.body.value, {readingGeneration:req.body.readingGeneration}));
  });

  app.get("/api/service/database/overview", async (_req, res) => {
    res.json(await store.getDatabaseOverview());
  });

  app.get("/api/service/database/tables/:tableName", async (req, res) => {
    const table = await store.getDatabaseTable(req.params.tableName, {
      limit: req.query.limit,
      offset: req.query.offset,
      query: req.query.q || req.query.query || ""
    });
    if (!table) {
      res.status(404).json({error: "Database table not found."});
      return;
    }
    res.json(table);
  });

  app.put("/api/service/database/tables/settings/rows/:settingKey", requireJson, async (req, res) => {
    try {
      res.json(await store.updateDatabaseSetting(req.params.settingKey, req.body?.value));
    } catch (error) {
      if (sendStoreError(logger, res, error, {settingKey: req.params.settingKey})) {
        return;
      }
      throw error;
    }
  });

  app.get("/api/service/secrets/:key", async (req, res) => {
    const secret = await store.getSecret(req.params.key);
    res.json(secret || {key: req.params.key, value: null});
  });

  app.put("/api/service/secrets/:key", requireJson, async (req, res) => {
    res.json(await store.setSecret(req.params.key, req.body.value));
  });

  app.get("/api/service/events", async (req, res) => {
    res.json(await store.listEvents({
      domains: readQueryList(req.query, "domain"),
      eventTypes: readQueryList(req.query, "eventType"),
      severities: readQueryList(req.query, "severity"),
      actorType: req.query.actorType ? String(req.query.actorType) : "",
      actorId: req.query.actorId ? String(req.query.actorId) : "",
      targetType: req.query.targetType ? String(req.query.targetType) : "",
      targetId: req.query.targetId ? String(req.query.targetId) : "",
      query: req.query.q || req.query.query || "",
      since: req.query.since || "",
      until: req.query.until || "",
      afterSequence: req.query.afterSequence || req.query.after || 0,
      limit: req.query.limit || 100,
      newestFirst: req.query.newestFirst !== "false"
    }));
  });

  app.post("/api/service/events", requireJson, async (req, res) => {
    res.status(201).json(await store.appendEvent(req.body || {}));
  });

  app.delete("/api/service/events/prune", async (req, res) => {
    res.json(await store.pruneEvents(req.query.retentionDays || DEFAULT_EVENT_RETENTION_DAYS));
  });

  app.get("/api/service/requests", async (_req, res) => {
    res.json(await store.listRequests());
  });

  app.get("/api/service/requests/:id", async (req, res) => {
    const request = await store.getRequest(req.params.id);
    if (!request) {
      logger.warn("Request lookup target was not found.", {
        requestId: req.params.id
      });
      res.status(404).json({error: "Request not found."});
      return;
    }
    res.json(request);
  });

  app.post("/api/service/requests", requireJson, async (req, res) => {
    try {
      res.status(201).json(await store.createRequest(req.body));
    } catch (error) {
      if (sendStoreError(logger, res, error, {
        requestedBy: req.body?.requestedBy,
        source: req.body?.source
      })) {
        return;
      }
      throw error;
    }
  });

  app.patch("/api/service/requests/:id", requireJson, async (req, res) => {
    try {
      const updated = await store.updateRequest(req.params.id, req.body || {});
      if (!updated) {
        logger.warn("Request update target was not found.", {
          requestId: req.params.id
        });
        res.status(404).json({error: "Request not found."});
        return;
      }
      res.json(updated);
    } catch (error) {
      if (sendStoreError(logger, res, error, {requestId: req.params.id})) {
        return;
      }
      throw error;
    }
  });

  app.post("/api/service/requests/:id/review", requireJson, async (req, res) => {
    try {
      const reviewed = await store.reviewRequest(req.params.id, req.body);
      if (!reviewed) {
        logger.warn("Request review target was not found.", {
          requestId: req.params.id
        });
        res.status(404).json({error: "Request not found."});
        return;
      }
      res.json(reviewed);
    } catch (error) {
      if (sendStoreError(logger, res, error, {requestId: req.params.id})) {
        return;
      }
      throw error;
    }
  });

  app.post("/api/service/progress", requireJson, async (req, res) => {
    res.json(await store.upsertProgress(req.body));
  });

  app.get("/api/service/reading-state/generation", async (_req,res) => res.json({generation:await store.getReadingGeneration()}));
  app.get("/api/service/reading-state/activity/:discordUserId",async(req,res)=>res.json(await store.profileActivity(req.params.discordUserId,req.query)));
  app.get("/api/service/reading-state/home/:discordUserId",async(req,res)=>res.json(await store.getHomeReadingState(req.params.discordUserId)));
  app.get("/api/service/reading-state/reset/preview", async (_req,res) => res.json(await store.previewReadingReset()));
  app.post("/api/service/reading-state/reset", requireJson, async (req,res) => res.json(await store.executeReadingReset(req.body)));

  app.post("/api/service/progress/delete", requireJson, async (req, res) => {
    res.json(await store.deleteProgress(req.body || {}));
  });

  app.get("/api/service/progress/:discordUserId", async (req, res) => {
    res.json(await store.getProgressByUser(req.params.discordUserId, String(req.query.mediaId || "")));
  });

  app.get("/api/service/read-state/:discordUserId", async (req, res) => {
    res.json(await store.getReadStateByUser(
      req.params.discordUserId,
      req.query.mediaId ? String(req.query.mediaId) : ""
    ));
  });

  app.post("/api/service/read-state/title/read", requireJson, async (req, res) => {
    res.json(await store.markTitleRead(req.body || {}));
  });

  app.post("/api/service/read-state/title/unread", requireJson, async (req, res) => {
    res.json(await store.markTitleUnread(req.body || {}));
  });

  app.post("/api/service/read-state/chapter/read", requireJson, async (req, res) => {
    res.json(await store.markChapterRead(req.body || {}));
  });

  app.post("/api/service/read-state/chapter/unread", requireJson, async (req, res) => {
    res.json(await store.markChapterUnread(req.body || {}));
  });

  app.get("/api/service/content-reset/preview", async (_req, res) => {
    res.json(await store.previewContentReset());
  });

  app.post("/api/service/content-reset/execute", requireJson, async (_req, res) => {
    res.json(await store.executeContentReset());
  });

  app.get("/api/service/raven/titles", async (_req, res) => {
    res.json(await store.listRavenTitles());
  });

  app.get("/api/service/raven/title-cards", async (req, res) => {
    res.json(await store.listRavenTitleCards(req.query || {}));
  });

  app.get("/api/service/raven/title-duplicates", async (req, res) => {
    res.json(await store.previewRavenTitleDuplicates(req.query || {}));
  });

  app.post("/api/service/raven/title-duplicates/merge", requireJson, async (req, res) => {
    res.json(await store.mergeRavenTitleDuplicates({
      ...(req.body || {}),
      apply: req.body?.apply === true,
      dryRun: req.body?.apply !== true
    }));
  });

  app.get("/api/service/reader-targets/:discordUserId", async (req, res) => {
    res.json(await store.listReaderTargets({
      discordUserId: req.params.discordUserId,
      titleIds: readQueryList(req.query, "titleId").flatMap((entry) => entry.split(","))
    }));
  });

  app.get("/api/service/raven/titles/:titleId/summary", async (req, res) => {
    const summary = await store.getRavenTitleSummary(req.params.titleId, req.query || {});
    if (!summary) {
      res.status(404).json({error: "Raven title not found."});
      return;
    }
    res.json(summary);
  });

  app.get("/api/service/raven/titles/:titleId/cover",async(req,res)=>{
    const source=await store.getRavenCover(req.params.titleId);
    if(!source){res.status(404).json({error:"Title cover not found."});return;}
    res.json(source);
  });

  app.get("/api/service/raven/titles/:titleId/chapters", async (req, res) => {
    const chapters = await store.listRavenTitleChapters(req.params.titleId, req.query || {});
    if (!chapters) {
      res.status(404).json({error: "Raven title not found."});
      return;
    }
    res.json(chapters);
  });

  app.get("/api/service/raven/titles/:titleId", async (req, res) => {
    const title = await store.getRavenTitle(req.params.titleId);
    if (!title) {
      res.status(404).json({error: "Raven title not found."});
      return;
    }
    res.json(title);
  });

  app.put("/api/service/raven/titles/:titleId", requireJson, async (req, res) => {
    const chapters = Array.isArray(req.body?.chapters) ? req.body.chapters : null;
    const title = await store.upsertRavenTitle({
      ...req.body,
      id: req.params.titleId
    });
    if (chapters) {
      await store.replaceRavenChapters(title.id || req.params.titleId, chapters);
    }
    res.json(await store.getRavenTitle(title.id || req.params.titleId) || title);
  });

  app.put("/api/service/raven/titles/:titleId/chapters", requireJson, async (req, res) => {
    res.json(await store.replaceRavenChapters(req.params.titleId, Array.isArray(req.body?.chapters) ? req.body.chapters : []));
  });

  app.put("/api/service/raven/titles/:titleId/chapters/:chapterId", requireJson, async (req, res) => {
    const chapter = req.body && typeof req.body.chapter === "object" && req.body.chapter
      ? req.body.chapter
      : req.body;
    res.json(await store.upsertRavenChapter(req.params.titleId, {
      ...chapter,
      id: req.params.chapterId
    }));
  });

  app.get("/api/service/raven/download-tasks", async (req, res) => {
    res.json(await store.listRavenDownloadTasks({taskId: typeof req.query.taskId === "string" ? req.query.taskId.trim() : ""}));
  });

  app.put("/api/service/raven/owned-checkpoints/:taskId",requireJson,async(req,res)=>{
    if(req.params.taskId!==req.body?.task?.taskId){res.status(409).json({error:"Checkpoint task identity differs.",code:"CHECKPOINT_CONFLICT"});return;}
    res.json(await store.checkpointOwnedDownload(req.body));
  });

  app.put("/api/service/raven/download-tasks/:taskId", requireJson, async (req, res) => {
    res.json(await store.upsertRavenDownloadTask({
      ...req.body,
      taskId: req.params.taskId
    }));
  });

  app.delete("/api/service/raven/download-tasks/:taskId", async (req, res) => {
    res.json(await store.deleteRavenDownloadTask(req.params.taskId));
  });

  app.get("/api/service/raven/metadata-matches/:titleId", async (req, res) => {
    const match = await store.getRavenMetadataMatch(req.params.titleId);
    res.json(match || {titleId: req.params.titleId, provider: null, providerSeriesId: null, details: {}});
  });

  app.put("/api/service/raven/metadata-matches/:titleId", requireJson, async (req, res) => {
    res.json(await store.setRavenMetadataMatch(req.params.titleId, req.body || {}));
  });

  registerConversionRoutes(app, {store, requireJson});
  registerReaderTrackingRoutes(app,store,requireJson);

  app.get("/api/service/jobs", async (req, res) => {
    res.json(await store.listJobs({
      ownerService: req.query.ownerService ? String(req.query.ownerService) : undefined,
      kind: req.query.kind ? String(req.query.kind) : undefined,
      status: req.query.status ? String(req.query.status) : undefined
    }));
  });

  app.get("/api/service/jobs/:jobId", async (req, res) => {
    const job = await store.getJob(req.params.jobId);
    if (!job) {
      res.status(404).json({error: "Job not found."});
      return;
    }
    res.json(job);
  });

  app.put("/api/service/jobs/:jobId", requireJson, async (req, res) => {
    res.json(await store.upsertJob({
      ...req.body,
      jobId: req.params.jobId
    }));
  });

  app.get("/api/service/jobs/:jobId/tasks", async (req, res) => {
    res.json(await store.listJobTasks({
      jobId: req.params.jobId,
      status: req.query.status ? String(req.query.status) : undefined,
      taskKey: req.query.taskKey ? String(req.query.taskKey) : undefined
    }));
  });

  app.get("/api/service/jobs/:jobId/tasks/:taskId", async (req, res) => {
    const task = await store.getJobTask(req.params.jobId, req.params.taskId);
    if (!task) {res.status(404).json({error: "Job task not found."}); return;}
    res.json(task);
  });

  app.put("/api/service/jobs/:jobId/tasks/:taskId", requireJson, async (req, res) => {
    res.json(await store.upsertJobTask(req.params.jobId, {
      ...req.body,
      taskId: req.params.taskId
    }));
  });

  app.use((error, _req, res, next) => {
    if (error?.code === "READING_STATE_RESET" || error?.code === "CHECKPOINT_BUSY" || error?.status === 400 || error?.status === 409) {
      res.status(error.status || 409).json({error:error.message,code:error.code});
    } else if (error?.code === "STORE_TIMEOUT") {
      res.status(503).json({error: "Database operation unavailable; reconcile uncertain writes before retrying.", code: "STORE_TIMEOUT", outcomeUnknown: error.outcomeUnknown === true});
    } else if (Number.isInteger(error?.errno)) {
      res.status(503).json({error:"Database operation unavailable; reconcile writes before retrying.",code:"STORE_UNAVAILABLE",outcomeUnknown:true});
    } else next(error);
  });

  logger.info("Vault app initialized.", {
    driver: config.driver
  });

  return {
    app,
    config,
    store,
    close() {
      clearInterval(eventPruneTimer);
      clearInterval(sessionPruneTimer);
      if (mysqlKeepAliveTimer) {
        clearInterval(mysqlKeepAliveTimer);
      }
    }
  };
};

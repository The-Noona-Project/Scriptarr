import express from "express";
import {createLogger} from "@scriptarr/logging";
import {resolvePortalConfig} from "./config.mjs";
import {createPortalRuntime} from "./portalRuntime.mjs";
import {createSageClient} from "./sageClient.mjs";

const normalizeString = (value, fallback = "") => {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || fallback;
};

const bearerToken = (value = "") => {
  const match = /^Bearer\s+(.+)$/i.exec(String(value || "").trim());
  return normalizeString(match?.[1]);
};

const isAuthorizedServiceRequest = (req, config) => {
  const token = bearerToken(req.headers.authorization);
  if (!token) {
    return false;
  }
  const allowed = new Set([
    normalizeString(config.serviceToken),
    ...Object.values(config.serviceTokens || {}).map((entry) => normalizeString(entry))
  ].filter(Boolean));
  return allowed.has(token);
};

const requireServiceToken = (config, handler) => async (req, res) => {
  if (!isAuthorizedServiceRequest(req, config)) {
    res.status(401).json({error: "Missing or invalid service token."});
    return;
  }
  await handler(req, res);
};

const smokeErrorResponse = (error) => {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/restricted|not connected|not available|required/i.test(message)) {
    return message;
  }
  return "Noona smoke check failed.";
};

export const createPortalApp = async ({
  logger = createLogger("PORTAL"),
  clientFactory
} = {}) => {
  const config = resolvePortalConfig();
  const sage = createSageClient(config);
  const runtime = createPortalRuntime({
    config,
    sage,
    logger,
    clientFactory
  });
  const app = express();
  app.use(express.json());
  app.use("/api", (req, res, next) => {
    if (config.requireServiceAuth && !isAuthorizedServiceRequest(req, config)) {
      res.status(401).json({error: "Missing or invalid service token."});
      return;
    }
    next();
  });

  const runtimeStatePayload = () => {
    const state = runtime.getState();
    return {
      ...state,
      connectionState: state.connectionState,
      registeredGuildId: state.registeredGuildId || state.guildId || ""
    };
  };

  app.get("/health", (_req, res) => {
    const state = runtimeStatePayload();
    res.json({
      ok: true,
      service: "scriptarr-portal",
      discord: state.mode,
      connected: state.connected,
      authConfigured: state.authConfigured,
      commands: state.commands,
      runtime: state
    });
  });

  app.get("/api/runtime/discord/actor/:id", requireServiceToken(config, async (req, res) => {
    try {res.json(await runtime.discordAiActor(req.params.id));} catch {res.status(403).json({error: "Discord membership unavailable."});}
  }));
  app.get("/api/runtime", (_req, res) => {
    res.json(runtimeStatePayload());
  });

  app.post("/api/runtime/refresh", async (_req, res) => {
    await runtime.refreshSettings();
    res.json(runtimeStatePayload());
  });

  app.post("/api/runtime/discord/reload", async (_req, res) => {
    await runtime.stop();
    await runtime.start();
    res.json(runtimeStatePayload());
  });
  let editing=false;
  app.post("/api/runtime/discord/editor",requireServiceToken(config,async(req,res)=>{
    if(editing)return res.status(409).json({error:"Another edit is being checked."});
    editing=true;
    try{res.json(await runtime.serverEditor(req.body||{}))}
    catch(error){res.status(409).json({error:error.name==="Error"?error.message:"Discord could not confirm this change. Refresh and reconcile."})}
    finally{editing=false}
  }));
  app.post("/api/runtime/discord/notification-roles/reconcile", requireServiceToken(config, async (_req, res) => {
    try {res.json(await runtime.reconcileNotificationRoles());}
    catch (error) {res.status(409).json({error: error.message || "Notification-role setup failed."});}
  }));

  app.post("/api/runtime/discord/smoke/noona", requireServiceToken(config, async (req, res) => {
    try {
      res.json(await runtime.sendNoonaSmokeMessage(req.body || {}));
    } catch (error) {
      logger.warn("Portal Noona smoke message failed.", {error});
      res.status(409).json({
        error: smokeErrorResponse(error)
      });
    }
  }));

  app.get("/api/commands", (_req, res) => {
    const state = runtimeStatePayload();
    res.json({
      discord: {
        mode: state.mode,
        connectionState: state.connectionState,
        connected: state.connected,
        guildId: state.guildId,
        settingsLoaded: state.settingsLoaded,
        settingsError: state.settingsError,
        settingsRecoveryAttempts: state.settingsRecoveryAttempts,
        settingsRecoveryMaxAttempts: state.settingsRecoveryMaxAttempts,
        settingsRecoveryNextAt: state.settingsRecoveryNextAt,
        settingsRecoveryExhausted: state.settingsRecoveryExhausted,
        registeredGuildId: state.registeredGuildId,
        lastSyncAt: state.lastSyncAt,
        registeredCount: state.registeredCount,
        registeredGlobalCount: state.registeredGlobalCount,
        registeredGuildCount: state.registeredGuildCount,
        error: state.error,
        syncError: state.syncError,
        warning: state.warning,
        requestedIntents: state.requestedIntents,
        requestedPartials: state.requestedPartials,
        splitEnabled: state.splitEnabled,
        appa: state.appa,
        lastDirectMessageReceivedAt: state.lastDirectMessageReceivedAt,
        operationalDelivery: state.operationalDelivery,
        lastDownloadAllHandledAt: state.lastDownloadAllHandledAt,
        lastDownloadAllError: state.lastDownloadAllError,
        lastDownloadAllSource: state.lastDownloadAllSource,
        lastNoonaMentionAt: state.lastNoonaMentionAt,
        lastNoonaMentionChannelId: state.lastNoonaMentionChannelId,
        lastNoonaMentionUserId: state.lastNoonaMentionUserId,
        lastNoonaMentionError: state.lastNoonaMentionError,
        capabilities: state.capabilities
      },
      commands: state.commands
    });
  });

  app.post("/api/onboarding/render", async (req, res) => {
    await runtime.refreshSettings().catch(() => {});
    res.json({
      rendered: runtime.renderOnboarding(req.body || {})
    });
  });

  app.post("/api/onboarding/test", async (req, res) => {
    try {
      await runtime.refreshSettings().catch(() => {});
      res.json(await runtime.sendOnboardingTest(req.body || {}));
    } catch (error) {
      logger.warn("Portal onboarding test failed.", {error});
      res.status(409).json({
        error: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post("/api/notifications/release/test", async (req, res) => {
    try {
      await runtime.refreshSettings().catch(() => {});
      res.json(await runtime.sendReleaseNotificationTest(req.body || {}));
    } catch (error) {
      logger.warn("Portal release notification test failed.", {error});
      res.status(409).json({
        error: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post("/api/notifications/update/test", async (req, res) => {
    try {
      await runtime.refreshSettings().catch(() => {});
      res.json(await runtime.sendUpdateNotificationTest(req.body || {}));
    } catch (error) {
      logger.warn("Portal update notification test failed.", {error});
      res.status(409).json({
        error: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post("/api/trivia/start", async (req, res) => {
    try {
      await runtime.refreshSettings().catch(() => {});
      res.json(await runtime.startTriviaRound(req.body || {}));
    } catch (error) {
      logger.warn("Portal trivia start failed.", {error});
      res.status(409).json({
        error: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post("/api/trivia/stop", async (req, res) => {
    try {
      await runtime.refreshSettings().catch(() => {});
      res.json(await runtime.stopTriviaRound(req.body || {}));
    } catch (error) {
      logger.warn("Portal trivia stop failed.", {error});
      res.status(409).json({
        error: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post("/api/trivia/leaderboard/test", async (req, res) => {
    try {
      await runtime.refreshSettings().catch(() => {});
      res.json(await runtime.postTriviaLeaderboard(req.body || {}));
    } catch (error) {
      logger.warn("Portal trivia leaderboard test failed.", {error});
      res.status(409).json({
        error: error instanceof Error ? error.message : String(error)
      });
    }
  });

  app.post("/api/requests/from-discord", async (req, res) => {
    const discordUserId = normalizeString(req.body?.discordUserId);
    const username = normalizeString(req.body?.username, "Discord Reader");
    const title = normalizeString(
      req.body?.title
      || req.body?.canonicalTitle
      || req.body?.selectedMetadata?.title
      || req.body?.selectedDownload?.titleName
    );
    const selectedMetadata = req.body?.selectedMetadata || null;
    const selectedDownload = req.body?.selectedDownload || null;
    if (!discordUserId || !title) {
      logger.warn("Discord request payload was incomplete.", {
        discordUserIdPresent: Boolean(discordUserId),
        titlePresent: Boolean(title)
      });
      res.status(400).json({error: "discordUserId and title are required."});
      return;
    }

    const userResult = await sage.upsertDiscordUser({
      discordUserId,
      username,
      avatarUrl: req.body?.avatarUrl || null,
      role: "member"
    });
    if (!userResult.ok) {
      res.status(userResult.status).json(userResult.payload);
      return;
    }

    const request = selectedMetadata || selectedDownload
      ? await sage.createDiscordRequest({
        source: "discord",
        discordUserId,
        username,
        title,
        query: normalizeString(req.body?.query, title),
        requestType: normalizeString(req.body?.requestType || selectedDownload?.requestType || selectedMetadata?.type, "manga"),
        notes: normalizeString(req.body?.notes),
        selectedMetadata,
        selectedDownload,
        ...(req.body?.targetIdentity ? {targetIdentity: req.body.targetIdentity} : {})
      })
      : await sage.createRequest({
        source: "discord",
        title,
        requestType: normalizeString(req.body?.requestType, "manga"),
        notes: normalizeString(req.body?.notes),
        requestedBy: discordUserId
      });

    res.status(request.status).json(request.payload);
  });

  app.post("/api/chat", async (_req, res) => {
    res.status(410).json({
      error: "Noona chat access is managed through Discord mentions or /chat with Scriptarr Users permissions."
    });
  });

  logger.info("Portal app initialized.", {
    discordConfigured: Boolean(config.discordToken && config.discordClientId)
  });

  return {app, config, runtime};
};

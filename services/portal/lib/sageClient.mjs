const json = async (response) => {
  const text = await response.text();
  if (!text) {
    return null;
  }
  return JSON.parse(text);
};

const withQuery = (path, query = {}) => {
  const entries = Object.entries(query).filter(([, value]) => value != null && String(value).trim() !== "");
  if (!entries.length) {
    return path;
  }

  const search = new URLSearchParams();
  for (const [key, value] of entries) {
    search.set(key, String(value));
  }
  return `${path}?${search.toString()}`;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const DISCORD_AI_CHAT_TIMEOUT_MS = 90000;
const DISCORD_AI_REVIEW_TIMEOUT_MS = 60000;
const TRIVIA_STATE_TIMEOUT_MS = 2500;
const TRIVIA_GUESS_TIMEOUT_MS = 9000;
const TRIVIA_MUTATION_TIMEOUT_MS = 10000;
const INGEST_PREVIEW_TIMEOUT_MS = 30000;
const INGEST_RUN_TIMEOUT_MS = 900000;
const DISCORD_SETTINGS_TIMEOUT_MS = 12000;
const DISCORD_SETTINGS_RETRIES = 3;
const DISCORD_SETTINGS_RETRY_DELAY_MS = 500;
const BRANDING_TIMEOUT_MS = 5000;
const BRANDING_RETRIES = 2;
const BRANDING_RETRY_DELAY_MS = 250;

const isRetryableNetworkError = (error) => {
  if (!(error instanceof Error)) {
    return false;
  }
  return /fetch failed|timed out|aborted/i.test(error.message || "");
};

const requestJson = async (baseUrl, headers, path, options = {}) => {
  const retries = Number.isInteger(options.retries) ? Math.max(1, options.retries) : 1;
  const retryDelayMs = Number.isInteger(options.retryDelayMs) ? Math.max(0, options.retryDelayMs) : 0;
  const timeoutMs = Number.isInteger(options.timeoutMs) ? Math.max(1, options.timeoutMs) : 0;
  let lastError = null;

  for (let attempt = 1; attempt <= retries; attempt += 1) {
    let timeout = null;
    let controller = null;
    let abortFromParent = null;
    try {
      controller = timeoutMs > 0 || options.signal ? new AbortController() : null;
      if (controller && options.signal) {
        abortFromParent = () => controller.abort(options.signal.reason);
        if (options.signal.aborted) {
          abortFromParent();
        } else {
          options.signal.addEventListener("abort", abortFromParent, {once: true});
        }
      }
      timeout = controller && timeoutMs > 0
        ? setTimeout(() => controller.abort(), timeoutMs)
        : null;
      const response = await fetch(`${baseUrl}${path}`, {
        method: options.method || "GET",
        headers: options.body == null
          ? {"Authorization": headers.Authorization}
          : headers,
        body: options.body == null ? undefined : JSON.stringify(options.body),
        signal: controller?.signal || options.signal
      });
      return {
        ok: response.ok,
        status: response.status,
        payload: await json(response)
      };
    } catch (error) {
      if (error?.name === "AbortError") {
        if (options.signal?.aborted) {
          error = options.signal.reason instanceof Error
            ? options.signal.reason
            : new Error("Request was aborted.");
        } else {
          error = new Error(`Request timed out after ${timeoutMs}ms`);
        }
      }
      lastError = error;
      if (options.signal?.aborted || attempt >= retries || !isRetryableNetworkError(error)) {
        throw error;
      }
      await sleep(retryDelayMs);
    } finally {
      if (abortFromParent && options.signal) {
        options.signal.removeEventListener("abort", abortFromParent);
      }
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  }

  throw lastError;
};

export const createSageClient = (config) => {
  const downloadAllTimeoutMs = Number.isInteger(config.downloadAllNotificationTimeoutMs) ? config.downloadAllNotificationTimeoutMs : 15000;
  const authHeader = {
    "Authorization": `Bearer ${config.serviceToken}`
  };
  const jsonHeaders = {
    ...authHeader,
    "Content-Type": "application/json"
  };

  return {
    community(action,payload={}) {
      return requestJson(config.sageBaseUrl,jsonHeaders,"/api/internal/portal/community/"+action,{method:"POST",body:payload});
    },
    readerAction(payload) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/engagement/action", {method: "POST", body: payload});
    },
    readerNotificationAction(payload) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/engagement/notification-action", {method: "POST", body: payload});
    },
    readerReaction(payload) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/engagement/reaction", {method: "POST", body: payload});
    },
    releaseMessage(query) {
      return requestJson(config.sageBaseUrl, authHeader, withQuery("/api/internal/portal/engagement/message", query));
    },
    notificationRoleSetup(patch) {
      return requestJson(config.sageBaseUrl, patch ? jsonHeaders : authHeader, "/api/internal/portal/notification-roles/setup", patch ? {method: "POST", body: patch} : {});
    },
    notificationRoleIntent(body) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/notification-roles/intent", {method: "POST", body});
    },
    prepareFollowNotifications() {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/notifications/follows/prepare", {method: "POST", body: {}, timeoutMs: 60000});
    },
    followDelivery(id, action, body = {}) {
      return requestJson(config.sageBaseUrl, jsonHeaders, `/api/internal/portal/notifications/follows/${encodeURIComponent(id)}/${action}`, {method: "POST", body});
    },
    getDiscordSettings() {
      return requestJson(config.sageBaseUrl, authHeader, "/api/internal/portal/discord/settings", {
        retries: Number.isInteger(config.discordSettingsRetries) ? config.discordSettingsRetries : DISCORD_SETTINGS_RETRIES,
        retryDelayMs: Number.isInteger(config.discordSettingsRetryDelayMs)
          ? config.discordSettingsRetryDelayMs
          : DISCORD_SETTINGS_RETRY_DELAY_MS,
        timeoutMs: Number.isInteger(config.discordSettingsTimeoutMs)
          ? config.discordSettingsTimeoutMs
          : DISCORD_SETTINGS_TIMEOUT_MS
      });
    },
    getBranding() {
      return requestJson(config.sageBaseUrl, authHeader, "/api/moon-v3/public/branding", {
        retries: Number.isInteger(config.brandingRetries) ? config.brandingRetries : BRANDING_RETRIES,
        retryDelayMs: Number.isInteger(config.brandingRetryDelayMs) ? config.brandingRetryDelayMs : BRANDING_RETRY_DELAY_MS,
        timeoutMs: Number.isInteger(config.brandingTimeoutMs) ? config.brandingTimeoutMs : BRANDING_TIMEOUT_MS
      });
    },
    getStatusSummary() {
      return requestJson(config.sageBaseUrl, authHeader, "/api/internal/portal/status");
    },
    searchLibrary(query) {
      return requestJson(config.sageBaseUrl, authHeader, withQuery("/api/internal/portal/library/search", {query}));
    },
    searchIntake(query) {
      return requestJson(config.sageBaseUrl, authHeader, withQuery("/api/internal/portal/intake/search", {query}));
    },
    requestReview(action,body={}) {
      return requestJson(config.sageBaseUrl,jsonHeaders,"/api/internal/portal/request-review/"+action,{method:"POST",body,timeoutMs:60000});
    },
    searchRequestMetadata(query) {
      return requestJson(config.sageBaseUrl, authHeader, withQuery("/api/internal/portal/requests/metadata-search", {query}));
    },
    loadRequestDownloadOptions(payload) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/requests/download-options", {
        method: "POST",
        body: payload
      });
    },
    createDiscordRequest(payload) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/requests/from-discord", {
        method: "POST",
        body: payload
      });
    },
    selectDiscordRequestDownload(requestId, payload) {
      return requestJson(
        config.sageBaseUrl,
        jsonHeaders,
        `/api/internal/portal/requests/${encodeURIComponent(String(requestId || "").trim())}/select-download`,
        {
          method: "POST",
          body: payload
        }
      );
    },
    addFollowing(payload) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/following", {
        method: "POST",
        body: payload
      });
    },
    bulkQueueDownload(payload) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/downloads/bulk-queue", {
        method: "POST",
        body: payload,
        retries: 2,
        retryDelayMs: 250,
        timeoutMs: Number.isInteger(config.bulkQueueTimeoutMs) ? config.bulkQueueTimeoutMs : 900000
      });
    },
    previewIngestRun(payload, options = {}) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/library/ingest/preview", {
        method: "POST",
        body: payload,
        timeoutMs: options.timeoutMs || INGEST_PREVIEW_TIMEOUT_MS,
        signal: options.signal
      });
    },
    runIngest(payload, options = {}) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/library/ingest/runs", {
        method: "POST",
        body: payload,
        retries: 2,
        retryDelayMs: 250,
        timeoutMs: options.timeoutMs || (Number.isInteger(config.ingestRunTimeoutMs) ? config.ingestRunTimeoutMs : INGEST_RUN_TIMEOUT_MS),
        signal: options.signal
      });
    },
    createBulkRun(payload) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/downloads/bulk-runs", {
        method: "POST",
        body: payload,
        retries: 2,
        retryDelayMs: 250,
        timeoutMs: Number.isInteger(config.bulkQueueTimeoutMs) ? config.bulkQueueTimeoutMs : 900000
      });
    },
    getBulkRunStatus(runId) {
      return requestJson(
        config.sageBaseUrl,
        authHeader,
        `/api/internal/portal/downloads/bulk-runs/${encodeURIComponent(String(runId || "").trim())}`
      );
    },
    continueBulkRun(runId, payload = {}) {
      return requestJson(
        config.sageBaseUrl,
        jsonHeaders,
        `/api/internal/portal/downloads/bulk-runs/${encodeURIComponent(String(runId || "").trim())}/continue`,
        {
          method: "POST",
          body: payload
        }
      );
    },
    cancelBulkRun(runId, payload = {}) {
      return requestJson(
        config.sageBaseUrl,
        jsonHeaders,
        `/api/internal/portal/downloads/bulk-runs/${encodeURIComponent(String(runId || "").trim())}/cancel`,
        {
          method: "POST",
          body: payload
        }
      );
    },
    listFollowNotifications() {
      return requestJson(config.sageBaseUrl, authHeader, "/api/internal/portal/notifications/follows");
    },
    acknowledgeFollowNotification(notificationId) {
      return requestJson(
        config.sageBaseUrl,
        jsonHeaders,
        `/api/internal/portal/notifications/follows/${encodeURIComponent(notificationId)}/ack`,
        {
          method: "POST",
          body: {}
        }
      );
    },
    listReleaseNotifications() {
      return requestJson(config.sageBaseUrl, authHeader, "/api/internal/portal/notifications/releases");
    },
    prepareReleaseNotifications() {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/notifications/releases/prepare", {method: "POST", body: {}, timeoutMs: 60000});
    },
    beginReleaseDelivery(id) {
      return requestJson(config.sageBaseUrl, jsonHeaders, `/api/internal/portal/notifications/releases/${encodeURIComponent(id)}/begin`, {method: "POST", body: {}});
    },
    recordReleaseDelivery(id, receipt) {
      return requestJson(config.sageBaseUrl, jsonHeaders, `/api/internal/portal/notifications/releases/${encodeURIComponent(id)}/delivery`, {method: "POST", body: receipt});
    },
    retryReaderDms(body) {return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/engagement/retry-dms", {method: "POST", body});},
    onboarding(body) {return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/onboarding", {method: "POST", body});},
    updateTriviaRound(id, body) {return requestJson(config.sageBaseUrl, jsonHeaders, `/api/internal/portal/trivia/rounds/${encodeURIComponent(id)}/update`, {method: "POST", body});},
    triviaDelivery(key, body = {}) {return requestJson(config.sageBaseUrl, jsonHeaders, `/api/internal/portal/trivia/delivery/${encodeURIComponent(key)}`, {method: "POST", body});},
    async getTriviaArtwork(id) {
      const response = await fetch(`${config.sageBaseUrl}/api/internal/portal/trivia/rounds/${encodeURIComponent(id)}/art`,
        {headers: authHeader, redirect: "error", signal: AbortSignal.timeout(30000)});
      if (!response.ok) {await response.body?.cancel(); throw new Error("Release artwork is unavailable.");}
      const contentType = response.headers.get("content-type")?.split(";")[0];
      if (!["image/jpeg", "image/png", "image/webp"].includes(contentType)) {await response.body?.cancel(); throw new Error("Invalid release artwork type.");}
      const chunks = []; let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) throw new Error("Release artwork exceeds its bound.");
        chunks.push(Buffer.from(chunk));
      }
      return {buffer: Buffer.concat(chunks), contentType};
    },
    async getReleaseArtwork(id) {
      const response = await fetch(`${config.sageBaseUrl}/api/internal/portal/notifications/releases/${encodeURIComponent(id)}/art`,
        {headers: authHeader, redirect: "error", signal: AbortSignal.timeout(30000)});
      if (!response.ok) {await response.body?.cancel(); throw new Error("Release artwork is unavailable.");}
      const contentType = response.headers.get("content-type")?.split(";")[0];
      if (!["image/jpeg", "image/png", "image/webp"].includes(contentType)) {await response.body?.cancel(); throw new Error("Invalid release artwork type.");}
      const chunks = []; let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) throw new Error("Release artwork exceeds its bound.");
        chunks.push(Buffer.from(chunk));
      }
      return {buffer: Buffer.concat(chunks), contentType};
    },
    acknowledgeReleaseNotification(notificationId, payload = {}) {
      return requestJson(
        config.sageBaseUrl,
        jsonHeaders,
        `/api/internal/portal/notifications/releases/${encodeURIComponent(notificationId)}/ack`,
        {
          method: "POST",
          body: payload
        }
      );
    },
    listAnnouncements() {
      return requestJson(config.sageBaseUrl, authHeader, "/api/internal/portal/announcements");
    },
    announcementAction(action, payload) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/announcements/" + action,
        {method: "POST", body: payload, retries: 0});
    },
    listUpdateNotifications() {
      return requestJson(config.sageBaseUrl, authHeader, "/api/internal/portal/notifications/updates");
    },
    acknowledgeUpdateNotification(notificationId) {
      return requestJson(
        config.sageBaseUrl,
        jsonHeaders,
        `/api/internal/portal/notifications/updates/${encodeURIComponent(notificationId)}/ack`,
        {
          method: "POST",
          body: {}
        }
      );
    },
    listIngestRunNotifications() {
      return requestJson(config.sageBaseUrl, authHeader, "/api/internal/portal/notifications/ingest-runs");
    },
    acknowledgeIngestRunNotification(notificationId) {
      return requestJson(
        config.sageBaseUrl,
        jsonHeaders,
        `/api/internal/portal/notifications/ingest-runs/${encodeURIComponent(notificationId)}/ack`,
        {
          method: "POST",
          body: {}
        }
      );
    },
    listRequestNotifications() {
      return requestJson(config.sageBaseUrl, authHeader, "/api/internal/portal/notifications/requests");
    },
    requestDelivery(requestId, body) {
      return requestJson(config.sageBaseUrl, jsonHeaders,
        `/api/internal/portal/notifications/requests/${encodeURIComponent(requestId)}/delivery`, {method: "POST", body});
    },
    acknowledgeRequestNotification(requestId, body = {}) {
      return requestJson(
        config.sageBaseUrl,
        jsonHeaders,
        `/api/internal/portal/notifications/requests/${encodeURIComponent(requestId)}/ack`,
        {
          method: "POST",
          body
        }
      );
    },
    listSystemNotifications() {
      return requestJson(config.sageBaseUrl, authHeader, "/api/internal/portal/notifications/system");
    },
    acknowledgeSystemNotification(notificationId) {
      return requestJson(
        config.sageBaseUrl,
        jsonHeaders,
        `/api/internal/portal/notifications/system/${encodeURIComponent(notificationId)}/ack`,
        {
          method: "POST",
          body: {}
        }
      );
    },
    listDownloadAllNotifications() {
      return requestJson(config.sageBaseUrl, authHeader, "/api/internal/portal/notifications/downloadall", {timeoutMs: downloadAllTimeoutMs});
    },
    beginDownloadAllDelivery(notificationId, payload) {
      return requestJson(config.sageBaseUrl, jsonHeaders,
        `/api/internal/portal/notifications/downloadall/${encodeURIComponent(notificationId)}/begin`,
        {method: "POST", body: payload, timeoutMs: downloadAllTimeoutMs});
    },
    recordDownloadAllDelivery(notificationId, payload) {
      return requestJson(config.sageBaseUrl, jsonHeaders,
        `/api/internal/portal/notifications/downloadall/${encodeURIComponent(notificationId)}/delivery`,
        {method: "POST", body: payload, timeoutMs: downloadAllTimeoutMs});
    },
    recordDownloadAllSummary(notificationId, payload) {
      return requestJson(config.sageBaseUrl, jsonHeaders,
        `/api/internal/portal/notifications/downloadall/${encodeURIComponent(notificationId)}/summary`,
        {method: "POST", body: payload, timeoutMs: downloadAllTimeoutMs});
    },
    acknowledgeDownloadAllNotification(notificationId) {
      return requestJson(
        config.sageBaseUrl,
        jsonHeaders,
        `/api/internal/portal/notifications/downloadall/${encodeURIComponent(notificationId)}/ack`,
        {
          method: "POST",
          body: {},
          timeoutMs: downloadAllTimeoutMs
        }
      );
    },
    recordDownloadAllDecisionPrompt(notificationId, payload = {}) {
      return requestJson(
        config.sageBaseUrl,
        jsonHeaders,
        `/api/internal/portal/notifications/downloadall/${encodeURIComponent(notificationId)}/prompt`,
        {
          method: "POST",
          body: payload,
          timeoutMs: downloadAllTimeoutMs
        }
      );
    },
    decideDownloadAllPrompt(payload = {}) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/downloads/bulk-runs/decision", {
        method: "POST",
        body: payload,
        timeoutMs: downloadAllTimeoutMs
      });
    },
    chat(payload, options = {}) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/oracle/chat", {
        method: "POST",
        body: payload,
        signal: options.signal
      });
    },
    companion(body) {return requestJson(config.sageBaseUrl,jsonHeaders,"/api/internal/portal/noona-companion",{method:"POST",body,timeoutMs:14000});},
    noonaAccess(body) {return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/ai/access", {method: "POST", body, timeoutMs: 5000});},
    moderation(action, body) {return requestJson(config.sageBaseUrl, jsonHeaders, `/api/internal/portal/ai/${action}`, {method: "POST", body, timeoutMs: 25000});},
    async getNoonaArtwork(id) {
      const response = await fetch(`${config.sageBaseUrl}/api/internal/portal/ai/art/${encodeURIComponent(id)}`, {headers: authHeader, redirect: "error", signal: AbortSignal.timeout(18000)});
      const contentType = response.headers.get("content-type")?.split(";")[0];
      if (!response.ok || !["image/jpeg", "image/png", "image/webp"].includes(contentType)) {await response.body?.cancel(); throw new Error("Artwork unavailable.");}
      const chunks = []; let size = 0;
      for await (const c of response.body) {size += c.length; if (size > 2 * 1024 * 1024) throw new Error("Artwork too large."); chunks.push(c);}
      return {buffer: Buffer.concat(chunks), contentType};
    },
    noonaChat(payload, options = {}) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/noona-chat", {
        method: "POST",
        body: payload,
        timeoutMs: payload.operationalRequest === true ? 12000 : DISCORD_AI_CHAT_TIMEOUT_MS,
        signal: options.signal
      });
    },
    appaChat(payload, options = {}) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/appa-chat", {
        method: "POST",
        body: payload,
        timeoutMs: payload.operationalRequest === true ? 12000 : DISCORD_AI_CHAT_TIMEOUT_MS,
        signal: options.signal
      });
    },
    recordAppaDiscordDiagnostic(payload) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/appa-discord-diagnostic", {
        method: "POST",
        body: payload,
        timeoutMs: 10000
      });
    },
    reviewNoonaReply(payload, options = {}) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/noona-review", {
        method: "POST",
        body: payload,
        timeoutMs: DISCORD_AI_REVIEW_TIMEOUT_MS,
        signal: options.signal
      });
    },
    recordNoonaReviewDelivery(payload) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/noona-review/delivery", {
        method: "POST",
        body: payload,
        timeoutMs: 10000
      });
    },
    assistOracle(payload, options = {}) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/oracle/assist", {
        method: "POST",
        body: payload,
        timeoutMs: DISCORD_AI_REVIEW_TIMEOUT_MS,
        signal: options.signal
      });
    },
    getTriviaState(options = {}) {
      return requestJson(config.sageBaseUrl, authHeader, "/api/internal/portal/trivia/state", {
        timeoutMs: options.timeoutMs || TRIVIA_STATE_TIMEOUT_MS,
        signal: options.signal
      });
    },
    startTriviaRound(payload = {}, options = {}) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/trivia/rounds/start", {
        method: "POST",
        body: payload,
        timeoutMs: options.timeoutMs || TRIVIA_MUTATION_TIMEOUT_MS,
        signal: options.signal
      });
    },
    stopTriviaRound(payload = {}, options = {}) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/portal/trivia/rounds/stop", {
        method: "POST",
        body: payload,
        timeoutMs: options.timeoutMs || TRIVIA_MUTATION_TIMEOUT_MS,
        signal: options.signal
      });
    },
    submitTriviaGuess(roundId, payload = {}, options = {}) {
      return requestJson(
        config.sageBaseUrl,
        jsonHeaders,
        `/api/internal/portal/trivia/rounds/${encodeURIComponent(String(roundId || "").trim())}/guess`,
        {
          method: "POST",
          body: payload,
          timeoutMs: options.timeoutMs || TRIVIA_GUESS_TIMEOUT_MS,
          signal: options.signal
        }
      );
    },
    timeoutTriviaRound(roundId, options = {}) {
      return requestJson(
        config.sageBaseUrl,
        jsonHeaders,
        `/api/internal/portal/trivia/rounds/${encodeURIComponent(String(roundId || "").trim())}/timeout`,
        {
          method: "POST",
          body: {},
          timeoutMs: options.timeoutMs || TRIVIA_MUTATION_TIMEOUT_MS,
          signal: options.signal
        }
      );
    },
    postTriviaHint(roundId, hintMinute, options = {}) {
      return requestJson(
        config.sageBaseUrl,
        jsonHeaders,
        `/api/internal/portal/trivia/rounds/${encodeURIComponent(String(roundId || "").trim())}/hint`,
        {
          method: "POST",
          body: {hintMinute},
          timeoutMs: options.timeoutMs || TRIVIA_MUTATION_TIMEOUT_MS,
          signal: options.signal
        }
      );
    },
    getTriviaLeaderboard(windowName = "all", limit = 10, options = {}) {
      return requestJson(config.sageBaseUrl, authHeader, withQuery("/api/internal/portal/trivia/leaderboard", {
        window: windowName,
        limit
      }), {
        timeoutMs: options.timeoutMs || TRIVIA_MUTATION_TIMEOUT_MS,
        signal: options.signal
      });
    },
    acknowledgeTriviaLeaderboard(postId, options = {}) {
      return requestJson(
        config.sageBaseUrl,
        jsonHeaders,
        `/api/internal/portal/trivia/leaderboard/${encodeURIComponent(postId)}/ack`,
        {
          method: "POST",
          body: {},
          timeoutMs: options.timeoutMs || TRIVIA_MUTATION_TIMEOUT_MS,
          signal: options.signal
        }
      );
    },
    upsertDiscordUser(payload) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/vault/users/upsert-discord", {
        method: "POST",
        body: payload
      });
    },
    createRequest(payload) {
      return requestJson(config.sageBaseUrl, jsonHeaders, "/api/internal/vault/requests", {
        method: "POST",
        body: payload
      });
    }
  };
};

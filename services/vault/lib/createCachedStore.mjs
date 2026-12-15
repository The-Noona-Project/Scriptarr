const DEFAULT_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_CACHE_MAX_ENTRIES = 1000;

const cloneValue = (value) => {
  if (value == null) {
    return value;
  }

  if (typeof globalThis.structuredClone === "function") {
    return globalThis.structuredClone(value);
  }

  return JSON.parse(JSON.stringify(value));
};

const stableStringify = (value) => {
  if (value == null || typeof value !== "object") {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  }

  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
};

const makeListKey = (prefix, filters = {}) => `${prefix}:${stableStringify(filters)}`;

/**
 * Wrap a Vault store with an in-memory TTL cache. Reads are cache-first and
 * writes remain authoritative in the underlying store while refreshing or
 * invalidating the affected cache entries.
 *
 * @param {Record<string, any>} baseStore
 * @param {{ttlMs?: number, maxEntries?: number, now?: () => number}} [options]
 * @returns {Record<string, any>}
 */
export const createCachedStore = (
  baseStore,
  {
    ttlMs = DEFAULT_CACHE_TTL_MS,
    maxEntries = DEFAULT_CACHE_MAX_ENTRIES,
    now = () => Date.now()
  } = {}
) => {
  const cacheMaxEntries = maxEntries === Infinity
    ? Infinity
    : Math.max(1, Math.floor(Number(maxEntries) || DEFAULT_CACHE_MAX_ENTRIES));
  const sessionTtlMs = Math.max(0, Number.parseInt(String(baseStore.sessionTtlMs || 0), 10) || 0);
  const cache = new Map();
  const pendingReads = new Map();

  const pruneExpiredEntries = (currentTime = now()) => {
    for (const [key, entry] of cache.entries()) {
      if (entry.expiresAt <= currentTime) {
        cache.delete(key);
      }
    }
  };

  const evictOverflow = () => {
    while (cache.size > cacheMaxEntries) {
      const oldestKey = cache.keys().next().value;
      cache.delete(oldestKey);
    }
  };

  const readEntry = (key) => {
    const currentTime = now();
    pruneExpiredEntries(currentTime);
    const entry = cache.get(key);
    if (!entry) {
      return undefined;
    }

    if (entry.expiresAt <= currentTime) {
      cache.delete(key);
      return undefined;
    }

    cache.delete(key);
    cache.set(key, entry);
    return cloneValue(entry.value);
  };

  const writeEntry = (key, value, {expiresAt, fromRead = false} = {}) => {
    if (!fromRead && pendingReads.has(key)) pendingReads.get(key).current = false;
    const currentTime = now();
    pruneExpiredEntries(currentTime);
    const entryExpiresAt = Number.isFinite(expiresAt) ? expiresAt : currentTime + ttlMs;
    cache.delete(key);
    if (entryExpiresAt <= currentTime) {
      return value;
    }
    cache.set(key, {
      value: cloneValue(value),
      expiresAt: entryExpiresAt
    });
    evictOverflow();
    return value;
  };

  const invalidate = (...keys) => {
    pruneExpiredEntries();
    for (const key of keys) {
      cache.delete(key);
      const pending = pendingReads.get(key);
      if (pending) pending.current = false;
    }
  };

  const invalidatePrefix = (...prefixes) => {
    const currentTime = now();
    for (const [key, entry] of cache.entries()) {
      if (entry.expiresAt <= currentTime) {
        cache.delete(key);
        continue;
      }
      if (prefixes.some((prefix) => key.startsWith(prefix))) {
        cache.delete(key);
      }
    }
    for (const [key, pending] of pendingReads) {
      if (prefixes.some(prefix => key.startsWith(prefix))) pending.current = false;
    }
  };

  const readThrough = async (key, loader, expiration = null) => {
    const cached = readEntry(key);
    if (cached !== undefined) {
      return cached;
    }

    let pending = pendingReads.get(key);
    if (!pending?.current) {
      pending = {current: true};
      pending.promise = Promise.resolve().then(loader).then(value => {
        if (pending.current) writeEntry(key, value, {fromRead: true, ...(expiration ? {expiresAt: expiration(value)} : {})});
        return value;
      }).finally(() => {if (pendingReads.get(key) === pending) pendingReads.delete(key);});
      pendingReads.set(key, pending);
    }
    return cloneValue(await pending.promise);
  };

  const getSessionExpiresAt = (session, currentTime = now()) => {
    const fallbackExpiresAt = currentTime + ttlMs;
    if (!sessionTtlMs || !session) {
      return fallbackExpiresAt;
    }
    const createdAt = Date.parse(String(session.createdAt || session.created_at || ""));
    return Number.isFinite(createdAt) ? Math.min(fallbackExpiresAt, createdAt + sessionTtlMs) : fallbackExpiresAt;
  };

  const cachedStore = {
    ...baseStore,
    async checkpointOwnedDownload(payload) {
      const result = await baseStore.checkpointOwnedDownload(payload);
      invalidatePrefix("raven-download-task", "raven-download-tasks", "job:", "jobs:", "job-tasks:", "job-task:", "setting:raven.checkpoint.");
      return result;
    },
    async completeConversionJob(jobId, payload) {
      const result = await baseStore.completeConversionJob(jobId, payload);
      invalidatePrefix("raven-title:", "raven-title-summary:", "raven-title-chapters:", "raven-title-cards:", "reader-targets:");
      invalidate("raven-titles:list");
      return result;
    },
    async applyScopedContentReset(payload) {
      const result = await baseStore.applyScopedContentReset(payload);
      invalidatePrefix("raven-title:", "raven-title-summary:", "raven-title-chapters:", "raven-title-cards:", "reader-targets:");
      invalidate("raven-titles:list");
      return result;
    },
    cacheTtlMs: ttlMs,
    cacheMaxEntries,
    cacheSize: () => cache.size,
    clearCache: () => {cache.clear(); for (const pending of pendingReads.values()) pending.current = false;},
    async getBootstrapStatus(superuserId) {
      return readThrough(`bootstrap:${superuserId}`, () => baseStore.getBootstrapStatus(superuserId));
    },
    async upsertDiscordUser(payload) {
      const user = await baseStore.upsertDiscordUser(payload);
      writeEntry(`user:${user.discordUserId}`, user);
      invalidate("users:list");
      invalidatePrefix("bootstrap:", "session-user:");
      return user;
    },
    async updateDiscordUserProfile(discordUserId, payload) {
      const user = await baseStore.updateDiscordUserProfile(discordUserId, payload);
      invalidate("users:list", `user:${discordUserId}`);
      invalidatePrefix("session-user:");
      if (user) {
        writeEntry(`user:${user.discordUserId}`, user);
      }
      return user;
    },
    async getUserByDiscordId(discordUserId) {
      return readThrough(`user:${discordUserId}`, () => baseStore.getUserByDiscordId(discordUserId));
    },
    async listUsers() {
      return readThrough("users:list", () => baseStore.listUsers());
    },
    async listPermissionGroups() {
      return readThrough("permission-groups:list", () => baseStore.listPermissionGroups());
    },
    async getPermissionGroup(groupId) {
      return readThrough(`permission-group:${groupId}`, () => baseStore.getPermissionGroup(groupId));
    },
    async createPermissionGroup(payload) {
      const group = await baseStore.createPermissionGroup(payload);
      invalidate("permission-groups:list");
      writeEntry(`permission-group:${group.id}`, group);
      invalidate("users:list");
      invalidatePrefix("user:", "session-user:");
      return group;
    },
    async updatePermissionGroup(groupId, payload) {
      const group = await baseStore.updatePermissionGroup(groupId, payload);
      invalidate("permission-groups:list", `permission-group:${groupId}`, "users:list");
      invalidatePrefix("user:", "session-user:");
      if (group) {
        writeEntry(`permission-group:${group.id}`, group);
      }
      return group;
    },
    async deletePermissionGroup(groupId) {
      const group = await baseStore.deletePermissionGroup(groupId);
      invalidate("permission-groups:list", `permission-group:${groupId}`, "users:list");
      invalidatePrefix("user:", "session-user:");
      return group;
    },
    async assignUserGroups(discordUserId, groupIds) {
      const user = await baseStore.assignUserGroups(discordUserId, groupIds);
      invalidate("users:list", `user:${discordUserId}`);
      invalidatePrefix("session-user:");
      return user;
    },
    async createApiKey(payload) {
      const apiKey = await baseStore.createApiKey(payload);
      invalidatePrefix("api-keys:");
      writeEntry(`api-key:${apiKey.id}`, apiKey);
      return apiKey;
    },
    async listApiKeys(filters = {}) {
      return readThrough(makeListKey("api-keys", filters), () => baseStore.listApiKeys(filters));
    },
    async getApiKey(apiKeyId) {
      return readThrough(`api-key:${apiKeyId}`, () => baseStore.getApiKey(apiKeyId));
    },
    async updateApiKey(apiKeyId, payload) {
      const apiKey = await baseStore.updateApiKey(apiKeyId, payload);
      invalidatePrefix("api-keys:");
      if (apiKey) {
        writeEntry(`api-key:${apiKey.id}`, apiKey);
      } else {
        invalidate(`api-key:${apiKeyId}`);
      }
      return apiKey;
    },
    async revokeApiKey(apiKeyId) {
      const apiKey = await baseStore.revokeApiKey(apiKeyId);
      invalidatePrefix("api-keys:");
      if (apiKey) {
        writeEntry(`api-key:${apiKey.id}`, apiKey);
      } else {
        invalidate(`api-key:${apiKeyId}`);
      }
      return apiKey;
    },
    async resolveApiKey(keyHash) {
      const apiKey = await baseStore.resolveApiKey(keyHash);
      if (apiKey) {
        invalidatePrefix("api-keys:");
        writeEntry(`api-key:${apiKey.id}`, apiKey);
      }
      return apiKey;
    },
    async deleteUser(discordUserId) {
      const user = await baseStore.deleteUser(discordUserId);
      invalidate("users:list", `user:${discordUserId}`);
      invalidatePrefix("session:", "session-user:");
      return user;
    },
    async getAccessOverview() {
      return readThrough("access:overview", () => baseStore.getAccessOverview());
    },
    async createSession(payload) {
      const session = await baseStore.createSession(payload);
      writeEntry(`session:${session.token}`, session, {expiresAt: getSessionExpiresAt(session)});
      invalidate(`session-user:${session.token}`);
      return session;
    },
    async clearSession(token) {
      const session = await baseStore.clearSession(token);
      invalidate(`session:${token}`, `session-user:${token}`);
      return session;
    },
    async clearSessionsForUser(discordUserId) {
      const result = await baseStore.clearSessionsForUser(discordUserId);
      invalidatePrefix("session:", "session-user:");
      return result;
    },
    async pruneExpiredSessions() {
      const result = await baseStore.pruneExpiredSessions();
      invalidatePrefix("session:", "session-user:");
      return result;
    },
    async getSession(token) {
      return readThrough(`session:${token}`, () => baseStore.getSession(token), getSessionExpiresAt);
    },
    async getUserForSession(token) {
      let expiresAt = now() + ttlMs;
      return readThrough(`session-user:${token}`, async () => {
        const session = await cachedStore.getSession(token);
        expiresAt = getSessionExpiresAt(session);
        return session ? cachedStore.getUserByDiscordId(session.discordUserId) : null;
      }, () => expiresAt);
    },
    async commitPortalState(key, expectedRevision, value) {
      const result = await baseStore.commitPortalState(key, expectedRevision, value);
      writeEntry(`setting:${key}`, result.setting);
      return result;
    },
    async executeReadingReset(payload) {
      const result = await baseStore.executeReadingReset(payload);
      invalidatePrefix("progress:", "read-state:", "reader-targets:", "raven-title-summary:", "raven-title-chapters:", "setting:moon.reader.", "events:");
      return result;
    },
    async setSetting(key, value, options = {}) {
      const setting = await baseStore.setSetting(key, value, options);
      writeEntry(`setting:${key}`, setting);
      return setting;
    },
    async getSetting(key) {
      return readThrough(`setting:${key}`, () => baseStore.getSetting(key));
    },
    async getDatabaseOverview() {
      return baseStore.getDatabaseOverview();
    },
    async getDatabaseTable(tableName, options = {}) {
      return baseStore.getDatabaseTable(tableName, options);
    },
    async updateDatabaseSetting(key, value) {
      const setting = await baseStore.updateDatabaseSetting(key, value);
      writeEntry(`setting:${key}`, setting);
      return setting;
    },
    async setSecret(key, value) {
      const secret = await baseStore.setSecret(key, value);
      writeEntry(`secret:${key}`, secret);
      return secret;
    },
    async getSecret(key) {
      return readThrough(`secret:${key}`, () => baseStore.getSecret(key));
    },
    async appendEvent(payload) {
      const event = await baseStore.appendEvent(payload);
      invalidatePrefix("events:");
      invalidate("access:overview");
      return event;
    },
    async listEvents(filters = {}) {
      return readThrough(makeListKey("events", filters), () => baseStore.listEvents(filters));
    },
    async pruneEvents(retentionDays) {
      const result = await baseStore.pruneEvents(retentionDays);
      invalidatePrefix("events:");
      return result;
    },
    async listRequests() {
      return readThrough("requests:list", () => baseStore.listRequests());
    },
    async getRequest(id) {
      return readThrough(`request:${id}`, () => baseStore.getRequest(id));
    },
    async createRequest(payload) {
      const request = await baseStore.createRequest(payload);
      invalidate("requests:list");
      writeEntry(`request:${request.id}`, request);
      return request;
    },
    async updateRequest(id, payload) {
      const request = await baseStore.updateRequest(id, payload);
      invalidate("requests:list");
      if (request) {
        writeEntry(`request:${request.id}`, request);
      } else {
        invalidate(`request:${id}`);
      }
      return request;
    },
    async readerRequestAction(user,id,body) {
      const request=await baseStore.readerRequestAction(user,id,body);
      invalidate("requests:list",`request:${id}`);
      return request;
    },
    async reviewRequest(id, payload) {
      const request = await baseStore.reviewRequest(id, payload);
      invalidate("requests:list");
      if (request) {
        writeEntry(`request:${request.id}`, request);
      } else {
        invalidate(`request:${id}`);
      }
      return request;
    },
    async upsertProgress(payload) {
      const progress = await baseStore.upsertProgress(payload);
      invalidatePrefix(`progress:${payload.discordUserId}`);
      invalidatePrefix("reader-targets:", "progress:");
      return progress;
    },
    async deleteProgress(payload) {
      const result = await baseStore.deleteProgress(payload);
      invalidatePrefix(`progress:${payload.discordUserId}`);
      invalidatePrefix("reader-targets:", "progress:");
      return result;
    },
    async getProgressByUser(discordUserId, mediaId = "") {
      return readThrough(`progress:${discordUserId}:${mediaId}`, () => baseStore.getProgressByUser(discordUserId, mediaId));
    },
    async getReadStateByUser(discordUserId, mediaId = "") {
      return readThrough(`read-state:${discordUserId}:${mediaId}`, () => baseStore.getReadStateByUser(discordUserId, mediaId));
    },
    async markTitleRead(payload) {
      const result = await baseStore.markTitleRead(payload);
      invalidate(
        `read-state:${payload.discordUserId}:${payload.mediaId}`,
        `read-state:${payload.discordUserId}:`,
        `progress:${payload.discordUserId}`
      );
      invalidatePrefix("reader-targets:", "progress:");
      invalidatePrefix("raven-title:", "raven-title-summary:", "raven-title-chapters:", "raven-titles:list");
      return result;
    },
    async markTitleUnread(payload) {
      const result = await baseStore.markTitleUnread(payload);
      invalidate(
        `read-state:${payload.discordUserId}:${payload.mediaId}`,
        `read-state:${payload.discordUserId}:`,
        `progress:${payload.discordUserId}`
      );
      invalidatePrefix("reader-targets:", "progress:");
      invalidatePrefix("raven-title:", "raven-title-summary:", "raven-title-chapters:", "raven-titles:list");
      return result;
    },
    async markChapterRead(payload) {
      const result = await baseStore.markChapterRead(payload);
      invalidate(
        `read-state:${payload.discordUserId}:${payload.mediaId}`,
        `read-state:${payload.discordUserId}:`,
        `progress:${payload.discordUserId}`
      );
      invalidatePrefix("reader-targets:", "progress:");
      invalidatePrefix("raven-title:", "raven-title-summary:", "raven-title-chapters:", "raven-titles:list");
      return result;
    },
    async markChapterUnread(payload) {
      const result = await baseStore.markChapterUnread(payload);
      invalidate(
        `read-state:${payload.discordUserId}:${payload.mediaId}`,
        `read-state:${payload.discordUserId}:`,
        `progress:${payload.discordUserId}`
      );
      invalidatePrefix("reader-targets:", "progress:");
      invalidatePrefix("raven-title:", "raven-title-summary:", "raven-title-chapters:", "raven-titles:list");
      return result;
    },
    async previewContentReset() {
      return baseStore.previewContentReset();
    },
    async executeContentReset() {
      const result = await baseStore.executeContentReset();
      invalidatePrefix(
        "requests:",
        "request:",
        "progress:",
        "read-state:",
        "reader-targets:",
        "raven-title:",
        "raven-title-summary:",
        "raven-title-chapters:",
        "raven-title-cards:",
        "raven-titles:list",
        "raven-download-tasks:",
        "raven-metadata:",
        "jobs:",
        "job:",
        "job-tasks:",
        "setting:moon.following.",
        "setting:moon.reader.bookmarks."
      );
      return result;
    },
    async listRavenTitles() {
      return readThrough("raven-titles:list", () => baseStore.listRavenTitles());
    },
    async listRavenTitleCards(filters = {}) {
      return readThrough(makeListKey("raven-title-cards", filters), () => baseStore.listRavenTitleCards(filters));
    },
    async previewRavenTitleDuplicates(filters = {}) {
      return baseStore.previewRavenTitleDuplicates(filters);
    },
    async mergeRavenTitleDuplicates(filters = {}) {
      const result = await baseStore.mergeRavenTitleDuplicates(filters);
      invalidatePrefix(
        "reader-targets:",
        "raven-title:",
        "raven-title-summary:",
        "raven-title-chapters:",
        "raven-title-cards:",
        "raven-metadata:",
        "read-state:",
        "progress:",
        "setting:moon.following.",
        "setting:moon.reader.bookmarks."
      );
      invalidate("raven-titles:list");
      return result;
    },
    async listReaderTargets(filters = {}) {
      return readThrough(makeListKey("reader-targets", filters), () => baseStore.listReaderTargets(filters));
    },
    async getRavenTitle(titleId) {
      return readThrough(`raven-title:${titleId}`, () => baseStore.getRavenTitle(titleId));
    },
    async getRavenTitleSummary(titleId, filters = {}) {
      return readThrough(makeListKey("raven-title-summary", {titleId, ...filters}), () => baseStore.getRavenTitleSummary(titleId, filters));
    },
    async listRavenTitleChapters(titleId, filters = {}) {
      return readThrough(makeListKey("raven-title-chapters", {titleId, ...filters}), () => baseStore.listRavenTitleChapters(titleId, filters));
    },
    async upsertRavenTitle(payload) {
      const title = await baseStore.upsertRavenTitle(payload);
      writeEntry(`raven-title:${title.id}`, title);
      if (payload?.id && payload.id !== title.id) {
        invalidate(`raven-title:${payload.id}`);
      }
      invalidatePrefix("raven-title-cards:", "raven-title-summary:", "raven-title-chapters:");
      invalidate("raven-titles:list");
      return title;
    },
    async replaceRavenChapters(titleId, chapters) {
      const replaced = await baseStore.replaceRavenChapters(titleId, chapters);
      invalidatePrefix("raven-title-cards:", "raven-title-summary:", "raven-title-chapters:");
      invalidatePrefix("reader-targets:", "progress:");
      invalidate("raven-titles:list", `raven-title:${titleId}`);
      return replaced;
    },
    async upsertRavenChapter(titleId, chapter) {
      const upserted = await baseStore.upsertRavenChapter(titleId, chapter);
      invalidatePrefix("raven-title-cards:", "raven-title-summary:", "raven-title-chapters:");
      invalidatePrefix("reader-targets:", "progress:");
      invalidate("raven-titles:list", `raven-title:${titleId}`);
      return upserted;
    },
    async listRavenDownloadTasks({taskId} = {}) {
      const filters = taskId ? {taskId} : {};
      return readThrough(makeListKey("raven-download-tasks", filters), () => baseStore.listRavenDownloadTasks(filters));
    },
    async upsertRavenDownloadTask(payload) {
      const task = await baseStore.upsertRavenDownloadTask(payload);
      invalidatePrefix("raven-download-tasks:");
      return task;
    },
    async deleteRavenDownloadTask(taskId) {
      const result = await baseStore.deleteRavenDownloadTask(taskId);
      invalidatePrefix("raven-download-tasks:");
      return result;
    },
    async getRavenMetadataMatch(titleId) {
      return readThrough(`raven-metadata:${titleId}`, () => baseStore.getRavenMetadataMatch(titleId));
    },
    async setRavenMetadataMatch(titleId, value) {
      const entry = await baseStore.setRavenMetadataMatch(titleId, value);
      writeEntry(`raven-metadata:${titleId}`, entry);
      return entry;
    },
    async listJobs(filters = {}) {
      return readThrough(makeListKey("jobs", filters), () => baseStore.listJobs(filters));
    },
    async getJob(jobId) {
      return readThrough(`job:${jobId}`, () => baseStore.getJob(jobId));
    },
    async upsertJob(payload) {
      const job = await baseStore.upsertJob(payload);
      writeEntry(`job:${job.jobId}`, job);
      invalidatePrefix("jobs:");
      return job;
    },
    async listJobTasks(filters = {}) {
      return readThrough(makeListKey("job-tasks", filters), () => baseStore.listJobTasks(filters));
    },
    async getJobTask(jobId, taskId) {
      return readThrough(makeListKey("job-task", {jobId, taskId}), () => baseStore.getJobTask(jobId, taskId));
    },
    async upsertJobTask(jobId, payload) {
      const task = await baseStore.upsertJobTask(jobId, payload);
      invalidatePrefix("job-tasks:");
      invalidatePrefix("job-task:");
      writeEntry(makeListKey("job-task", {jobId, taskId: task.taskId}), task);
      invalidate(`job:${jobId}`);
      return task;
    }
  };

  return cachedStore;
};

export default createCachedStore;

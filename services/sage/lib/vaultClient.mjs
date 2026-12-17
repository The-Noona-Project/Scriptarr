/**
 * @file Scriptarr Sage module: services/sage/lib/vaultClient.mjs.
 */
import {sageFetch as fetch} from "./httpTransport.mjs";
import {lookupSession} from "./sessionLookup.mjs";
const withBearer = (token) => ({
  "Authorization": `Bearer ${token}`,
  "Content-Type": "application/json"
});

const json = async (response) => {
  const text = await response.text();
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return {raw: text};
  }
};

const buildHttpError = (status, payload, context) => {
  const detail = payload?.error || payload?.raw || `HTTP ${status}`;
  const error = new Error(`${context}: ${detail}`);
  error.status = status;
  error.payload = payload;
  return error;
};

const withTimeoutSignal = (timeoutMs) => {
  const normalized = Number(timeoutMs);
  return Number.isFinite(normalized) && normalized > 0
    ? {signal: AbortSignal.timeout(normalized)}
    : {};
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isRetryableVaultError = (error) => {
  if (!(error instanceof Error)) {
    return false;
  }
  return /fetch failed|timed out|aborted|econnreset|socket/i.test(error.message || "");
};

const requestJson = async (
  baseUrl,
  headers,
  path,
  {
    method = "GET",
    body,
    allowStatuses = [],
    context = "Vault request failed",
    timeoutMs,
    retries = 1,
    retryDelayMs = 0,
    requestId
  } = {}
) => {
  const attempts = Number.isInteger(retries) ? Math.max(1, retries) : 1;
  const delayMs = Number.isInteger(retryDelayMs) ? Math.max(0, retryDelayMs) : 0;
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers: requestId ? {...headers, "X-Request-Id": requestId} : headers,
        body: body == null ? undefined : JSON.stringify(body),
        ...withTimeoutSignal(timeoutMs)
      });
      const payload = await json(response);
      if (!response.ok && !allowStatuses.includes(response.status)) {
        throw buildHttpError(response.status, payload, context);
      }
      return {
        status: response.status,
        payload
      };
    } catch (error) {
      lastError = error?.name === "AbortError" || error?.name === "TimeoutError"
        ? Object.assign(new Error(`Request timed out after ${timeoutMs}ms`, {cause: error}), {name: "TimeoutError"})
        : error;
      if (attempt >= attempts || !isRetryableVaultError(lastError)) {
        throw lastError;
      }
      await sleep(delayMs);
    }
  }

  throw lastError;
};

/**
 * Build Sage's Vault client facade for settings, sessions, requests, and user
 * mutations.
 *
 * @param {{vaultBaseUrl: string, serviceToken: string}} config
 * @returns {{
 *   getBootstrapStatus: (options?: {timeoutMs?: number, retries?: number, retryDelayMs?: number}) => Promise<any>,
 *   upsertDiscordUser: (payload: Record<string, unknown>, options?: {timeoutMs?: number, throwOnError?: boolean, retries?: number, retryDelayMs?: number}) => Promise<any>,
 *   updateDiscordUserProfile: (discordUserId: string, payload: {username?: string, avatarUrl?: string | null}, options?: {timeoutMs?: number, throwOnError?: boolean, retries?: number, retryDelayMs?: number}) => Promise<any>,
 *   getUserByDiscordId: (discordUserId: string, options?: {timeoutMs?: number, retries?: number, retryDelayMs?: number}) => Promise<any>,
 *   listUsers: () => Promise<any>,
 *   getAccessOverview: () => Promise<any>,
 *   listPermissionGroups: () => Promise<any>,
 *   createPermissionGroup: (payload: Record<string, unknown>) => Promise<any>,
 *   updatePermissionGroup: (groupId: string, payload: Record<string, unknown>) => Promise<any>,
 *   deletePermissionGroup: (groupId: string) => Promise<any>,
 *   assignUserGroups: (discordUserId: string, groupIds: string[]) => Promise<any>,
 *   createApiKey: (payload: Record<string, unknown>) => Promise<any>,
 *   listApiKeys: (filters?: Record<string, unknown>) => Promise<any>,
 *   getApiKey: (apiKeyId: string) => Promise<any>,
 *   updateApiKey: (apiKeyId: string, payload: Record<string, unknown>) => Promise<any>,
 *   revokeApiKey: (apiKeyId: string) => Promise<any>,
 *   resolveApiKey: (keyHash: string, options?: {timeoutMs?: number}) => Promise<any>,
 *   deleteUser: (discordUserId: string) => Promise<any>,
 *   createSession: (discordUserId: string, options?: {timeoutMs?: number}) => Promise<any>,
 *   clearSession: (token: string, options?: {timeoutMs?: number}) => Promise<any>,
 *   clearSessionsForUser: (discordUserId: string, options?: {timeoutMs?: number}) => Promise<any>,
 *   getSessionUser: (token: string, options?: {timeoutMs?: number}) => Promise<any>,
 *   listEvents: (filters?: Record<string, unknown>) => Promise<any>,
 *   appendEvent: (payload: Record<string, unknown>, options?: {timeoutMs?: number}) => Promise<any>,
 *   pruneEvents: (retentionDays?: number) => Promise<any>,
 *   listRequests: () => Promise<any>,
 *   getRequest: (id: string | number) => Promise<any>,
 *   getSetting: (key: string, options?: {timeoutMs?: number, retries?: number, retryDelayMs?: number, context?: string}) => Promise<any>,
 *   setSetting: (key: string, value: unknown) => Promise<any>,
 *   getDatabaseOverview: () => Promise<any>,
 *   getDatabaseTable: (tableName: string, filters?: Record<string, unknown>) => Promise<any>,
 *   updateDatabaseSetting: (key: string, value: unknown) => Promise<any>,
 *   getSecret: (key: string) => Promise<any>,
 *   setSecret: (key: string, value: unknown) => Promise<any>,
 *   createRequest: (payload: Record<string, unknown>) => Promise<any>,
 *   updateRequest: (id: string | number, payload: Record<string, unknown>) => Promise<any>,
 *   reviewRequest: (id: string | number, payload: Record<string, unknown>) => Promise<any>,
 *   getProgress: (discordUserId: string) => Promise<any>,
 *   upsertProgress: (payload: Record<string, unknown>) => Promise<any>
 *   deleteProgress: (payload: Record<string, unknown>) => Promise<any>
 *   listReaderTargets: (discordUserId: string, titleIds: string[]) => Promise<any>,
 * }}
 */
export const createVaultClient = (config) => {
  const baseUrl = config.vaultBaseUrl;
  const headers = withBearer(config.serviceToken);
  const authTimeoutMs = Number.isFinite(Number(config.vaultAuthTimeoutMs)) && Number(config.vaultAuthTimeoutMs) > 0
    ? Number(config.vaultAuthTimeoutMs)
    : 5000;

  return {
    async ravenIngest(method, path, body) {
      return requestJson(baseUrl, headers, `/api/service/raven-ingest${path}`, {
        method, body, timeoutMs: 20000, context: "Conversion storage request failed"
      });
    },
    async getBootstrapStatus({timeoutMs = authTimeoutMs, retries = 1, retryDelayMs = 0} = {}) {
      return (await requestJson(baseUrl, {}, "/api/public/bootstrap-status", {
        timeoutMs,
        retries,
        retryDelayMs,
        context: "Failed to load bootstrap status from Vault"
      })).payload;
    },
    async upsertDiscordUser(payload, {timeoutMs = authTimeoutMs, throwOnError = false, retries = 1, retryDelayMs = 0} = {}) {
      const response = await requestJson(baseUrl, headers, "/api/service/users/upsert-discord", {
        method: "POST",
        body: payload,
        timeoutMs,
        retries,
        retryDelayMs,
        allowStatuses: throwOnError ? [] : [400, 401, 403, 404, 409, 500, 502, 503, 504],
        context: "Failed to upsert Discord user in Vault"
      });
      return response.payload;
    },
    async updateDiscordUserProfile(discordUserId, payload, {timeoutMs = authTimeoutMs, throwOnError = false, retries = 1, retryDelayMs = 0} = {}) {
      const response = await requestJson(baseUrl, headers, `/api/service/users/${encodeURIComponent(discordUserId)}/profile`, {
        method: "PATCH",
        body: {
          username: payload?.username,
          avatarUrl: payload?.avatarUrl ?? null
        },
        timeoutMs,
        retries,
        retryDelayMs,
        allowStatuses: throwOnError ? [] : [400, 401, 403, 404, 409, 500, 502, 503, 504],
        context: "Failed to update Discord user profile in Vault"
      });
      return response.payload;
    },
    async getUserByDiscordId(discordUserId, {timeoutMs = authTimeoutMs, retries = 1, retryDelayMs = 0} = {}) {
      const {status, payload} = await requestJson(baseUrl, headers, `/api/service/users/by-discord/${encodeURIComponent(discordUserId)}`, {
        allowStatuses: [404],
        timeoutMs,
        retries,
        retryDelayMs,
        context: "Failed to load Discord user from Vault"
      });
      return status === 404 ? null : payload;
    },
    async listUsers() {
      const response = await fetch(`${baseUrl}/api/service/users`, {
        headers
      });
      return json(response);
    },
    async getAccessOverview() {
      return (await requestJson(baseUrl, headers, "/api/service/access", {
        context: "Failed to load access overview from Vault"
      })).payload;
    },
    async listPermissionGroups() {
      return (await requestJson(baseUrl, headers, "/api/service/permission-groups", {
        context: "Failed to list permission groups from Vault"
      })).payload;
    },
    async createPermissionGroup(payload) {
      return (await requestJson(baseUrl, headers, "/api/service/permission-groups", {
        method: "POST",
        body: payload,
        context: "Failed to create a permission group in Vault"
      })).payload;
    },
    async updatePermissionGroup(groupId, payload) {
      const {status, payload: responsePayload} = await requestJson(baseUrl, headers, `/api/service/permission-groups/${encodeURIComponent(groupId)}`, {
        method: "PATCH",
        body: payload,
        allowStatuses: [404],
        context: "Failed to update a permission group in Vault"
      });
      return status === 404 ? null : responsePayload;
    },
    async deletePermissionGroup(groupId) {
      const {status, payload} = await requestJson(baseUrl, headers, `/api/service/permission-groups/${encodeURIComponent(groupId)}`, {
        method: "DELETE",
        allowStatuses: [404],
        context: "Failed to delete a permission group in Vault"
      });
      return status === 404 ? null : payload;
    },
    async assignUserGroups(discordUserId, groupIds) {
      const {status, payload} = await requestJson(baseUrl, headers, `/api/service/users/${encodeURIComponent(discordUserId)}/groups`, {
        method: "PUT",
        body: {groupIds},
        allowStatuses: [404],
        context: "Failed to assign permission groups in Vault"
      });
      return status === 404 ? null : payload;
    },
    async createApiKey(payload) {
      return (await requestJson(baseUrl, headers, "/api/service/api-keys", {
        method: "POST",
        body: payload,
        context: "Failed to create an API key in Vault"
      })).payload;
    },
    async listApiKeys(filters = {}) {
      const params = new URLSearchParams();
      if (filters.kind) {
        params.set("kind", String(filters.kind));
      }
      if (filters.ownerDiscordUserId) {
        params.set("ownerDiscordUserId", String(filters.ownerDiscordUserId));
      }
      if (filters.includeRevoked === false) {
        params.set("includeRevoked", "false");
      }
      const suffix = params.toString() ? `?${params.toString()}` : "";
      return (await requestJson(baseUrl, headers, `/api/service/api-keys${suffix}`, {
        context: "Failed to list API keys from Vault"
      })).payload;
    },
    async getApiKey(apiKeyId) {
      const {status, payload} = await requestJson(baseUrl, headers, `/api/service/api-keys/${encodeURIComponent(apiKeyId)}`, {
        allowStatuses: [404],
        context: "Failed to load an API key from Vault"
      });
      return status === 404 ? null : payload;
    },
    async updateApiKey(apiKeyId, payload) {
      const {status, payload: responsePayload} = await requestJson(baseUrl, headers, `/api/service/api-keys/${encodeURIComponent(apiKeyId)}`, {
        method: "PATCH",
        body: payload,
        allowStatuses: [404],
        context: "Failed to update an API key in Vault"
      });
      return status === 404 ? null : responsePayload;
    },
    async revokeApiKey(apiKeyId) {
      const {status, payload} = await requestJson(baseUrl, headers, `/api/service/api-keys/${encodeURIComponent(apiKeyId)}`, {
        method: "DELETE",
        allowStatuses: [404],
        context: "Failed to revoke an API key in Vault"
      });
      return status === 404 ? null : payload;
    },
    async resolveApiKey(keyHash, {timeoutMs = authTimeoutMs} = {}) {
      const {status, payload} = await requestJson(baseUrl, headers, "/api/service/api-keys/resolve", {
        method: "POST",
        body: {keyHash},
        allowStatuses: [404],
        timeoutMs,
        context: "Failed to resolve an API key in Vault"
      });
      return status === 404 ? null : payload;
    },
    async deleteUser(discordUserId) {
      const {status, payload} = await requestJson(baseUrl, headers, `/api/service/users/${encodeURIComponent(discordUserId)}`, {
        method: "DELETE",
        allowStatuses: [404],
        context: "Failed to delete a user in Vault"
      });
      return status === 404 ? null : payload;
    },
    async createSession(discordUserId, {timeoutMs = authTimeoutMs} = {}) {
      return (await requestJson(baseUrl, headers, "/api/service/sessions", {
        method: "POST",
        body: {discordUserId},
        timeoutMs,
        context: "Failed to create a session in Vault"
      })).payload;
    },
    async clearSession(token, {timeoutMs = authTimeoutMs} = {}) {
      const {status, payload} = await requestJson(baseUrl, headers, `/api/service/sessions/${encodeURIComponent(token)}`, {
        method: "DELETE",
        allowStatuses: [404],
        timeoutMs,
        context: "Failed to clear a session in Vault"
      });
      return status === 404 ? null : payload;
    },
    async clearSessionsForUser(discordUserId, {timeoutMs = authTimeoutMs} = {}) {
      return (await requestJson(baseUrl, headers, `/api/service/sessions/user/${encodeURIComponent(discordUserId)}`, {
        method: "DELETE",
        timeoutMs,
        context: "Failed to clear user sessions in Vault"
      })).payload;
    },
    async getSessionUser(token, {timeoutMs = authTimeoutMs, requestId} = {}) {
      const {status, payload} = await lookupSession(attemptTimeoutMs => requestJson(baseUrl, headers, `/api/service/sessions/${encodeURIComponent(token)}`, {
        allowStatuses: [404],
        timeoutMs: attemptTimeoutMs,
        requestId,
        context: "Failed to load session user from Vault"
      }), Math.min(timeoutMs, 4000));
      return status === 404 ? null : payload;
    },
    async listEvents(filters = {}) {
      const searchParams = new URLSearchParams();
      const domains = Array.isArray(filters.domains) ? filters.domains : [];
      for (const domain of domains) {
        searchParams.append("domain", String(domain));
      }
      for (const [key, value] of Object.entries(filters)) {
        if (key === "domains") {
          continue;
        }
        if (value != null && value !== "") {
          searchParams.set(key, String(value));
        }
      }
      const suffix = searchParams.size ? `?${searchParams.toString()}` : "";
      return (await requestJson(baseUrl, headers, `/api/service/events${suffix}`, {
        context: "Failed to list durable events from Vault"
      })).payload;
    },
    async appendEvent(payload, {timeoutMs} = {}) {
      return (await requestJson(baseUrl, headers, "/api/service/events", {
        method: "POST",
        body: payload,
        timeoutMs,
        context: "Failed to append a durable event in Vault"
      })).payload;
    },
    async pruneEvents(retentionDays) {
      const suffix = retentionDays == null ? "" : `?retentionDays=${encodeURIComponent(retentionDays)}`;
      return (await requestJson(baseUrl, headers, `/api/service/events/prune${suffix}`, {
        method: "DELETE",
        context: "Failed to prune durable events in Vault"
      })).payload;
    },
    async listRequests() {
      return (await requestJson(baseUrl, headers, "/api/service/requests", {
        context: "Failed to list requests from Vault"
      })).payload;
    },
    async readerTracking(user,path,body,query={}) {
      const suffix=new URLSearchParams(Object.entries(query).filter(([,v])=>v!==undefined&&v!==null)).toString();
      return (await requestJson(baseUrl,headers,`/api/service/reader-tracking/${encodeURIComponent(user)}/${path}${suffix?`?${suffix}`:""}`,{
        ...(body===undefined?{}:{method:"POST",body}),context:"Failed to load reader tracking from Vault"
      })).payload;
    },
    async reconcileReaderLedger() {
      return (await requestJson(baseUrl,headers,"/api/service/reader-tracking/reconcile",{method:"POST",body:{},context:"Reader update reconciliation unavailable"})).payload;
    },
    async listAutoFollowRequests(query={}) {
      return (await requestJson(baseUrl,headers,`/api/service/reader-tracking/auto-follows?${new URLSearchParams(query)}`,{
        context:"Failed to load request follow intentions"
      })).payload;
    },
    async getRequest(id) {
      const {status, payload} = await requestJson(baseUrl, headers, `/api/service/requests/${encodeURIComponent(id)}`, {
        allowStatuses: [404],
        context: "Failed to load a request from Vault"
      });
      return status === 404 ? null : payload;
    },
    async getSetting(key, {
      timeoutMs,
      retries,
      retryDelayMs,
      context = "Failed to load a setting from Vault"
    } = {}) {
      return (await requestJson(baseUrl, headers, `/api/service/settings/${encodeURIComponent(key)}`, {
        timeoutMs,
        retries,
        retryDelayMs,
        context
      })).payload;
    },
    async commitPortalState(key, expectedRevision, value) {
      const {payload} = await requestJson(config.vaultBaseUrl, headers, `/api/service/portal-state/${encodeURIComponent(key)}`, {
        method: "POST", body: {expectedRevision, value}, context: "Discord state commit failed"
      });
      return payload;
    },
    async setSetting(key, value, options = {}) {
      return (await requestJson(baseUrl,headers,`/api/service/settings/${encodeURIComponent(key)}`,{
        method:"PUT",body:{value,...options},context:"Failed to save setting"
      })).payload;
    },
    async getDatabaseOverview() {
      return (await requestJson(baseUrl, headers, "/api/service/database/overview", {
        context: "Failed to load database overview from Vault"
      })).payload;
    },
    async getDatabaseTable(tableName, filters = {}) {
      const searchParams = new URLSearchParams();
      for (const [key, value] of Object.entries(filters)) {
        if (value != null && value !== "") {
          searchParams.set(key, String(value));
        }
      }
      const suffix = searchParams.size ? `?${searchParams.toString()}` : "";
      const {status, payload} = await requestJson(baseUrl, headers, `/api/service/database/tables/${encodeURIComponent(tableName)}${suffix}`, {
        allowStatuses: [404],
        context: "Failed to load a database table from Vault"
      });
      return status === 404 ? null : payload;
    },
    async updateDatabaseSetting(key, value) {
      return (await requestJson(baseUrl, headers, `/api/service/database/tables/settings/rows/${encodeURIComponent(key)}`, {
        method: "PUT",
        body: {value},
        context: "Failed to update a database setting in Vault"
      })).payload;
    },
    async getSecret(key) {
      const response = await fetch(`${baseUrl}/api/service/secrets/${encodeURIComponent(key)}`, {
        headers
      });
      return json(response);
    },
    async setSecret(key, value) {
      const response = await fetch(`${baseUrl}/api/service/secrets/${encodeURIComponent(key)}`, {
        method: "PUT",
        headers,
        body: JSON.stringify({value})
      });
      return json(response);
    },
    async createRequest(payload) {
      return (await requestJson(baseUrl, headers, "/api/service/requests", {
        method: "POST",
        body: payload,
        context: "Failed to create a request in Vault"
      })).payload;
    },
    async updateRequest(id, payload) {
      const {status, payload: responsePayload} = await requestJson(baseUrl, headers, `/api/service/requests/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: payload,
        allowStatuses: [404],
        context: "Failed to update a request in Vault"
      });
      return status === 404 ? null : responsePayload;
    },
    async reviewRequest(id, payload) {
      const {status, payload: responsePayload} = await requestJson(baseUrl, headers, `/api/service/requests/${encodeURIComponent(id)}/review`, {
        method: "POST",
        body: payload,
        allowStatuses: [404],
        context: "Failed to review a request in Vault"
      });
      return status === 404 ? null : responsePayload;
    },
    async getProgress(discordUserId, mediaId = "") {
      const response = await fetch(`${baseUrl}/api/service/progress/${encodeURIComponent(discordUserId)}${mediaId ? `?mediaId=${encodeURIComponent(mediaId)}` : ""}`, {
        headers
      });
      return json(response);
    },
    async upsertProgress(payload) {
      return (await requestJson(baseUrl,headers,"/api/service/progress",{method:"POST",body:payload,context:"Failed to save progress"})).payload;
    },
    async getReadingGeneration() {
      return (await requestJson(baseUrl,headers,"/api/service/reading-state/generation",{timeoutMs:2000})).payload.generation;
    },
    async profileActivity(user,days,page) {
      const query=new URLSearchParams({days:String(days??7),page:String(page??1)});
      return (await requestJson(baseUrl,headers,`/api/service/reading-state/activity/${encodeURIComponent(user)}?${query}`)).payload;
    },
    async getHomeReadingState(discordUserId) {
      return (await requestJson(baseUrl,headers,`/api/service/reading-state/home/${encodeURIComponent(discordUserId)}`)).payload;
    },
    async checkpointOwnedDownload(body) {
      return (await requestJson(baseUrl,headers,`/api/service/raven/owned-checkpoints/${encodeURIComponent(body.task.taskId)}`,{method:"PUT",body})).payload;
    },
    async previewReadingReset() {
      return (await requestJson(baseUrl,headers,"/api/service/reading-state/reset/preview")).payload;
    },
    async executeReadingReset(body) {
      return (await requestJson(baseUrl,headers,"/api/service/reading-state/reset",{method:"POST",body})).payload;
    },
    async deleteProgress(payload) {
      return (await requestJson(baseUrl, headers, "/api/service/progress/delete", {
        method: "POST",
        body: payload,
        context: "Failed to clear reader progress in Vault"
      })).payload;
    },
    async getReadState(discordUserId, mediaId = "") {
      const suffix = mediaId ? `?mediaId=${encodeURIComponent(mediaId)}` : "";
      return (await requestJson(baseUrl, headers, `/api/service/read-state/${encodeURIComponent(discordUserId)}${suffix}`, {
        context: "Failed to load user read state from Vault"
      })).payload;
    },
    async markTitleRead(payload) {
      return (await requestJson(baseUrl, headers, "/api/service/read-state/title/read", {
        method: "POST",
        body: payload,
        context: "Failed to mark the title read in Vault"
      })).payload;
    },
    async markTitleUnread(payload) {
      return (await requestJson(baseUrl, headers, "/api/service/read-state/title/unread", {
        method: "POST",
        body: payload,
        context: "Failed to mark the title unread in Vault"
      })).payload;
    },
    async markChapterRead(payload) {
      return (await requestJson(baseUrl, headers, "/api/service/read-state/chapter/read", {
        method: "POST",
        body: payload,
        context: "Failed to mark the chapter read in Vault"
      })).payload;
    },
    async markChapterUnread(payload) {
      return (await requestJson(baseUrl, headers, "/api/service/read-state/chapter/unread", {
        method: "POST",
        body: payload,
        context: "Failed to mark the chapter unread in Vault"
      })).payload;
    },
    async previewContentReset() {
      return (await requestJson(baseUrl, headers, "/api/service/content-reset/preview", {
        context: "Failed to preview the content reset in Vault"
      })).payload;
    },
    async executeContentReset() {
      return (await requestJson(baseUrl, headers, "/api/service/content-reset/execute", {
        method: "POST",
        body: {},
        context: "Failed to execute the content reset in Vault"
      })).payload;
    },
    async listRavenTitles() {
      const {payload} = await requestJson(baseUrl, headers, "/api/service/raven/titles", {
        context: "Failed to list Raven titles from Vault"
      });
      return payload;
    },
    async listRavenTitleCards(filters = {}) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(filters || {})) {
        if (value != null && String(value).trim()) {
          params.set(key, String(value));
        }
      }
      const {payload} = await requestJson(baseUrl, headers, `/api/service/raven/title-cards${params.size ? `?${params.toString()}` : ""}`, {
        context: "Failed to list Raven title cards from Vault"
      });
      return payload;
    },
    async previewRavenTitleDuplicates(filters = {}) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(filters || {})) {
        if (value != null && String(value).trim()) {
          params.set(key, String(value));
        }
      }
      const {payload} = await requestJson(baseUrl, headers, `/api/service/raven/title-duplicates${params.size ? `?${params.toString()}` : ""}`, {
        context: "Failed to preview Raven duplicate titles from Vault"
      });
      return payload;
    },
    async mergeRavenTitleDuplicates(payload = {}) {
      return (await requestJson(baseUrl, headers, "/api/service/raven/title-duplicates/merge", {
        method: "POST",
        body: payload,
        context: "Failed to merge Raven duplicate titles in Vault"
      })).payload;
    },
    async listReaderTargets(discordUserId, titleIds = []) {
      const params = new URLSearchParams();
      for (const titleId of Array.isArray(titleIds) ? titleIds : []) {
        if (titleId != null && String(titleId).trim()) {
          params.append("titleId", String(titleId));
        }
      }
      const {payload} = await requestJson(baseUrl, headers, `/api/service/reader-targets/${encodeURIComponent(discordUserId)}${params.size ? `?${params.toString()}` : ""}`, {
        context: "Failed to list reader targets from Vault"
      });
      return payload;
    },
    async getRavenTitle(titleId) {
      const {status, payload} = await requestJson(baseUrl, headers, `/api/service/raven/titles/${encodeURIComponent(titleId)}`, {
        allowStatuses: [404],
        context: "Failed to load a Raven title from Vault"
      });
      return status === 404 ? null : payload;
    },
    async getRavenCover(titleId) {
      const {status,payload}=await requestJson(baseUrl,headers,`/api/service/raven/titles/${encodeURIComponent(titleId)}/cover`,{allowStatuses:[404]});
      return status===404?null:payload;
    },
    async getRavenTitleSummary(titleId, filters = {}, options = {}) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(filters || {})) {
        if (value != null && String(value).trim()) {
          params.set(key, String(value));
        }
      }
      const {status, payload} = await requestJson(baseUrl, headers, `/api/service/raven/titles/${encodeURIComponent(titleId)}/summary${params.size ? `?${params.toString()}` : ""}`, {
        allowStatuses: [404],
        context: "Failed to load a Raven title summary from Vault",
        timeoutMs: options.timeoutMs
      });
      return status === 404 ? null : payload;
    },
    async listRavenTitleChapters(titleId, filters = {}) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(filters || {})) {
        if (value != null && String(value).trim()) {
          params.set(key, String(value));
        }
      }
      const {status, payload} = await requestJson(baseUrl, headers, `/api/service/raven/titles/${encodeURIComponent(titleId)}/chapters${params.size ? `?${params.toString()}` : ""}`, {
        allowStatuses: [404],
        context: "Failed to load Raven title chapters from Vault"
      });
      return status === 404 ? null : payload;
    },
    async upsertRavenTitle(titleId, payload) {
      return (await requestJson(baseUrl, headers, `/api/service/raven/titles/${encodeURIComponent(titleId)}`, {
        method: "PUT",
        body: payload,
        context: "Failed to upsert a Raven title in Vault"
      })).payload;
    },
    async replaceRavenChapters(titleId, chapters) {
      return (await requestJson(baseUrl, headers, `/api/service/raven/titles/${encodeURIComponent(titleId)}/chapters`, {
        method: "PUT",
        body: {chapters},
        context: "Failed to replace Raven chapters in Vault"
      })).payload;
    },
    async upsertRavenChapter(titleId, chapterId, chapter) {
      return (await requestJson(baseUrl, headers, `/api/service/raven/titles/${encodeURIComponent(titleId)}/chapters/${encodeURIComponent(chapterId)}`, {
        method: "PUT",
        body: {chapter},
        context: "Failed to upsert a Raven chapter in Vault"
      })).payload;
    },
    async listRavenDownloadTasks({taskId} = {}) {
      const suffix = taskId ? `?${new URLSearchParams({taskId})}` : "";
      return (await requestJson(baseUrl, headers, `/api/service/raven/download-tasks${suffix}`, {
        context: "Failed to list Raven download tasks from Vault"
      })).payload;
    },
    async upsertRavenDownloadTask(taskId, payload) {
      return (await requestJson(baseUrl, headers, `/api/service/raven/download-tasks/${encodeURIComponent(taskId)}`, {
        method: "PUT",
        body: payload,
        context: "Failed to upsert a Raven download task in Vault"
      })).payload;
    },
    async deleteRavenDownloadTask(taskId) {
      return (await requestJson(baseUrl, headers, `/api/service/raven/download-tasks/${encodeURIComponent(taskId)}`, {
        method: "DELETE",
        context: "Failed to delete a Raven download task in Vault"
      })).payload;
    },
    async getRavenMetadataMatch(titleId) {
      return (await requestJson(baseUrl, headers, `/api/service/raven/metadata-matches/${encodeURIComponent(titleId)}`, {
        context: "Failed to load a Raven metadata match from Vault"
      })).payload;
    },
    async setRavenMetadataMatch(titleId, payload) {
      return (await requestJson(baseUrl, headers, `/api/service/raven/metadata-matches/${encodeURIComponent(titleId)}`, {
        method: "PUT",
        body: payload,
        context: "Failed to store a Raven metadata match in Vault"
      })).payload;
    },
    async listJobs(filters = {}) {
      const searchParams = new URLSearchParams();
      for (const [key, value] of Object.entries(filters)) {
        if (value != null && value !== "") {
          searchParams.set(key, String(value));
        }
      }
      const suffix = searchParams.size ? `?${searchParams.toString()}` : "";
      return (await requestJson(baseUrl, headers, `/api/service/jobs${suffix}`, {
        context: "Failed to list broker jobs from Vault"
      })).payload;
    },
    async getJob(jobId) {
      const {status, payload} = await requestJson(baseUrl, headers, `/api/service/jobs/${encodeURIComponent(jobId)}`, {
        allowStatuses: [404],
        context: "Failed to load a broker job from Vault"
      });
      return status === 404 ? null : payload;
    },
    async upsertJob(jobId, payload) {
      return (await requestJson(baseUrl, headers, `/api/service/jobs/${encodeURIComponent(jobId)}`, {
        method: "PUT",
        body: payload,
        context: "Failed to upsert a broker job in Vault"
      })).payload;
    },
    async listJobTasks(jobId, filters = {}) {
      const searchParams = new URLSearchParams();
      for (const [key, value] of Object.entries(filters)) {
        if (value != null && value !== "") {
          searchParams.set(key, String(value));
        }
      }
      const suffix = searchParams.size ? `?${searchParams.toString()}` : "";
      return (await requestJson(baseUrl, headers, `/api/service/jobs/${encodeURIComponent(jobId)}/tasks${suffix}`, {
        context: "Failed to list broker job tasks from Vault"
      })).payload;
    },
    async upsertJobTask(jobId, taskId, payload) {
      return (await requestJson(baseUrl, headers, `/api/service/jobs/${encodeURIComponent(jobId)}/tasks/${encodeURIComponent(taskId)}`, {
        method: "PUT",
        body: payload,
        context: "Failed to upsert a broker job task in Vault"
      })).payload;
    },
    async getJobTask(jobId, taskId) {
      const {status, payload} = await requestJson(baseUrl, headers, `/api/service/jobs/${encodeURIComponent(jobId)}/tasks/${encodeURIComponent(taskId)}`, {
        allowStatuses: [404], context: "Failed to load a broker job task from Vault"
      });
      return status === 404 ? null : payload;
    }
  };
};


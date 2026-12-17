/** @file Brokered request status, exact reader links and durable Discord delivery. */
const normalizeString = (value, fallback = "") => {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || fallback;
};
const normalizeScalarString = (value, fallback = "") => {
  if (typeof value === "string") {
    const normalized = value.trim();
    return normalized || fallback;
  }
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
    const normalized = String(value).trim();
    return normalized || fallback;
  }
  return fallback;
};

const normalizeArray = (value) => Array.isArray(value) ? value : [];
const normalizeObject = (value, fallback = null) => value && typeof value === "object" && !Array.isArray(value) ? value : fallback;
const normalizeTypeSlug = (value, fallback = "manga") => {
  const normalized = normalizeString(value, fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  return normalized || fallback;
};

const REQUEST_NOTIFICATION_ACK_PREFIX = "portal.requestNotifications";
const readRequestNotificationState = async (vaultClient, requestId) =>
  normalizeObject((await vaultClient.getSetting(`${REQUEST_NOTIFICATION_ACK_PREFIX}.${requestId}`))?.value, {}) || {};

const writeRequestNotificationState = async (vaultClient, requestId, value) =>
  vaultClient.setSetting(`${REQUEST_NOTIFICATION_ACK_PREFIX}.${requestId}`, normalizeObject(value, {}) || {});

const normalizeRequestNotificationUserState = (value = {}) => Object.fromEntries(
  Object.entries(normalizeObject(value, {}) || {})
    .map(([key, entry]) => {
      const discordUserId = normalizeScalarString(key);
      const sentAt = normalizeString(
        typeof entry === "string" ? entry : entry?.sentAt,
        typeof entry === "object" ? normalizeString(entry?.at) : ""
      );
      return [discordUserId, sentAt];
    })
    .filter(([discordUserId, sentAt]) => discordUserId && sentAt)
);

const normalizeRequestNotificationState = (value = {}) => {
  const normalized = normalizeObject(value, {}) || {};
  return {
    approvedSentAt: normalizeString(
      normalized.approvedSentAt,
      normalizeString(normalized.approved?.sentAt)
    ),
    deniedSentAt: normalizeString(
      normalized.deniedSentAt,
      normalizeString(normalized.denied?.sentAt)
    ),
    completedSentAt: normalizeString(
      normalized.completedSentAt,
      normalizeString(
        normalized.completed?.sentAt,
        normalizeString(normalized.status) === "completed"
          ? normalizeString(normalized.sentAt)
          : ""
      )
    ),
    sourceFoundSentAt: normalizeString(
      normalized.sourceFoundSentAt,
      normalizeString(normalized["source-found"]?.sentAt)
    ),
    expiredSentAt: normalizeString(
      normalized.expiredSentAt,
      normalizeString(normalized.expired?.sentAt)
    ),
    blockedByUser: normalizeRequestNotificationUserState(
      normalized.blockedByUser || normalized.blocked?.users
    ),
    readyByUser: normalizeRequestNotificationUserState(
      normalized.readyByUser || normalized.ready?.users
    )
  };
};

const isRequestNotificationAcked = (state, decisionType, discordUserId = "") => {
  const normalized = normalizeRequestNotificationState(state);
  if (["blocked", "ready"].includes(normalizeString(decisionType).toLowerCase())) {
    const keyedState = normalizeString(decisionType).toLowerCase() === "blocked"
      ? normalized.blockedByUser
      : normalized.readyByUser;
    return Boolean(keyedState[normalizeScalarString(discordUserId)]);
  }
  if (decisionType === "source-found") {
    return Boolean(normalized.sourceFoundSentAt);
  }
  return Boolean(normalized[`${decisionType}SentAt`]);
};

const markRequestNotificationAcked = (state, decisionType, sentAt = new Date().toISOString(), discordUserId = "") => {
  const normalized = normalizeRequestNotificationState(state);
  const normalizedDecisionType = normalizeString(decisionType).toLowerCase();
  const normalizedSentAt = normalizeString(sentAt, new Date().toISOString());
  if (normalizedDecisionType === "blocked" && normalizeScalarString(discordUserId)) {
    return {
      ...normalized,
      blockedByUser: {
        ...normalized.blockedByUser,
        [normalizeScalarString(discordUserId)]: normalizedSentAt
      }
    };
  }
  if (normalizedDecisionType === "ready" && normalizeScalarString(discordUserId)) {
    return {
      ...normalized,
      readyByUser: {
        ...normalized.readyByUser,
        [normalizeScalarString(discordUserId)]: normalizedSentAt
      }
    };
  }
  if (normalizedDecisionType === "source-found") {
    return {
      ...normalized,
      sourceFoundSentAt: normalizedSentAt
    };
  }
  return {
    ...normalized,
    [`${normalizedDecisionType}SentAt`]: normalizedSentAt
  };
};

const buildRequestNotificationId = (requestId, decisionType, discordUserId = "") => {
  const normalizedRequestId = normalizeString(requestId);
  const normalizedDecisionType = normalizeString(decisionType, "completed");
  const normalizedDiscordUserId = normalizeScalarString(discordUserId);
  if (!normalizedRequestId) {
    return "";
  }
  if (["blocked", "ready"].includes(normalizedDecisionType) && normalizedDiscordUserId) {
    return `${normalizedRequestId}:${normalizedDecisionType}:${normalizedDiscordUserId}`;
  }
  return normalizedDecisionType === "completed"
    ? normalizedRequestId
    : `${normalizedRequestId}:${normalizedDecisionType}`;
};

const parseRequestNotificationId = (value) => {
  const normalized = normalizeString(value);
  const perUserMatch = normalized.match(/^(.*?):(blocked|ready):([^:]+)$/);
  if (perUserMatch) {
    return {
      requestId: normalizeString(perUserMatch[1]),
      decisionType: normalizeString(perUserMatch[2], "completed"),
      discordUserId: normalizeScalarString(perUserMatch[3])
    };
  }
  const match = normalized.match(/^(.*?):(approved|denied|completed|source-found|expired)$/);
  if (!match) {
    return {
      requestId: normalized,
      decisionType: "completed",
      discordUserId: ""
    };
  }
  return {
    requestId: normalizeString(match[1]),
    decisionType: normalizeString(match[2], "completed"),
    discordUserId: ""
  };
};


// Only old requests without a durable title ID need the filtered catalogue fallback.
const legacyCard = async (serviceJson, config, task, request) => {
  const name = normalizeString(task?.titleName || request.title);
  const type = normalizeTypeSlug(task?.libraryTypeSlug || request.requestType);
  const source = task?.titleUrl || request.details?.selectedDownload?.titleUrl;
  if (!name || !source) return null;
  const query = new URLSearchParams({view: "card", q: name, type, pageSize: "25"});
  const response = await serviceJson(config.ravenBaseUrl, "/v1/library?" + query);
  const cards = normalizeArray(response?.payload?.titles).filter(card =>
    normalizeTypeSlug(card.libraryTypeSlug || card.mediaType) === type);
  const exact = cards.filter(card => card.sourceUrl === source);
  if (exact.length) return exact.length === 1 ? exact[0] : null;
  if (response.payload?.nextCursor) return null;
  const named = cards.filter(card => !card.sourceUrl && card.title === name);
  return named.length === 1 ? named[0] : null;
};

const eventsFor = request => {
  const status = request.status, details = request.details || {};
  const owner = normalizeScalarString(request.requestedBy);
  const events = new Map();
  if (["queued", "downloading"].includes(status)) events.set(owner, "approved");
  if (["denied", "expired", "completed"].includes(status)) events.set(owner, status);
  if (status === "pending" && !details.selectedDownload?.titleUrl
    && details.sourceFoundOptions?.length && details.sourceFoundAt) events.set(owner, "source-found");
  if (["pending", "unavailable", "queued", "downloading", "failed", "completed"].includes(status)) {
    for (const entry of normalizeArray(details.waitlist)) {
      const user = normalizeScalarString(entry?.discordUserId);
      if (user && user !== owner) events.set(user, status === "completed" ? "ready" : "blocked");
    }
  }
  return events;
};

const completedTasks = async ({config, serviceJson, vaultClient}, pending) => {
  const tasks = new Map();
  const byRequest = new Map();
  const ids = [...new Set(pending.map(row => row.request.details?.taskId).filter(Boolean))];
  for (let i = 0; i < ids.length; i += 50) {
    const group = ids.slice(i, i + 50);
    const rows = await vaultClient.readerTracking(pending[0].user, "request-tasks", {ids: group}).catch(() => []);
    for (const row of rows) if (row.status === "completed" && row.titleId) tasks.set(row.taskId, row);
  }
  if (pending.some(({request}) => !request.details?.titleId && !tasks.has(request.details?.taskId))) {
    const response = await serviceJson(config.ravenBaseUrl, "/v1/downloads/tasks").catch(() => null);
    const rows = normalizeArray(response?.payload?.tasks || response?.payload)
      .filter(row => row.status === "completed").sort((a,b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    for (const row of rows) {
      if (!tasks.has(row.taskId)) tasks.set(row.taskId, row);
      if (!byRequest.has(String(row.requestId))) byRequest.set(String(row.requestId), row);
    }
  }
  return request => request.details?.taskId ? tasks.get(request.details.taskId) : byRequest.get(String(request.id));
};

/** Build only outstanding request events. Keep reader targets private to each recipient.
 * @param {object} dependencies Broker configuration, Vault and service client.
 * @returns {Promise<object[]>} Pending notifications.
 */
export const buildRequestNotifications = async dependencies => {
  const {config, vaultClient, serviceJson} = dependencies;
  const [users, requests] = await Promise.all([vaultClient.listUsers(), vaultClient.listRequests()]);
  const members = new Set(users.map(user => normalizeScalarString(user.discordUserId)));
  const fresh = [], uncertain = [];
  for (const request of requests.sort((a,b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))) {
    if (!members.has(normalizeScalarString(request.requestedBy))) continue;
    const events = eventsFor(request);
    if (!events.size) continue;
    const state = await readRequestNotificationState(vaultClient, request.id);
    for (const [user, event] of events) {
      const id = buildRequestNotificationId(String(request.id), event, user);
      if (Date.parse(state.deliveries?.[id]?.attemptedAt) > Date.now() - 15000) continue;
      if (!members.has(user) || isRequestNotificationAcked(state, event, user)
        || Date.parse(state.deliveries?.[id]?.retryAfter) > Date.now()) continue;
      const delivery = state.deliveries?.[id];
      if (delivery?.attemptedAt) {
        uncertain.push({request, user, event, id, checked: delivery.checkedAt || delivery.attemptedAt});
      } else if (fresh.length < 100) {
        fresh.push({request, user, event, id});
      }
    }
  }
  // Reserve a small rotating share for history lookups. Even a permanently
  // ambiguous send must not keep new cards or other receipts off the poll.
  const checks = uncertain.sort((a, b) => a.checked.localeCompare(b.checked)).slice(0, 5);
  const pending = [...fresh.slice(0, 100 - checks.length), ...checks];

  const ready = pending.filter(row => row.request.status === "completed");
  const taskFor = await completedTasks(dependencies, ready);
  const cards = new Map();
  const ids = [...new Set(ready.map(({request}) => taskFor(request)?.titleId || request.details?.titleId).filter(Boolean))];
  for (let i = 0; i < ids.length; i += 25) {
    const group = ids.slice(i, i + 25);
    const page = await vaultClient.listRavenTitleCards({ids: group.join(","), pageSize: group.length}).catch(() => null);
    if (!page) continue;
    for (const card of normalizeArray(page.titles)) cards.set(card.id, card);
    // Vault resolves aliases, so a returned ID may differ from the one saved on the task.
    for (const key of group.filter(key => !cards.has(key))) {
      const exact = group.length === 1 ? page : await vaultClient.listRavenTitleCards({ids: key, pageSize: 1}).catch(() => null);
      if (exact?.titles?.length === 1) cards.set(key, exact.titles[0]);
    }
  }

  const base = config.publicBaseUrl.replace(/\/+$/, "");
  const requestsUrl = base + "/myrequests";
  const result = [];
  for (const {request, user, event, id} of pending) {
    const details = request.details || {};
    const done = request.status === "completed";
    const task = done ? taskFor(request) : null;
    const key = done && (task?.titleId || details.titleId);
    const card = key ? cards.get(key) : done ? await legacyCard(serviceJson, config, task, request).catch(() => null) : null;
    const titleId = normalizeScalarString(card?.id || key || "");
    const libraryTypeSlug = normalizeTypeSlug(card?.libraryTypeSlug || task?.libraryTypeSlug
      || details.selectedDownload?.libraryTypeSlug || request.requestType, "");
    const titleUrl = titleId && libraryTypeSlug
      ? base + "/title/" + encodeURIComponent(libraryTypeSlug) + "/" + encodeURIComponent(titleId) : "";
    const count = Number(card?.ingestedChapterCount);
    const readable = card?.ingestStatus === "ready" && Number.isSafeInteger(count) && count > 0;
    const targets = readable ? await vaultClient.listReaderTargets(user, [titleId]).catch(() => null) : null;
    const target = targets?.[titleId];
    result.push({
      id, requestId: String(request.id), decisionType: event, discordUserId: user, status: request.status,
      titleName: card?.title || task?.titleName || details.selectedMetadata?.title || request.title,
      libraryTypeSlug, titleId, titleUrl, requestsUrl, linkUrl: titleUrl || requestsUrl,
      coverUrl: card?.coverUrl || task?.coverUrl || details.coverUrl || details.selectedMetadata?.coverUrl || details.selectedDownload?.coverUrl,
      moderatorNote: ["approved", "denied", "expired"].includes(event) ? normalizeString(request.moderatorComment) : "",
      readyChapterCount: readable ? count : null,
      readerTarget: target?.chapterId ? {kind: target.kind, chapterId: target.chapterId} : null,
      ...(event === "source-found" ? {sourceFoundOptions: details.sourceFoundOptions} : {})
    });
  }
  return result;
};

// The single Sage runtime serializes all recipients of the same request.
// Store the claim before Discord I/O. Unknown outcomes are reconciliation-only.
const locks = new Map();

/** Serialize a request DM claim, rejection or acknowledged receipt.
 * @param {object} vault Vault client.
 * @param {string} id Stable event identity.
 * @param {object} body Delivery phase and optional Discord receipt.
 * @returns {Promise<object>} Allowed next step.
 */
export const updateRequestDelivery = async (vault, id, body) => {
  const {requestId, decisionType, discordUserId} = parseRequestNotificationId(id);
  if (!/^\d+$/.test(requestId)) return {action: "invalid"};
  const run = async () => {
    const state = await readRequestNotificationState(vault, requestId);
    if (isRequestNotificationAcked(state, decisionType, discordUserId)) return {action: "acked"};
    const deliveries = {...state.deliveries};
    const previous = deliveries[id];
    const now = new Date().toISOString();
    if (body.phase === "ack") {
      const next = markRequestNotificationAcked(state, decisionType, now, discordUserId);
      deliveries[id] = {sentAt: now, messageId: normalizeString(body.messageId), channelId: normalizeString(body.channelId)};
      await writeRequestNotificationState(vault, requestId, {...state, ...next, deliveries});
      return {action: "acked"};
    }
    if (body.phase === "rejected") {
      if (!previous?.attemptedAt || body.attemptedAt !== previous.attemptedAt) return {action: "stale"};
      deliveries[id] = {retryAfter: new Date(Date.now() + (body.blocked ? 3600000 : 60000)).toISOString()};
      await writeRequestNotificationState(vault, requestId, {...state, deliveries});
      return {action: "deferred"};
    }
    if (body.phase !== "claim") return {action: "invalid"};
    const request = await vault.getRequest(requestId);
    const user = normalizeScalarString(body.discordUserId);
    if (!request || !user || eventsFor(request).get(user) !== decisionType
      || (discordUserId && user !== discordUserId) || Date.parse(previous?.retryAfter) > Date.now()) return {action: "stale"};
    if (previous?.attemptedAt) {
      deliveries[id] = {...previous, checkedAt: now, retryAfter: new Date(Date.now() + 60000).toISOString()};
      await writeRequestNotificationState(vault, requestId, {...state, deliveries});
      return {action: "reconcile", attemptedAt: previous.attemptedAt};
    }
    deliveries[id] = {attemptedAt: now};
    await writeRequestNotificationState(vault, requestId, {...state, deliveries});
    return {action: "send", attemptedAt: now};
  };
  const current = (locks.get(requestId) || Promise.resolve()).then(run, run);
  locks.set(requestId, current);
  try {return await current;} finally {if (locks.get(requestId) === current) locks.delete(requestId);}
};

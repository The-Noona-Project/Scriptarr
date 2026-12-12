/** @file Durable Discord downloadall deliveries and approval claims. */
import {createHash, randomUUID} from "node:crypto";

const text = (value) => typeof value === "string" ? value.trim() : "";
const array = (value) => Array.isArray(value) ? value : [];
const hash = (value) => createHash("sha256").update(value).digest("hex");
const DELIVERY_KIND = "portal-downloadall-delivery";
const PROMPT_KIND = "portal-downloadall-prompt";
const ACTION_KIND = "portal-downloadall-action";
const AMBIGUOUS_RETRY_MS = 120000;
const PROMPT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const fail = (status, message) => Object.assign(new Error(message), {status});
const checked = (response) => {
  if (!response?.ok) {
    throw fail(response?.status || 503, response?.payload?.error || "Downloadall service unavailable.");
  }
  return response.payload;
};

/** Validate an optional stable request identifier without silently changing it.
 * @param {unknown} value Caller request identifier.
 * @returns {string} A validation error, or an empty string.
 */
export const downloadAllRequestIdError = (value) => value == null || value === ""
  ? ""
  : typeof value !== "string" || !/^[a-zA-Z0-9:._-]{1,200}$/.test(value)
    ? "requestId must contain 1-200 letters, digits, colons, dots, underscores, or hyphens."
    : "";

const notificationFromJob = (job, tasks, publicBaseUrl) => {
  const plans = tasks.filter((task) => task.payload?.kind === "bulk-title-plan");
  tasks = tasks.filter((task) => task.taskKey === "bulk-batch");
  const status = text(job.status).toLowerCase();
  const heldContinuation = status === "running" && Object.keys(job.payload?.deferredTasks||{}).length > 0 && job.payload?.continuationEvent?.id;
  if ((! ["paused", "completed", "failed", "cancelled"].includes(status) && !(status === "running" && job.payload?.networkEvent?.kind === "resumed") && !heldContinuation) || !text(job.requestedBy)) return null;
  const completed = tasks.filter((task) => task.status === "completed").sort((a, b) => Number(b.sortOrder || 0) - Number(a.sortOrder || 0));
  const interrupted = status === "paused" && tasks.find((task) => ["paused", "running"].includes(task.status));
  const batch = interrupted || completed[0] || tasks.find((task) => !["completed", "failed", "cancelled"].includes(task.status)) || {};
  const runPayload = job.payload || {};
  const filters = {providerId: runPayload.providerId, type: runPayload.type, nsfw: runPayload.nsfw,
    titlegroup: runPayload.titlegroup, titlePrefix: runPayload.titlegroup, batchesPerApproval: runPayload.batchesPerApproval,
    ...(runPayload.titleLimit !== undefined ? {titleLimit: runPayload.titleLimit} : {})};
  const result = job.result || {};
  const approvalId = text(runPayload.approvalId);
  const batchId = text(batch.taskId) || status;
  const networkWaiting = status === "paused" && Boolean(runPayload.networkRecovery?.token);
  const requiresApproval = status === "paused" && !networkWaiting;
  const id = heldContinuation ? `downloadall:${job.jobId}:${runPayload.continuationEvent.id}:held-continue` : status === "running" ? `downloadall:${job.jobId}:${runPayload.networkEvent.id}:network-resumed` : `downloadall:${job.jobId}:${status === "paused" && approvalId ? approvalId : batchId}:${status}`;
  const batchesPerApproval = Number(filters.batchesPerApproval) || 1;
  const currentBatchLabel = text(batch.label) || [batch.payload?.titlePrefix, batch.payload?.type].filter(Boolean).join(" ");
  const counts = {completedBatches: completed.length, remainingBatches: Math.max(0, tasks.length - completed.length)};
  for (const field of ["selectedCount", "deferredByLimitCount", "queuedCount", "appendedCount", "completedTitleTaskCount", "failedTitleTaskCount", "staleTitleTaskCount", "skippedCompletedCount", "skippedCurrentCount",
    "skippedActiveCount", "skippedAdultContentCount", "skippedNoMetadataCount", "skippedAmbiguousMetadataCount", "invalidSourceCount", "skippedUnavailableCount", "runningTitleTaskCount", "queuedTitleTaskCount", "missingTitleTaskCount"]) counts[field] = Number(result[field]) || 0;
  const failedIds = new Set(tasks.flatMap((task) => [
    ...array(task.result?.failedTaskIds),
    ...Object.entries(task.result?.observedStatuses || {}).filter(([, state]) => state === "failed").map(([id]) => id)
  ]));
  const planById = new Map(plans.map((task) => [task.taskId, task]));
  const unresolvedIds = new Set([
    ...plans.filter((task) => task.result?.category === "unresolved").map((task) => task.taskId),
    ...tasks.flatMap((task) => array(task.result?.unresolvedPlanIds)).filter((id) => !planById.has(id) || planById.get(id).result?.category === "unresolved")
  ]);
  counts.deferredTitleTaskCount = Number(result.deferredTitleTaskCount ?? Object.keys(runPayload.deferredTasks||{}).length) || 0;
  counts.exhaustedTitleTaskCount = counts.failedTitleTaskCount;
  counts.failedTitleTaskCount = Math.max(counts.failedTitleTaskCount, failedIds.size);
  counts.unresolvedPlanCount = unresolvedIds.size || (!plans.length ? Number(result.failedCount) || 0 : 0);
  const pauseReason = status === "paused" ? [
    counts.unresolvedPlanCount ? `${counts.unresolvedPlanCount} title plan(s) could not be prepared` : "",
    counts.failedTitleTaskCount ? `${counts.failedTitleTaskCount} title task(s) failed` : "",
    counts.staleTitleTaskCount ? `${counts.staleTitleTaskCount} title task(s) stalled` : ""
  ].filter(Boolean).join("; ") : "";
  return {
    id, type: "downloadall", decisionType: status, discordUserId: text(job.requestedBy),
    titleName: "Scriptarr downloadall", status, runId: job.jobId, jobId: job.jobId,
    batchId, approvalId, requiresApproval, networkWaiting, batchesPerApproval, filters, counts, pauseReason,
    problems: array(result.completionProblems).slice(0, 10).map(problem => ({titleName: text(problem.titleName),
      chapterNumber: text(problem.chapterNumber), code: text(problem.code), message: text(problem.message).slice(0, 240),
      missingPageCount: Number(problem.missingPageCount) || 0})),
    summaryRevision: Number(runPayload.summaryRevision) || 0, summaryUpdatedAt: text(runPayload.summaryUpdatedAt),
    linkUrl: publicBaseUrl ? `${publicBaseUrl.replace(/\/+$/, "")}/admin/activity/queue` : "",
    message: networkWaiting ? "Waiting for protected internet connectivity. Downloads will resume automatically after two stable checks. Existing files and attempt allowances are preserved."
      : heldContinuation ? "Other approved titles are continuing. The held source failure remains failed and needs recovery; it is not counted as completed or skipped."
      : status === "running" ? "Protected connectivity recovered. Downloads resumed automatically with the same approval and attempt allowances."
      : status === "paused"
      ? pauseReason ? `Downloadall paused: ${pauseReason}.` : completed.length ? `Downloadall paused after ${completed.length} batch(es).` : "Downloadall paused before any batch completed."
      : `Downloadall ${status}. ${counts.completedTitleTaskCount} title task(s) completed.`,
    summary: {batchesPerApproval, completedBatches: completed.length, remainingBatches: counts.remainingBatches,
      completedTitles: counts.completedTitleTaskCount, queued: counts.queuedCount, appended: counts.appendedCount,
      selectedTitles: counts.selectedCount, deferredByLimit: counts.deferredByLimitCount,
      skippedCompleted: counts.skippedCompletedCount, skippedCurrent: counts.skippedCurrentCount,
      skippedActive: counts.skippedActiveCount, skippedAdultContent: counts.skippedAdultContentCount,
      skippedNoMetadata: counts.skippedNoMetadataCount, skippedAmbiguousMetadata: counts.skippedAmbiguousMetadataCount,
      invalidSource: counts.invalidSourceCount,
      failedTitles: counts.failedTitleTaskCount, exhaustedTitles: counts.exhaustedTitleTaskCount,
      unresolvedPlans: counts.unresolvedPlanCount, pauseReason, staleTitles: counts.staleTitleTaskCount, currentBatchLabel},
    currentBatch: {taskId: text(batch.taskId), status: text(batch.status), label: currentBatchLabel,
      type: text(batch.payload?.type), titlePrefix: text(batch.payload?.titlePrefix || batch.payload?.titlegroup)},
    completedAt: text(job.finishedAt) || text(job.updatedAt)
  };
};

/** Create a single-Sage serialized, Vault-backed downloadall broker.
 * Raven remains authoritative for durable approval-token consumption; the local
 * locks serialize claims in this Sage process, not across database writers.
 * @param {{vaultClient: object, config: object, serviceJson: Function, clock?: Function}} options Dependencies.
 * @returns {object} Downloadall delivery and action operations.
 */
export const createDownloadAllBroker = ({vaultClient, config, serviceJson, clock = Date.now}) => {
  const now = () => new Date(clock()).toISOString();
  const locks = new Map();
  const serial = async (key, work) => {
    const previous = locks.get(key) || Promise.resolve();
    const current = previous.catch(() => {}).then(work);
    locks.set(key, current);
    try { return await current; } finally { if (locks.get(key) === current) locks.delete(key); }
  };
  const deliveryId = (id) => `portal_downloadall_delivery_${hash(id)}`;
  const promptId = (id) => `portal_downloadall_prompt_${hash(id)}`;
  const actionId = (id) => `portal_downloadall_action_${hash(id)}`;
  const save = async (id, kind, payload, result, existing = null) => vaultClient.upsertJob(id, {
    ...(existing || {}), jobId: id, kind, ownerService: "scriptarr-sage",
    label: "Discord downloadall delivery", requestedBy: payload.ownerDiscordUserId || payload.requestedBy || "scriptarr-portal",
    status: result.phase === "acknowledged" || result.phase === "handled" ? "completed" : result.phase === "ambiguous" ? "blocked" : "running",
    payload, result, createdAt: existing?.createdAt || now(), updatedAt: now()
  });
  const readDelivery = (id) => vaultClient.getJob(deliveryId(id));
  const requireDelivery = async (id) => {
    const job = await readDelivery(id);
    if (!job) throw fail(404, "Downloadall delivery not found.");
    return job;
  };
  const buildNotifications = async () => {
    const jobs = await vaultClient.listJobs({ownerService: "scriptarr-raven", kind: "raven-bulk-downloadall"});
    const notifications = [];
    for (const job of array(jobs)) {
      if (!["paused", "completed", "failed", "cancelled"].includes(job.status)
        && !(job.status === "running" && (job.payload?.networkEvent?.kind === "resumed"
          || (Object.keys(job.payload?.deferredTasks || {}).length > 0 && job.payload?.continuationEvent?.id)))) continue;
      const notification = notificationFromJob(job, array(await vaultClient.listJobTasks(job.jobId)), text(config.publicBaseUrl));
      if (notification) notifications.push(notification);
    }
    return notifications;
  };
  const readCurrentNotification = async (id) => {
    const runId = text(id).split(":")[1];
    if (!id.startsWith("downloadall:") || !runId) throw fail(400, "A valid downloadall notification id is required.");
    const run = await vaultClient.getJob(runId);
    const notification = run && notificationFromJob(run, array(await vaultClient.listJobTasks(runId)), text(config.publicBaseUrl));
    if (!notification || notification.id !== id) throw fail(409, "This downloadall notification is no longer current.");
    return notification;
  };
  const callRaven = async (runId, action, body) => {
    try { return await serviceJson(config.ravenBaseUrl, `/v1/downloads/bulk-runs/${encodeURIComponent(runId)}${action ? `/${action}` : ""}`, action ? {method: "POST", body} : {}); }
    catch { return {ok: false, status: 503, payload: {error: "Downloadall service unavailable; retry the same action."}}; }
  };
  const deliverState = (job) => ({...job.result, notificationId: job.payload.notificationId, botIdentity: job.payload.botIdentity});
  return {
    async listNotifications() {
      const legacy = new Set(array((await vaultClient.getSetting("portal.downloadAllNotifications"))?.value));
      const current = await buildNotifications();
      const deliveries = array(await vaultClient.listJobs({ownerService: "scriptarr-sage", kind: DELIVERY_KIND}));
      const candidates = new Map();
      for (const delivery of deliveries) {
        if (["acknowledged", "ambiguous"].includes(delivery.result?.phase)) continue;
        const snapshot = delivery.payload.notification;
        if (snapshot) candidates.set(snapshot.id, snapshot);
      }
      for (const notification of current) candidates.set(notification.id, notification);
      const notifications = [];
      for (const notification of candidates.values()) {
        if (legacy.has(notification.id)) continue;
        const delivery = await readDelivery(notification.id);
        if (delivery?.result?.phase === "ambiguous") continue;
        if (delivery?.result?.phase === "acknowledged") {
          if (notification.status !== "paused" || !delivery.result.messageId
            || notification.summaryRevision <= (Number(delivery.result.deliveredSummaryRevision) || 0)) continue;
          notifications.push({...notification, refreshOnly: true, delivery: deliverState(delivery)});
          if (notifications.length === 50) break;
          continue;
        }
        notifications.push({...notification, delivery: delivery ? deliverState(delivery) : null});
        if (notifications.length === 50) break;
      }
      return {notifications, reconciliationRequired: deliveries.filter((job) => job.result?.phase === "ambiguous").length};
    },
    async beginDelivery(id, body = {}) {
      return serial(deliveryId(id), async () => {
        let job = await readDelivery(id);
        if (!job) {
          const notification = await readCurrentNotification(id);
          const botIdentity = text(body.botIdentity);
          if (!["appa", "noona"].includes(botIdentity)) throw fail(400, "A delivery bot identity is required.");
          job = await save(deliveryId(id), DELIVERY_KIND, {
            notificationId: id, runId: notification.runId, batchId: notification.batchId,
            approvalId: notification.approvalId, requiresApproval: notification.requiresApproval, status: notification.status,
            ownerDiscordUserId: notification.discordUserId, botIdentity, notification
          }, {phase: "sending", nonce: hash(id).slice(0, 24), sendStartedAt: new Date(clock()).toISOString()});
        }
        let stale = false;
        if (job.result.phase === "sending") {
          try { await readCurrentNotification(id); } catch (error) { if (error.status === 409) stale = true; else throw error; }
        }
        if (job.result.phase === "sending" && (stale || job.payload.botIdentity !== body.botIdentity || !Number.isFinite(Date.parse(job.result.sendStartedAt)) || clock() - Date.parse(job.result.sendStartedAt) >= AMBIGUOUS_RETRY_MS)) {
          job = await save(job.jobId, DELIVERY_KIND, job.payload, {...job.result, phase: "ambiguous", reason: "Delivery outcome needs reconciliation; automatic resend is disabled."}, job);
        }
        return {ok: true, delivery: deliverState(job)};
      });
    },
    async recordDelivery(id, body = {}) {
      return serial(deliveryId(id), async () => {
        const job = await requireDelivery(id);
        const messageId = text(body.messageId), channelId = text(body.channelId);
        if (!messageId || !channelId) throw fail(400, "The accepted Discord message and channel ids are required.");
        if (job.result.messageId && (job.result.messageId !== messageId || job.result.channelId !== channelId)) throw fail(409, "This notification already has a different Discord message.");
        const revision = Number(body.summaryRevision ?? 0);
        if (!Number.isSafeInteger(revision) || revision < 0) throw fail(400, "The sent summary revision must be a non-negative integer.");
        const saved = await save(job.jobId, DELIVERY_KIND, job.payload, {...job.result,
          sentSummaryRevision: job.result.sentSummaryRevision ?? revision,
          phase: job.result.phase === "acknowledged" ? "acknowledged" : "sent", messageId, channelId}, job);
        return {ok: true, delivery: deliverState(saved)};
      });
    },
    async registerPrompt(id, body = {}) {
      return serial(deliveryId(id), async () => {
        const delivery = await requireDelivery(id);
        if (!delivery.result.messageId || delivery.result.messageId !== text(body.messageId)) throw fail(409, "Record the accepted Discord message before its approval prompt.");
        if (delivery.payload.requiresApproval === false) throw fail(409, "This notification resumes automatically and has no approval prompt.");
        if (!delivery.payload.approvalId) throw fail(409, "This paused notification has no approval window; use the slash command.");
        const payload = {...delivery.payload, messageId: delivery.result.messageId, channelId: delivery.result.channelId};
        const promptJobId = promptId(payload.messageId);
        const existing = await vaultClient.getJob(promptJobId);
        if (existing && ["notificationId", "runId", "batchId", "approvalId", "status", "ownerDiscordUserId", "botIdentity", "messageId", "channelId"]
          .some((key) => existing.payload[key] !== payload[key])) throw fail(409, "This Discord message already identifies a different approval prompt.");
        const prompt = existing || await save(promptJobId, PROMPT_KIND, payload, {phase: "pending"});
        await save(delivery.jobId, DELIVERY_KIND, delivery.payload, {...delivery.result, promptReady: true}, delivery);
        return {ok: true, prompt: {status: prompt.result.phase, approvalId: payload.approvalId}};
      });
    },
    async refreshSummary(id, body = {}) {
      return serial(deliveryId(id), async () => {
        const job = await requireDelivery(id), notification = await readCurrentNotification(id);
        if (job.result.phase !== "acknowledged" || job.payload.botIdentity !== text(body.botIdentity)
          || job.result.messageId !== text(body.messageId) || job.result.channelId !== text(body.channelId)) {
          throw fail(409, "The summary edit must retain its accepted bot, channel and message identity.");
        }
        const revision = Number(body.summaryRevision);
        if (!Number.isSafeInteger(revision) || revision < 0 || revision > notification.summaryRevision) throw fail(409, "Unknown summary revision.");
        const deliveredSummaryRevision = Math.max(Number(job.result.deliveredSummaryRevision) || 0, revision);
        await save(job.jobId, DELIVERY_KIND, job.payload, {...job.result, deliveredSummaryRevision}, job);
        return {ok: true, deliveredSummaryRevision};
      });
    },
    async acknowledge(id) {
      return serial(deliveryId(id), async () => {
        const job = await requireDelivery(id);
        if (!job.result.messageId || (job.payload.status === "paused" && job.payload.requiresApproval !== false && job.payload.approvalId && !job.result.promptReady)) throw fail(409, "The Discord delivery and approval prompt must be recorded before acknowledgement.");
        await save(job.jobId, DELIVERY_KIND, job.payload, {...job.result, phase: "acknowledged",
          deliveredSummaryRevision: Math.max(Number(job.result.deliveredSummaryRevision) || 0,
            Number(job.result.sentSummaryRevision) || 0)}, job);
        return {ok: true, notificationId: id};
      });
    },
    async actOnRun(runId, action, body = {}) {
      const error = downloadAllRequestIdError(body.requestId);
      if (error) throw fail(400, error);
      const requestId = text(body.requestId) || `portal:legacy:${randomUUID()}`;
      return serial(actionId(requestId), async () => {
        let claim = await vaultClient.getJob(actionId(requestId));
        const ids=body.deferTaskIds;
        if(ids !== undefined && (!Array.isArray(ids) || ids.length>100 || ids.some(id=>typeof id!=="string"||!/^[A-Za-z0-9_-]{1,200}$/.test(id)))) throw fail(400,"Invalid deferTaskIds.");
        const options=ids?.length ? {deferTaskIds:[...new Set(ids)].sort(),deferReason:text(body.deferReason)} : {};
        if(options.deferTaskIds && (!options.deferReason || options.deferReason.length>500 || /[\x00-\x1f\x7f]/.test(options.deferReason))) throw fail(400,"A deferral reason of 1-500 characters is required.");
        if(!options.deferTaskIds && text(body.deferReason)) throw fail(400,"A deferral reason requires task IDs.");
        if(options.deferTaskIds && action!=="continue")throw fail(400,"Only continuation can defer titles.");
        const identity = {runId, action, requestedBy: text(body.requestedBy) || "scriptarr-portal", requestId};
        if(claim && text(body.approvalId) && claim.payload.approvalId!==text(body.approvalId))throw fail(409,"This request belongs to another approval window.");
        const optionIdentity=value=>JSON.stringify([array(value?.deferTaskIds),text(value?.deferReason)]);
        if(claim && optionIdentity(claim.payload.options)!==optionIdentity(options))throw fail(409,"This requestId already identifies different deferral options.");
        if (claim && Object.entries(identity).some(([key, value]) => claim.payload[key] !== value)) throw fail(409, "This requestId already identifies a different downloadall action.");
        if (!claim) {
          const status = checked(await callRaven(runId, ""));
          const approvalId = text(status?.approvalId);
          if(text(body.approvalId) && text(body.approvalId)!==approvalId)throw fail(409,"This approval window is no longer current.");
          if (!approvalId) throw fail(409, "This run has no current approval token.");
          claim = await save(actionId(requestId), ACTION_KIND, {...identity, options, approvalId}, {phase: "claimed"});
        }
        if (claim.result.response) return claim.result.response;
        const response = await callRaven(runId, action, {requestedBy: identity.requestedBy, requestId, approvalId: claim.payload.approvalId, ...(claim.payload.options||{})});
        if (response.ok || (response.status >= 400 && response.status < 500 && response.status !== 429)) await save(claim.jobId, ACTION_KIND, claim.payload, {phase: "handled", response}, claim);
        return response;
      });
    },
    async decide(body = {}) {
      const messageId = text(body.messageId), userId = text(body.userId);
      const action = body.emoji === "✅" ? "continue" : body.emoji === "❌" ? "cancel" : "";
      if (!messageId || !action) throw fail(400, "A message and supported decision reaction are required.");
      return serial(promptId(messageId), async () => {
        let prompt = await vaultClient.getJob(promptId(messageId));
        if (!prompt) throw fail(404, "Downloadall decision prompt not found.");
        if (prompt.payload.ownerDiscordUserId !== userId) throw fail(403, "Only the configured owner can decide this prompt.");
        if (prompt.result.action && prompt.result.action !== action) throw fail(409, "This approval window already has a different decision.");
        if (prompt.result.response) return prompt.result.response;
        const createdAt = Date.parse(prompt.createdAt);
        if (!prompt.result.action && (!Number.isFinite(createdAt) || clock() - createdAt >= PROMPT_TTL_MS)) throw fail(409, "This approval prompt expired; use the slash command.");
        const requestId = text(prompt.result.requestId) || `discord:decision:${hash(`${messageId}:${prompt.payload.approvalId}`)}`;
        if (!prompt.result.action) prompt = await save(prompt.jobId, PROMPT_KIND, prompt.payload, {phase: "claimed", action, requestId}, prompt);
        const response = await callRaven(prompt.payload.runId, action, {requestedBy: userId, approvalId: prompt.payload.approvalId, requestId});
        if (!response.ok) {
          if (response.status >= 400 && response.status < 500 && response.status !== 429) await save(prompt.jobId, PROMPT_KIND, prompt.payload, {...prompt.result, phase: "handled", response}, prompt);
          return response;
        }
        const result = {ok: true, status: 200, payload: {ok: true, status: action, runId: prompt.payload.runId, payload: response.payload,
          message: action === "continue" ? "Continuing the approved downloadall batch window." : "Cancelled the remaining downloadall batches."}};
        await save(prompt.jobId, PROMPT_KIND, prompt.payload, {...prompt.result, phase: "handled", response: result}, prompt);
        return result;
      });
    }
  };
};

/** Register only Portal-authenticated downloadall delivery and decision routes.
 * @param {object} app Express application.
 * @param {{broker: object, wrap: Function}} options Scoped broker and service-auth wrapper.
 * @returns {void} No return value.
 */
export const registerDownloadAllNotificationRoutes = (app, {broker, wrap}) => {
  const route = (method, path, work) => app[method](path, wrap(async (req, res) => {
    try {
      const result = await work(req);
      if (typeof result?.status === "number" && "payload" in result) res.status(result.status).json(result.payload);
      else res.json(result);
    } catch (error) { res.status(error.status || 503).json({error: error.message || "Downloadall operation unavailable."}); }
  }));
  route("get", "/api/internal/portal/notifications/downloadall", () => broker.listNotifications());
  for (const [suffix, operation] of [["begin", "beginDelivery"], ["delivery", "recordDelivery"], ["prompt", "registerPrompt"], ["ack", "acknowledge"], ["summary", "refreshSummary"]]) {
    route("post", `/api/internal/portal/notifications/downloadall/:notificationId/${suffix}`, (req) => broker[operation](text(req.params.notificationId), req.body || {}));
  }
  route("post", "/api/internal/portal/downloads/bulk-runs/decision", (req) => broker.decide(req.body || {}));
};

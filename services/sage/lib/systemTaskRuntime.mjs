/**
 * @file Allowlisted Sage system task scheduler and execution runtime.
 */

import {buildAdminQueuePayload} from "./buildAdminQueuePayload.mjs";
import {appendDurableEvent, buildServiceActor} from "./adminEvents.mjs";
import {createCommunityNews} from "./communityNews.mjs";
import {githubAnnouncementStatus, GITHUB_UPDATE_DIGEST_SETTING_KEY} from "./githubUpdateDigest.mjs";
import {defaultSystemTimezone, getNextCronRuns, normalizeCronSchedule, normalizeString, validateCronExpression} from "./systemCron.mjs";
import {buildSystemStatusPayload} from "./systemStatusRegistry.mjs";
import {runUnavailableRequestSweep} from "./unavailableRequestSweep.mjs";

const SETTINGS_KEY = "sage.systemTasks";
const OWNER_SERVICE = "scriptarr-sage";
const JOB_KIND = "system-task";
const RUN_INTERVAL_MS = 60 * 1000;
const STALE_QUEUE_THRESHOLD_MS = 2 * 60 * 60 * 1000;
const BULK_RUN_TERMINAL_STATUSES = new Set(["completed", "cancelled"]);

const normalizeArray = (value) => Array.isArray(value) ? value : [];
const normalizeObject = (value, fallback = {}) => value && typeof value === "object" && !Array.isArray(value) ? value : fallback;

const isStaleRavenTask = (task) => {
  const status = normalizeString(task?.status).toLowerCase();
  const stage = normalizeString(task?.details?.stage || task?.stage);
  const pipelinePhase = task?.pipeline?.phase || task?.details?.pipeline?.phase;
  const updated = Date.parse(normalizeString(task?.details?.actualProgressAt || task?.actualProgressAt || task?.updatedAt));
  return status === "failed"
    || (status === "running" && pipelinePhase !== "awaiting-conversion" && !["waiting-for-encoder", "waiting-for-worker"].includes(stage)
      && Number.isFinite(updated) && updated < Date.now() - STALE_QUEUE_THRESHOLD_MS);
};

const buildTitleRecoveryAction = (task) => {
  const status = normalizeString(task?.status).toLowerCase();
  const taskId = normalizeString(task?.taskId);
  const titleName = normalizeString(task?.titleName, "Untitled");
  const action = status === "running" ? "cancel" : status === "failed" ? "retry" : "remove-or-retry";
  return {
    type: "stale-title-task",
    taskId,
    titleName,
    status,
    adminPath: "/admin/activity/queue",
    action,
    message: `Open /admin/activity/queue and ${action} Raven task ${taskId || titleName}.`
  };
};

const bulkRunStatusNeedsInspection = (status) => !BULK_RUN_TERMINAL_STATUSES.has(normalizeString(status).toLowerCase());

const runStaleQueueCleanup = async ({config, vaultClient, serviceJson}) => {
  const result = await serviceJson(config.ravenBaseUrl, "/v1/downloads/tasks");
  if (!result.ok) {
    throw new Error(result.payload?.error || "Raven task scan failed.");
  }
  const tasks = normalizeArray(result.payload?.tasks);
  const historical = new Set(buildAdminQueuePayload(tasks.map((task) => ({...task, source: "raven"}))).historicalFailures.map((task) => task.taskId));
  const staleTitleTasks = tasks.filter((task) => !historical.has(task.taskId) && isStaleRavenTask(task));
  const titleRecoveryActions = staleTitleTasks.map(buildTitleRecoveryAction);
  const bulkRunRecoveryActions = [];
  const inspectedBulkRuns = [];
  let autoRecoveredBulkRuns = 0;

  const jobs = normalizeArray(await vaultClient.listJobs({
    ownerService: "scriptarr-raven",
    kind: "raven-bulk-downloadall"
  })).filter((job) => bulkRunStatusNeedsInspection(job?.status));

  for (const job of jobs) {
    const runId = normalizeString(job?.jobId);
    if (!runId) {
      continue;
    }
    const statusResult = await serviceJson(config.ravenBaseUrl, `/v1/downloads/bulk-runs/${encodeURIComponent(runId)}`);
    if (!statusResult.ok) {
      bulkRunRecoveryActions.push({
        type: "inspect-bulk-run-failed",
        runId,
        adminPath: "/admin/system/tasks",
        message: `Raven could not inspect bulk run ${runId}: ${statusResult.payload?.error || statusResult.status || "unknown error"}.`
      });
      continue;
    }

    const payload = normalizeObject(statusResult.payload, {});
    const status = normalizeString(payload.status).toLowerCase();
    const active = payload.active === true;
    const summary = normalizeObject(payload.summary, {});
    const ravenActions = normalizeArray(summary.recoveryActions);
    inspectedBulkRuns.push({
      runId,
      status,
      active,
      staleTitleTaskCount: Number.parseInt(String(summary.staleTitleTaskCount || 0), 10) || 0
    });

    if (status === "running" && !active) {
      const continueResult = await serviceJson(config.ravenBaseUrl, `/v1/downloads/bulk-runs/${encodeURIComponent(runId)}/continue`, {
        method: "POST",
        body: {requestedBy: OWNER_SERVICE}
      });
      if (continueResult.ok) {
        autoRecoveredBulkRuns += 1;
      } else {
        bulkRunRecoveryActions.push({
          type: "continue-detached-bulk-run",
          runId,
          adminPath: "/admin/system/tasks",
          portalCommand: `/downloadall continue runid:${runId}`,
          message: `Bulk run ${runId} is running without an active Raven worker. Use /downloadall continue runid:${runId} or rerun stale-queue-cleanup.`
        });
      }
    }

    for (const action of ravenActions) {
      bulkRunRecoveryActions.push({
        ...normalizeObject(action, {}),
        runId: normalizeString(action?.runId, runId),
        adminPath: normalizeString(action?.adminPath, "/admin/activity/queue")
      });
    }

    if (status === "paused" && ravenActions.length === 0 && (Number.parseInt(String(summary.staleTitleTaskCount || 0), 10) || 0) > 0) {
      bulkRunRecoveryActions.push({
        type: "continue-stale-bulk-run",
        runId,
        adminPath: "/admin/activity/queue",
        portalCommand: `/downloadall continue runid:${runId}`,
        message: `Bulk run ${runId} is paused after stale title-task cleanup. Continue it with /downloadall continue runid:${runId} or the owner DM check reaction.`
      });
    }
  }

  const recoveryCount = titleRecoveryActions.length + bulkRunRecoveryActions.length;
  const message = recoveryCount > 0 && autoRecoveredBulkRuns > 0
    ? `Reattached ${autoRecoveredBulkRuns} Raven bulk run(s) and found ${recoveryCount} recovery action(s).`
    : recoveryCount > 0
      ? `Found ${recoveryCount} Raven recovery action(s). Open /admin/activity/queue or use the listed downloadall command.`
      : autoRecoveredBulkRuns > 0
        ? `Reattached ${autoRecoveredBulkRuns} detached Raven bulk run(s).`
        : "No stale Raven queue work or stalled bulk runs found.";

  return {
    message,
    taskCount: tasks.length,
    staleTitleTaskCount: staleTitleTasks.length,
    recoveryCount,
    autoRecoveredBulkRuns,
    inspectedBulkRuns,
    titleRecoveryActions,
    bulkRunRecoveryActions
  };
};

const DEFAULT_TASKS = Object.freeze([
  {
    taskId: "health-status-snapshot",
    label: "Health/status snapshot",
    description: "Probe GET/read endpoints and write a durable system event summary.",
    cronExpression: "*/15 * * * *",
    enabled: true
  },
  {
    taskId: "community-news",
    label: "Community announcements",
    description: "Check verified deployments for community news.",
    cronExpression: "0 */6 * * *",
    timezone: "America/Los_Angeles",
    enabled: true
  },
  {
    taskId: "update-check",
    label: "Update check",
    description: "Ask Warden to refresh managed image update availability.",
    cronExpression: "0 */6 * * *",
    enabled: true
  },
  {
    taskId: "event-retention-prune",
    label: "Event retention prune",
    description: "Prune durable events older than the configured Vault retention window.",
    cronExpression: "15 3 * * *",
    enabled: true
  },
  {
    taskId: "unavailable-request-sweep",
    label: "Unavailable request sweep",
    description: "Re-check metadata-only unavailable requests for newly available sources.",
    cronExpression: "0 */4 * * *",
    enabled: true
  },
  {
    taskId: "metadata-gap-scan",
    label: "Metadata-gap scan",
    description: "Scan imported titles for missing provider match, summary, cover, or tags.",
    cronExpression: "30 2 * * *",
    enabled: true
  },
  {
    taskId: "stale-queue-cleanup",
    label: "Stale queue cleanup",
    description: "Inspect Raven queue state for failed or stale title work needing recovery.",
    cronExpression: "*/30 * * * *",
    enabled: true
  }
]);

/**
 * Create the task runtime used by Sage and Moon admin.
 *
 * @param {{
 *   config: Record<string, unknown>,
 *   vaultClient: ReturnType<import("./vaultClient.mjs").createVaultClient>,
 *   serviceJson: Function,
 *   logger?: {info?: Function, warn?: Function, error?: Function},
 *   readRequestWorkflowSettings: () => Promise<Record<string, unknown>>,
 *   githubUpdateDigest?: {checkForNewCommits: () => Promise<Record<string, unknown>>}
 * }} options
 * @returns {Record<string, Function>}
 */
export const createSystemTaskRuntime = ({
  config,
  vaultClient,
  serviceJson,
  logger,
  readRequestWorkflowSettings,
  githubUpdateDigest = createCommunityNews({config, vaultClient, serviceJson, logger})
}) => {
  const runningTaskIds = new Set();
  let timer = null;

  const taskById = new Map(DEFAULT_TASKS.map((task) => [task.taskId, task]));

  const readStoredSettings = async () => {
    const record = await vaultClient.getSetting(SETTINGS_KEY);
    return normalizeObject(record?.value, {});
  };

  const writeStoredSettings = async (next) => vaultClient.setSetting(SETTINGS_KEY, {
    key: SETTINGS_KEY,
    ...next
  });

  const readSchedules = async () => {
    const stored = await readStoredSettings();
    const tasks = normalizeObject(stored.tasks, {});
    const timezone = normalizeString(stored.timezone, defaultSystemTimezone());
    return {
      timezone,
      tasks: Object.fromEntries(DEFAULT_TASKS.map((definition) => {
        const configured = normalizeObject(tasks[definition.taskId], {});
        return [definition.taskId, {
          ...definition,
          ...configured,
          timezone: normalizeString(configured.timezone, definition.timezone || timezone)
        }];
      }))
    };
  };

  const listTaskRuns = async (taskId) => {
    const jobs = normalizeArray(await vaultClient.listJobs({
      ownerService: OWNER_SERVICE,
      kind: JOB_KIND
    }));
    return jobs
      .filter((job) => normalizeString(job.payload?.taskId) === taskId)
      .sort((left, right) => Date.parse(right.createdAt || right.updatedAt || "") - Date.parse(left.createdAt || left.updatedAt || ""))
      .slice(0, 8);
  };

  const decorateTask = async (definition) => {
    const schedule = normalizeCronSchedule(definition, definition);
    const runs = await listTaskRuns(definition.taskId);
    const lastRun = runs[0] || null;
    const announcement = definition.taskId === "community-news"
      ? githubAnnouncementStatus((await vaultClient.getSetting(GITHUB_UPDATE_DIGEST_SETTING_KEY))?.value || {}) : null;
    return {
      taskId: definition.taskId,
      label: definition.label,
      description: definition.description + (announcement?.reason
        ? " Announcement blocked: " + announcement.reason + ". " + (announcement.nextRetryAt ? "Next retry " + announcement.nextRetryAt : "Review required.")
        : announcement ? " Status: " + announcement.status + "." : "") + (announcement?.staffDelivery ? " Staff alert: " + announcement.staffDelivery : ""),
      ...(announcement ? {announcement} : {}),
      enabled: schedule.enabled,
      cronExpression: schedule.cronExpression,
      timezone: schedule.timezone,
      valid: schedule.valid,
      error: schedule.error,
      nextRuns: schedule.nextRuns,
      running: runningTaskIds.has(definition.taskId),
      lastRun,
      recentRuns: runs
    };
  };

  const getTaskPayload = async () => {
    const schedules = await readSchedules();
    const tasks = await Promise.all(Object.values(schedules.tasks).map(decorateTask));
    return {
      generatedAt: new Date().toISOString(),
      timezone: schedules.timezone,
      tasks
    };
  };

  const persistTaskSchedule = async (taskId, patch) => {
    const definition = taskById.get(taskId);
    if (!definition) {
      const error = new Error("Unknown system task.");
      error.status = 404;
      throw error;
    }
    const schedules = await readSchedules();
    const current = normalizeObject(schedules.tasks[taskId], definition);
    const next = {
      ...current,
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
      cronExpression: normalizeString(patch.cronExpression, current.cronExpression),
      timezone: normalizeString(patch.timezone, current.timezone)
    };
    const validation = validateCronExpression(next.cronExpression);
    if (!validation.valid) {
      const error = new Error(validation.error);
      error.status = 400;
      throw error;
    }
    await writeStoredSettings({
      timezone: schedules.timezone,
      tasks: {
        ...schedules.tasks,
        [taskId]: next
      }
    });
    return decorateTask(next);
  };

  const previewTaskSchedule = async (taskId, patch = {}) => {
    const definition = taskById.get(taskId);
    if (!definition) {
      const error = new Error("Unknown system task.");
      error.status = 404;
      throw error;
    }
    const schedules = await readSchedules();
    const current = normalizeObject(schedules.tasks[taskId], definition);
    const cronExpression = normalizeString(patch.cronExpression, current.cronExpression);
    const timezone = normalizeString(patch.timezone, current.timezone);
    const validation = validateCronExpression(cronExpression);
    return {
      taskId,
      valid: validation.valid,
      error: validation.error,
      timezone,
      cronExpression,
      nextRuns: validation.valid ? getNextCronRuns(cronExpression, {timezone, count: 8}) : []
    };
  };

  const executeTaskWork = async (taskId, {summaryRetry = false, scheduledAt} = {}) => {
    switch (taskId) {
      case "health-status-snapshot": {
        const status = await buildSystemStatusPayload({config, serviceJson, includeChecks: true});
        return {summary: status.summary};
      }
      case "update-check": {
        const result = await serviceJson(config.wardenBaseUrl, "/api/updates/check", {method: "POST", body: {services: []}});
        if (!result.ok) {
          throw new Error(result.payload?.error || "Warden update check failed.");
        }
        return result.payload;
      }
      case "community-news": {
        const digest = await (summaryRetry ? githubUpdateDigest.retryPendingSummary() : githubUpdateDigest.checkForNewCommits({scheduledAt}));
        if (["pending-summary", "blocked"].includes(digest.status)) {
          const error = new Error("Community announcement is blocked. See Community announcements for retry details.");
          error.result = {githubUpdateDigest: digest};
          throw error;
        }
        return {
          githubUpdateDigest: digest,
          message: digest.message
        };
      }
      case "event-retention-prune":
        return vaultClient.pruneEvents(180);
      case "unavailable-request-sweep":
        return runUnavailableRequestSweep({
          config,
          vaultClient,
          serviceJson,
          logger,
          readRequestWorkflowSettings
        });
      case "metadata-gap-scan": {
        const result = await serviceJson(config.ravenBaseUrl, "/v1/library?view=card&pageSize=100");
        if (!result.ok) {
          throw new Error(result.payload?.error || "Raven library scan failed.");
        }
        const titles = normalizeArray(result.payload?.titles);
        const missing = titles.filter((title) =>
          !normalizeString(title.metadataProvider)
          || !normalizeString(title.metadataMatchedAt)
          || !normalizeString(title.summary)
          || !normalizeString(title.coverUrl)
          || !normalizeArray(title.tags).length
        );
        return {titleCount: titles.length, gapCount: missing.length};
      }
      case "stale-queue-cleanup": {
        return runStaleQueueCleanup({config, vaultClient, serviceJson});
      }
      default:
        throw new Error("Unknown system task.");
    }
  };

  const runTask = async (taskId, {manual = false, actor = null, summaryRetry = false, scheduledAt} = {}) => {
    const definition = taskById.get(taskId);
    if (!definition) {
      const error = new Error("Unknown system task.");
      error.status = 404;
      throw error;
    }
    if (runningTaskIds.has(taskId)) {
      const error = new Error("This task is already running.");
      error.status = 409;
      throw error;
    }

    const jobId = `${JOB_KIND}-${taskId}-${Date.now()}`;
    const startedAt = new Date().toISOString();
    runningTaskIds.add(taskId);
    try {
      await vaultClient.upsertJob(jobId, {
        ownerService: OWNER_SERVICE,
        kind: JOB_KIND,
        label: definition.label,
        status: "running",
        percent: 5,
        message: manual ? "Manual task run started." : "Scheduled task run started.",
        requestedBy: actor?.actorId || "scriptarr-sage",
        payload: {
          taskId,
          manual
        },
        createdAt: startedAt,
        updatedAt: startedAt
      });
      await vaultClient.upsertJobTask(jobId, taskId, {
        label: definition.label,
        status: "running",
        percent: 5,
        message: "Running task action.",
        sortOrder: 0
      });

      const result = await executeTaskWork(taskId, {summaryRetry, scheduledAt});
      const completedAt = new Date().toISOString();
      const completedMessage = normalizeString(result?.message, "Task completed.");
      await vaultClient.upsertJobTask(jobId, taskId, {
        label: definition.label,
        status: "completed",
        percent: 100,
        message: completedMessage,
        result,
        sortOrder: 0,
        updatedAt: completedAt
      });
      const job = await vaultClient.upsertJob(jobId, {
        ownerService: OWNER_SERVICE,
        kind: JOB_KIND,
        label: definition.label,
        status: "completed",
        percent: 100,
        message: completedMessage,
        requestedBy: actor?.actorId || "scriptarr-sage",
        payload: {
          taskId,
          manual
        },
        result,
        updatedAt: completedAt
      });
      await appendDurableEvent(vaultClient, {
        ...(actor || buildServiceActor(OWNER_SERVICE, "Scriptarr Sage")),
        domain: "system",
        eventType: "system-task-completed",
        severity: "info",
        targetType: "task",
        targetId: taskId,
        message: `${definition.label} completed.`,
        metadata: {
          jobId,
          manual,
          result
        }
      }, logger);
      return job;
    } catch (error) {
      const failedAt = new Date().toISOString();
      const message = error instanceof Error ? error.message : String(error);
      await vaultClient.upsertJobTask(jobId, taskId, {
        label: definition.label,
        status: "failed",
        percent: 100,
        message,
        ...(error.result ? {result: error.result} : {}),
        sortOrder: 0,
        updatedAt: failedAt
      });
      const job = await vaultClient.upsertJob(jobId, {
        ownerService: OWNER_SERVICE,
        kind: JOB_KIND,
        label: definition.label,
        status: "failed",
        percent: 100,
        message,
        ...(error.result ? {result: error.result} : {}),
        requestedBy: actor?.actorId || "scriptarr-sage",
        payload: {
          taskId,
          manual
        },
        updatedAt: failedAt
      });
      await appendDurableEvent(vaultClient, {
        ...(actor || buildServiceActor(OWNER_SERVICE, "Scriptarr Sage")),
        domain: "system",
        eventType: "system-task-failed",
        severity: "warning",
        targetType: "task",
        targetId: taskId,
        message: `${definition.label} failed: ${message}`,
        metadata: {
          jobId,
          manual
        }
      }, logger);
      return job;
    } finally {
      runningTaskIds.delete(taskId);
    }
  };

  const markScheduled = async (taskId, scheduledAt) => {
    const schedules = await readSchedules();
    const current = normalizeObject(schedules.tasks[taskId], taskById.get(taskId));
    await writeStoredSettings({
      timezone: schedules.timezone,
      tasks: {
        ...schedules.tasks,
        [taskId]: {
          ...current,
          lastScheduledAt: scheduledAt
        }
      }
    });
  };

  const initialNewsWindow = new Date(Date.now() - 120000).toISOString();
  let newsCron;
  const runDueTasks = async () => {
    const schedules = await readSchedules();
    const now = new Date();
    // A failed or slow host check cannot prevent discovery, even after a missed cron window.
    const newsTask = schedules.tasks["community-news"];
    if (newsTask.enabled && !runningTaskIds.has("community-news")) {
      try {
        const state = (await vaultClient.getSetting(GITHUB_UPDATE_DIGEST_SETTING_KEY))?.value || {};
        const from = state.news?.window || newsTask.lastScheduledAt || state.lastCheckedAt || initialNewsWindow;
        const key = [from, newsTask.cronExpression, newsTask.timezone].join("/");
        if (newsCron?.key !== key) newsCron = {key, next: getNextCronRuns(newsTask.cronExpression,
          {timezone: newsTask.timezone, from, count: 1})[0]};
        const retry = githubAnnouncementStatus(state, now.getTime()).retryDue;
        const due = Date.parse(newsCron.next) <= now.getTime() && !(Date.parse(state.news?.lease?.until) > now.getTime());
        if (due || retry) {
          void runTask("community-news", {summaryRetry: !due, scheduledAt: due ? new Date(Math.floor(now.getTime() / 60000) * 60000).toISOString() : undefined})
            .catch(() => logger?.warn?.("Community announcement job persistence failed."));
        }
      } catch {logger?.warn?.("Community announcement schedule unavailable.");}
    }
    for (const task of Object.values(schedules.tasks)) {
      if (task.taskId === "community-news") continue;
      if (!task.enabled || runningTaskIds.has(task.taskId)) {
        continue;
      }
      const validation = validateCronExpression(task.cronExpression);
      if (!validation.valid) {
        continue;
      }
      const dueRuns = getNextCronRuns(task.cronExpression, {
        timezone: task.timezone,
        from: new Date(now.getTime() - 2 * 60 * 1000),
        count: 3
      }).filter((runAt) => Date.parse(runAt) <= now.getTime());
      const latestDue = dueRuns[dueRuns.length - 1];
      if (!latestDue || latestDue === task.lastScheduledAt) {
        continue;
      }
      await markScheduled(task.taskId, latestDue);
      void runTask(task.taskId, {manual: false}).catch((error) => {
        logger?.warn?.("Scheduled system task failed before job persistence.", {
          taskId: task.taskId,
          error
        });
      });
    }
  };

  const start = () => {
    if (timer) {
      return;
    }
    timer = setInterval(() => {
      void runDueTasks().catch((error) => {
        logger?.warn?.("System task scheduler tick failed.", {error});
      });
    }, RUN_INTERVAL_MS);
    timer.unref?.();
  };

  const stop = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  return {
    getTaskPayload,
    persistTaskSchedule,
    previewTaskSchedule,
    runDueTasks,
    runTask,
    start,
    stop
  };
};

export default {
  createSystemTaskRuntime
};

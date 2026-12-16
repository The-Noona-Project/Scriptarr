import test from "node:test";
import assert from "node:assert/strict";
import {createSystemTaskRuntime} from "../lib/systemTaskRuntime.mjs";

const createFakeVault = () => {
  const settings = new Map();
  const jobs = new Map();
  const tasks = new Map();
  return {
    async getSetting(key) {
      return {key, value: settings.get(key) || null};
    },
    async setSetting(key, value) {
      settings.set(key, value);
      return {key, value};
    },
    async listJobs(filters = {}) {
      return Array.from(jobs.values()).filter((job) =>
        (!filters.ownerService || job.ownerService === filters.ownerService)
        && (!filters.kind || job.kind === filters.kind)
        && (!filters.status || job.status === filters.status)
      );
    },
    async upsertJob(jobId, payload) {
      const next = {
        ...(jobs.get(jobId) || {}),
        ...payload,
        jobId,
        createdAt: payload.createdAt || jobs.get(jobId)?.createdAt || new Date().toISOString(),
        updatedAt: payload.updatedAt || new Date().toISOString()
      };
      jobs.set(jobId, next);
      return next;
    },
    async listJobTasks(jobId) {
      return Array.from(tasks.values()).filter((task) => task.jobId === jobId);
    },
    async upsertJobTask(jobId, taskId, payload) {
      const key = `${jobId}:${taskId}`;
      const next = {
        ...(tasks.get(key) || {}),
        ...payload,
        jobId,
        taskId,
        updatedAt: payload.updatedAt || new Date().toISOString()
      };
      tasks.set(key, next);
      return next;
    },
    async pruneEvents() {
      return {deletedCount: 0};
    },
    async appendEvent(payload) {
      return payload;
    }
  };
};

test("announcement retries run independently of image cron and expose blocked state in read-only admin status", async () => {
  const vaultClient = createFakeVault();
  await vaultClient.setSetting("portal.githubUpdateDigest", {pending: {status: "pending-summary", retryCount: 6,
    nextRetryAt: "2000-01-01T00:00:00Z", error: "Oracle update summary rejected: internal-codenames."}});
  let calls = 0, release;
  const gate = new Promise(resolve => {release = resolve;});
  const runtime = createSystemTaskRuntime({config: {}, vaultClient, logger: {},
    serviceJson: async () => {throw Error("Summary retry must not check images");},
    githubUpdateDigest: {retryPendingSummary: async () => {calls++; await gate; return {status: "pending-summary", error: "rejected"};}}});
  for (const task of (await runtime.getTaskPayload()).tasks) await runtime.persistTaskSchedule(task.taskId,
    {enabled: task.taskId === "community-news", cronExpression: `${(new Date().getUTCMinutes() + 5) % 60} * * * *`, timezone: "UTC"});
  const admin = (await runtime.getTaskPayload()).tasks.find(task => task.taskId === "community-news");
  assert.match(admin.description, /Announcement blocked: internal-codenames/);
  assert.equal(admin.announcement.retryDue, true);
  await runtime.getTaskPayload();
  assert.equal(calls, 0);
  await runtime.runDueTasks();
  await runtime.runDueTasks();
  assert.equal(calls, 1);
  release();
  await new Promise(resolve => setImmediate(resolve));
  const jobs = await vaultClient.listJobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, "failed");
  assert.equal(jobs[0].result.githubUpdateDigest.status, "pending-summary");
  assert.match(jobs[0].message, /announcement is blocked/);
  await runtime.persistTaskSchedule("community-news", {enabled: false});
  await runtime.runDueTasks();
  assert.equal(calls, 1);
});

test("system task runtime previews, persists schedules, and blocks overlapping runs", async () => {
  const vaultClient = createFakeVault();
  let releaseUpdateCheck;
  const updateCheckGate = new Promise((resolve) => {
    releaseUpdateCheck = resolve;
  });
  const runtime = createSystemTaskRuntime({
    config: {
      wardenBaseUrl: "http://warden.test",
      ravenBaseUrl: "http://raven.test"
    },
    vaultClient,
    serviceJson: async (_baseUrl, path) => {
      if (path === "/api/updates/check") {
        await updateCheckGate;
        return {ok: true, status: 200, payload: {checkedAt: "now"}};
      }
      return {ok: true, status: 200, payload: {tasks: [], titles: []}};
    },
    logger: {},
    readRequestWorkflowSettings: async () => ({autoApproveAndDownload: false}),
    githubUpdateDigest: {
      async checkForNewCommits() {
        return {status: "current"};
      }
    }
  });

  const preview = await runtime.previewTaskSchedule("update-check", {
    cronExpression: "0 * * * *",
    timezone: "UTC"
  });
  assert.equal(preview.valid, true);
  assert.equal(preview.nextRuns.length > 0, true);

  const saved = await runtime.persistTaskSchedule("update-check", {
    enabled: false,
    cronExpression: "0 * * * *",
    timezone: "UTC"
  });
  assert.equal(saved.enabled, false);

  const running = runtime.runTask("update-check", {manual: true});
  await assert.rejects(
    () => runtime.runTask("update-check", {manual: true}),
    /already running/
  );
  releaseUpdateCheck();
  const job = await running;
  assert.equal(job.status, "completed");
  assert.equal(job.result.githubUpdateDigest, undefined);
  const news = await runtime.runTask("community-news", {manual: true});
  assert.equal(news.result.githubUpdateDigest.status, "current");
});

test("stale queue cleanup inspects durable bulk runs and records recovery actions", async () => {
  const vaultClient = createFakeVault();
  await vaultClient.upsertJob("bulkrun-detached", {
    ownerService: "scriptarr-raven",
    kind: "raven-bulk-downloadall",
    status: "running",
    label: "Raven mega downloadall"
  });
  await vaultClient.upsertJob("bulkrun-paused", {
    ownerService: "scriptarr-raven",
    kind: "raven-bulk-downloadall",
    status: "paused",
    label: "Raven mega downloadall"
  });

  const calls = [];
  const runtime = createSystemTaskRuntime({
    config: {
      wardenBaseUrl: "http://warden.test",
      ravenBaseUrl: "http://raven.test"
    },
    vaultClient,
    serviceJson: async (_baseUrl, path, options = {}) => {
      calls.push({path, method: options.method || "GET"});
      if (path === "/v1/downloads/tasks") {
        return {
          ok: true,
          status: 200,
          payload: {
            tasks: [{
              taskId: "task-stale-1",
              titleName: "Stale Title",
              status: "running",
              updatedAt: new Date(Date.now() - (3 * 60 * 60 * 1000)).toISOString()
            }]
          }
        };
      }
      if (path === "/v1/downloads/bulk-runs/bulkrun-detached") {
        return {
          ok: true,
          status: 200,
          payload: {
            runId: "bulkrun-detached",
            status: "running",
            active: false,
            summary: {staleTitleTaskCount: 0, recoveryActions: []}
          }
        };
      }
      if (path === "/v1/downloads/bulk-runs/bulkrun-detached/continue" && options.method === "POST") {
        return {
          ok: true,
          status: 202,
          payload: {
            runId: "bulkrun-detached",
            status: "running",
            active: true
          }
        };
      }
      if (path === "/v1/downloads/bulk-runs/bulkrun-paused") {
        return {
          ok: true,
          status: 200,
          payload: {
            runId: "bulkrun-paused",
            status: "paused",
            active: false,
            summary: {
              staleTitleTaskCount: 1,
              recoveryActions: [{
                type: "stale-running-title-task",
                runId: "bulkrun-paused",
                taskIds: ["task-stuck-1"],
                adminPath: "/admin/activity/queue",
                message: "Cancel task-stuck-1, then continue the bulk run."
              }]
            }
          }
        };
      }
      return {ok: true, status: 200, payload: {tasks: [], titles: []}};
    },
    logger: {},
    readRequestWorkflowSettings: async () => ({autoApproveAndDownload: false}),
    githubUpdateDigest: {
      async checkForNewCommits() {
        return {status: "current"};
      }
    }
  });

  const job = await runtime.runTask("stale-queue-cleanup", {manual: true});

  assert.equal(job.status, "completed");
  assert.equal(job.result.autoRecoveredBulkRuns, 1);
  assert.equal(job.result.recoveryCount, 2);
  assert.equal(job.result.titleRecoveryActions[0].taskId, "task-stale-1");
  assert.equal(job.result.bulkRunRecoveryActions[0].runId, "bulkrun-paused");
  assert.match(job.message, /Reattached 1 Raven bulk run/);
  assert.equal(calls.some((call) => call.path === "/v1/downloads/bulk-runs/bulkrun-detached/continue" && call.method === "POST"), true);
});

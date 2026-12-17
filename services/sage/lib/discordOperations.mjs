/** @file Authorized, bounded, read-only operational reports for both Discord personas. */
import {canReadDiscordOperations, isDiscordOperationalPrompt, isDiscordOperationalFollowup} from "@scriptarr/access";
import {formatDiscordOperations, projectDiscordOperations} from "./discordOperationsReport.mjs";

const array = value => Array.isArray(value) ? value : [];
const key = p => [p.guildId, p.channelId, p.user?.discordUserId].join(":");
const privateLocation = (p, settings) => p.operationalAccess?.memberVerified === true && (
  p.operationalAccess?.isDirectMessage === true || p.operationalAccess?.staffChannelVerified === true
  && (settings.appa?.adminMentionChannelIds || []).includes(p.parentChannelId || p.channelId)
);

/** Create shared snapshots without exposing raw operational records to a model.
 * @param {{config: object, vaultClient: object, serviceJson: Function, clock?: Function, deadlineMs?: number}} dependencies Service clients and bounds.
 * @returns {object} Authorized chat handler.
 */
export const createDiscordOperations = ({config, vaultClient, serviceJson, clock = Date.now, deadlineMs = 8000}) => {
  const followups = new Map(), lastSources = new Map();
  let snapshot = null, pending = null;
  const read = async (name, action) => {
    let timer;
    try {
      const value = await Promise.race([Promise.resolve().then(action), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Operational read deadline")), deadlineMs);
      })]);
      if (value == null) throw new Error("Missing operational response");
      lastSources.set(name, {value, at: clock()});
      return {state: "live", at: new Date(clock()).toISOString(), value};
    } catch {
      const last = lastSources.get(name);
      return last && clock() - last.at <= 60000
        ? {state: "stale", at: new Date(last.at).toISOString(), value: last.value}
        : {state: "unavailable", value: null};
    } finally {clearTimeout(timer);}
  };
  const raven = async path => {
    const result = await serviceJson(config.ravenBaseUrl, path, {timeoutMs: deadlineMs});
    if (!result.ok || result.status >= 400) throw new Error("Coordinator read unavailable");
    return result.payload;
  };
  const load = async () => {
    const [tasks, pool, runs, runtime] = await Promise.all([
      read("tasks", async () => {
        const value = await raven("/v1/downloads/tasks");
        if (!Array.isArray(value) && !Array.isArray(value?.tasks)) throw new Error("Invalid task response");
        return array(value?.tasks || value);
      }),
      read("pool", async () => {
        const result = await vaultClient.ravenIngest("GET", "/pool");
        if (result.status !== 200 || !Array.isArray(result.payload?.workers)) throw new Error("Invalid pool response");
        return result.payload;
      }),
      read("runs", async () => {
        const jobs = await vaultClient.listJobs({ownerService: "scriptarr-raven", kind: "raven-bulk-downloadall", limit: 20});
        if (!Array.isArray(jobs)) throw new Error("Invalid run response");
        const active = jobs.filter(j => !["completed", "cancelled"].includes(j.status)).slice(0, 4);
        return Promise.all(active.map(async job => {
          const run = await raven(`/v1/downloads/bulk-runs/${encodeURIComponent(job.jobId)}`);
          if (!run?.runId || !run.counts) throw new Error("Invalid bulk-run summary");
          return run;
        }));
      }),
      read("runtime", async () => {
        const setting = await vaultClient.getSetting("raven.download.runtime");
        if (!setting?.value) throw new Error("Runtime settings unavailable");
        return setting.value;
      })
    ]);
    const input = {tasks, pool, runs, runtime, at: new Date(clock()).toISOString()};
    let projection = projectDiscordOperations(input);
    if (tasks.state === "live" && projection.counts?.unresolvedFailures && tasks.value.some(t =>
      t.status === "failed" && ((t.pipeline || t.details?.pipeline)?.phase === "converting" ||
        (t.failureCode || t.details?.failureCode) === "remote_ingest_failed"))) {
      // Optional evidence only. Never substitute stale job data or fail the task report.
      let timer;
      try {
        const jobs = await Promise.race([vaultClient.ravenIngest("GET", "/jobs?status=failed&limit=100"),
          new Promise(resolve => {timer = setTimeout(resolve, Math.min(deadlineMs, 1000));})]);
        if (jobs?.status === 200 && Array.isArray(jobs.payload)) {
          projection = projectDiscordOperations({...input, failedJobs: jobs.payload});
        }
      } catch { /* The task-level reason remains available. */ }
      finally {clearTimeout(timer);}
    }
    const metrics=pool.value?.telemetry?.core?.metrics||{};
    const health=Object.fromEntries(["arrayReadAwaitMs","arrayWriteAwaitMs","readerP95Ms","readerTimeouts","arrayDeviceErrors","arrayBusyPercent"]
      .map(key=>[key,Number.isFinite(metrics[key])?Math.round(metrics[key]):null]));
    return {health,canPause:runs.state==="live"&&runs.value?.length>0&&runs.value.every(r=>r.supportsAdmissionPause===true),...projection,
      rate:pool.value?.throughput?.pagesPerMinute??null,waitingLimit:runtime.value?.waitingConversionLimit??12};
  };
  const getSnapshot = async () => {
    if (snapshot && clock() - snapshot.loadedAt < 5000) return snapshot.report;
    if (!pending) pending = load().then(report => {
      snapshot = {report, loadedAt: clock()}; return report;
    }).finally(() => {pending = null;});
    return pending;
  };
  return {
    getSnapshot,
    async handle(payload, settings, persona = "Noona") {
      for (const [id, at] of followups) if (clock() - at > 300000) followups.delete(id);
      while (followups.size > 500) followups.delete(followups.keys().next().value);
      const isFollowup = isDiscordOperationalFollowup(payload.message) && followups.has(key(payload));
      if (!isDiscordOperationalPrompt(payload.message) && !isFollowup && payload.operationalRequest !== true) return null;
      const actor = {...payload.user, guildId: payload.guildId};
      const base = {deterministic: true, operational: true, oracle: {skipped: true, degraded: false}};
      if (!canReadDiscordOperations(actor, settings) || payload.operationalAccess?.memberVerified !== true) {
        followups.delete(key(payload));
        return {...base, ok: false, status: 403, reply: "Operational reports are for verified Admins, Pax-Kun Mods, and Helpers."};
      }
      if (!privateLocation(payload, settings)) {
        followups.delete(key(payload));
        return {...base, ok: true, reply: `Please ask in an approved staff channel or DM ${persona} for a private operational report.`};
      }
      followups.set(key(payload), clock());
      const report = await getSnapshot();
      return {...base, ok: true, operationalReport: report, reply: formatDiscordOperations(report, persona)};
    }
  };
};

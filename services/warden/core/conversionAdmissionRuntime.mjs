/** @file Broker-owned conversion plans and graceful worker replacement. */
import {createHash, randomUUID} from "node:crypto";
import {resolveServicePlan} from "../config/servicePlan.mjs";
import {resolveClusterTopology, resolveClusterServiceUrl} from "../config/clusterTopology.mjs";
import {isRavenWorkerService} from "../config/workerIdentity.mjs";
import {resolveWebpPoolCapacity} from "../config/ravenWorkerPlan.mjs";
import {createHostMetricsSampler} from "./hostMetricsSampler.mjs";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const fingerprint = descriptor => createHash("sha256").update(JSON.stringify([descriptor.image, descriptor.env, descriptor.mounts, descriptor.extraArgs])).digest("hex");
const ordered = map => Object.entries(map || {}).sort(([a], [b]) => a.localeCompare(b));

/** Create bounded control operations; callers never contact Vault directly.
 * @param {object} options Environment, transport, clock, plan and metric dependencies.
 * @param {object} [options.env] Deployment environment.
 * @param {object} [options.logger] Redacted operational logger.
 * @param {Function} [options.fetchImpl] Authenticated HTTP transport.
 * @param {Function} [options.wait] Bounded retry delay.
 * @param {Function} [options.now] Millisecond clock.
 * @param {Function} [options.planFactory] Authoritative service planner.
 * @param {Function|null} [options.sampleHost] Optional numeric host sampler.
 * @returns {object} Plan publication, drain, resume and metric lifecycle operations.
 */
export const createConversionAdmissionRuntime = ({env = process.env, logger = {}, fetchImpl = globalThis.fetch, wait = sleep, now = Date.now, planFactory = resolveServicePlan, sampleHost = null} = {}) => {
  const enabled = env.SCRIPTARR_RAVEN_WEBP_MANAGED_CAPACITY === "true", topology = enabled ? resolveClusterTopology({env}) : null;
  const configuredPort = Number.parseInt(env.SCRIPTARR_SAGE_PORT, 10), sagePort = configuredPort > 0 ? configuredPort : 3004;
  const base = enabled ? String(env.SCRIPTARR_CONVERSION_BROKER_BASE_URL || env.SCRIPTARR_SAGE_BASE_URL || resolveClusterServiceUrl(topology, "scriptarr-sage", sagePort)).replace(/\/$/, "") : "";
  const token = env.SCRIPTARR_WARDEN_SERVICE_TOKEN;
  const hostRolesFor = workers => {
    const defaults = Object.fromEntries([[topology.primaryHostId, "storage"], ...workers.map(worker => [worker.env.SCRIPTARR_RAVEN_WORKER_ID, "worker"])]);
    const roles = {...defaults, ...JSON.parse(env.SCRIPTARR_HOST_METRICS_ROLES || "{}")};
    if (roles[topology.primaryHostId] !== "storage" || Object.entries(roles).some(([host, role]) => !Object.hasOwn(defaults, host) || (host !== topology.primaryHostId && !["worker", "desktop"].includes(role)))) throw new Error("Telemetry must cover storage and every assigned worker.");
    return roles;
  };
  const request = async (path, body) => {
    let last;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetchImpl(base + "/api/internal/raven-ingest" + path, {method: body ? "POST" : "GET", headers: {Authorization: `Bearer ${token}`, "Content-Type": "application/json"}, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000), redirect: "error"});
        const data = await response.json();
        if (!response.ok) throw Object.assign(new Error(data.error || "Conversion control is unavailable."), {status: response.status});
        return data;
      } catch (error) { last = error; if (error.status && error.status < 500) throw error; if (attempt < 2) await wait(1000 * (attempt + 1)); }
    }
    throw last;
  };
  const mutate = async (path, body, identity) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const pool = await request("/pool"), revision = pool.control?.revision;
      if (!Number.isInteger(revision)) throw new Error("The conversion broker does not support safe controls yet.");
      try { return await request(path, {...body, expectedRevision: revision, requestId: identity + "_r" + revision}); }
      catch (error) { if (error.status !== 409 || attempt === 3) throw error; }
    }
  };
  const syncPlan = async () => {
    if (!enabled || !topology.isPrimary) return;
    const plan = planFactory({env}), workers = plan.allServices.filter(s => isRavenWorkerService(s.name));
    if (!workers.length) return;
    const workerLimits = Object.fromEntries(workers.map(w => [w.env.SCRIPTARR_RAVEN_WORKER_ID, Number(w.env.SCRIPTARR_RAVEN_WORKER_CHAPTER_CONCURRENCY)]));
    const hostRoles = hostRolesFor(workers);
    const capacity = resolveWebpPoolCapacity(env, workers), pool = await request("/pool"), control = pool.control;
    if (control?.configured && control.configuredCapacity === capacity && JSON.stringify(ordered(control.configuredWorkerLimits)) === JSON.stringify(ordered(workerLimits)) && JSON.stringify(ordered(control.hostRoles)) === JSON.stringify(ordered(hostRoles))) return;
    const hash = createHash("sha256").update(JSON.stringify([capacity, ordered(workerLimits), ordered(hostRoles)])).digest("hex").slice(0, 32);
    await mutate("/control/plan", {capacity, workerLimits, hostRoles}, "plan_" + hash);
  };
  const begin = async (descriptor, {recoverOnly = false, containerId = null} = {}) => {
    if (!enabled || !isRavenWorkerService(descriptor.name)) return null;
    const workerId = descriptor.env.SCRIPTARR_RAVEN_WORKER_ID, targetFingerprint = fingerprint(descriptor), pool = await request("/pool");
    const existing = pool.control?.drains?.[workerId];
    if (recoverOnly && (!existing || existing.reason !== "maintenance")) return null;
    if (existing && (existing.reason !== "maintenance" || existing.targetFingerprint !== targetFingerprint)) throw new Error("An owner drain or another maintenance target must be resolved before replacement.");
    let drain = existing;
    if (!drain) {
      const result = await mutate("/control/action", {action: "drain", workerId, reason: "maintenance", targetFingerprint, ...(containerId ? {previousContainerId: containerId} : {})}, "maintenance_" + workerId + "_" + randomUUID());
      drain = result.drains[workerId];
    }
    const deadline = now() + 20 * 60 * 1000;
    while (now() < deadline) {
      const current = await request("/pool"), worker = current.workers.find(w => w.workerId === workerId);
      if (current.control.drains[workerId]?.id !== drain.id) throw new Error("Worker maintenance ownership changed.");
      if (worker?.state === "drained") return {workerId, drainId: drain.id, previousInstanceId: drain.previousInstanceId, previousContainerId: drain.previousContainerId, currentInstanceId: worker.instanceId, at: drain.at, targetFingerprint};
      await wait(2000);
    }
    throw new Error("Conversion drain timed out; the existing worker is preserved and remains draining.");
  };
  const finish = async (descriptor, operation) => {
    if (!enabled || !operation) return;
    const deadline = now() + 120000, slots = Number(descriptor.env.SCRIPTARR_RAVEN_WORKER_CHAPTER_CONCURRENCY);
    while (now() < deadline) {
      const pool = await request("/pool"), worker = pool.workers.find(w => w.workerId === operation.workerId);
      if (!pool.control.drains[operation.workerId]) return;
      if (worker?.ready && worker.processCapacity === slots && worker.instanceId !== operation.previousInstanceId) {
        await mutate("/control/action", {action: "resume", workerId: operation.workerId, drainId: operation.drainId, instanceId: worker.instanceId}, "resume_" + operation.drainId);
        return;
      }
      await wait(2000);
    }
    throw new Error("Replacement worker is not ready; its drain is retained for recovery.");
  };
  const start = () => {
    if (!enabled) return () => {};
    let busy = false, sequence = 0;
    const plan = planFactory({env}), bootId = randomUUID(), role = hostRolesFor(plan.allServices.filter(s => isRavenWorkerService(s.name)))[topology.hostId];
    const sample = sampleHost || createHostMetricsSampler({storage: topology.isPrimary, workerNames: plan.services.filter(s => isRavenWorkerService(s.name)).map(s => s.containerName)});
    const tick = async () => {
      if (busy) return; busy = true;
      try {
        await syncPlan();
        if (role && role !== "desktop") {
          const metrics = await sample();
          if (!metrics) return;
          if (topology.isPrimary) { const reader = await request("/reader-metrics"); for (const key of ["readerP95Ms", "readerTimeouts"]) if (Number.isFinite(reader[key])) metrics[key] = reader[key]; }
          await request("/telemetry", {hostId: topology.hostId, bootId, sequence: ++sequence, sampledAt: new Date(now()).toISOString(), metrics});
        }
      } catch (error) { logger.warn?.("Conversion plan or host metrics are waiting for the broker.", {status: error.status || 503}); }
      finally { busy = false; }
    };
    const timer = setInterval(() => void tick(), 30000); timer.unref?.(); void tick();
    return () => clearInterval(timer);
  };
  return {enabled, syncPlan, begin, recover: descriptor => begin(descriptor, {recoverOnly: true}), finish, start};
};

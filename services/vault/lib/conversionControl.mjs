/** @file Durable conversion admission and maintenance state, independent of worker heartbeats. */
import {createHash} from "node:crypto";
import {conversionCapacity, conversionWorkerLimits} from "./conversionWorkers.mjs";
import {conversionPressure, hasConversionTelemetryCoverage} from "./conversionTelemetry.mjs";

const clone = value => structuredClone(value);
const error = (status, code, message) => Object.assign(new Error(message), {status, code});
const conflict = message => { throw error(409, "CONVERSION_CONTROL_CONFLICT", message); };
const digest = value => createHash("sha256").update(JSON.stringify(value, (_key, entry) => entry && typeof entry === "object" && !Array.isArray(entry) ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b))) : entry)).digest("hex");
const sum = map => Object.values(map || {}).reduce((a, b) => a + b, 0);
const validated = (normalize, value) => { try { return normalize(value); } catch { throw error(400, "CONVERSION_CONTROL_INVALID", "Invalid configured conversion capacity."); } };
const id = value => { if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{1,160}$/.test(value)) throw error(400, "CONVERSION_CONTROL_INVALID", "A bounded control identity is required."); return value; };
const bounded = (value, min, max) => { if (!Number.isInteger(value) || value < min || value > max) throw error(400, "CONVERSION_CONTROL_INVALID", "Invalid admission limit."); return value; };

/** Build a process-independent policy manager; every write uses the existing conversion pool lock. */
export const createConversionControl = ({capacity, workerLimits, managed = false, now = Date.now}) => {
  const bootstrap = () => ({revision: 0, configuredCapacity: capacity, configuredWorkerLimits: clone(workerLimits), capacity: managed ? 0 : capacity,
    workerLimits: clone(workerLimits), managed, configured: !managed, drains: {}, guard: null, downloadPerTypeLimit: 2,
    lastHealthy: {capacity, workerLimits: clone(workerLimits), downloadPerTypeLimit: 2}, receipts: {}});
  const read = async tx => {
    const p = clone(await tx.getControl("pool") || bootstrap());
    p.downloadCapacity ??= 2;
    return p;
  };
  const save = async (tx, policy) => { policy.revision++; policy.updatedAt = new Date(tx.now ?? now()).toISOString(); await tx.putControl("pool", policy); return policy; };
  const admission = (policy, workerId) => policy.drains[workerId] ? 0 : policy.workerLimits?.[workerId] ?? (policy.workerLimits ? 0 : policy.capacity);
  const publicPolicy = policy => { const {receipts, ...rest} = policy; return clone(rest); };
  const mutate = async (tx, kind, body, operation) => {
    const p = await read(tx), requestId = id(body.requestId);
    const parameters = Object.fromEntries(Object.entries(body).filter(([k]) => k !== "requestId").sort(([a], [b]) => a.localeCompare(b)));
    const fingerprint = digest([kind, parameters]);
    const receipt = await tx.getControlReceipt(requestId) || (Object.hasOwn(p.receipts || {}, requestId) ? p.receipts[requestId] : null);
    if (receipt) { if (receipt.fingerprint !== fingerprint) conflict("This request id has different control parameters."); return clone(receipt.result); }
    if (body.expectedRevision !== p.revision) conflict("Conversion controls changed; refresh before applying this action.");
    await operation(p);
    p.revision++; p.updatedAt = new Date(tx.now ?? now()).toISOString();
    const result = publicPolicy(p); await tx.putControlReceipt(requestId, {fingerprint, result}); await tx.putControl("pool", p); return result;
  };
  return {
    read, bootstrap, publicPolicy, admission,
    async plan(tx, body) {
      return mutate(tx, "plan", body, p => {
        const limits = validated(conversionWorkerLimits, body.workerLimits); if (!limits) throw error(400, "CONVERSION_CONTROL_INVALID", "Assigned workers are required.");
        const next = validated(conversionCapacity, body.capacity); if (next > sum(limits)) throw error(400, "CONVERSION_CONTROL_INVALID", "Capacity exceeds assigned lanes.");
        for (const worker of Object.keys(p.configuredWorkerLimits || {})) if (!Object.hasOwn(limits, worker)) conflict("Removing an assigned worker requires a separate handoff operation.");
        const first = !p.configured;
        p.configuredAt ||= new Date(tx.now ?? now()).toISOString();
        p.managed = true; p.configured = true; p.configuredCapacity = next; p.configuredWorkerLimits = limits;
        p.workerLimits = Object.fromEntries(Object.entries(limits).map(([worker, limit]) => [worker, first ? Math.min(limit, 2) : Math.min(p.workerLimits?.[worker] || 1, limit)]));
        p.capacity = first ? Math.min(next, 4, sum(p.workerLimits)) : Math.min(p.capacity, next);
        p.hostRoles = body.hostRoles || p.hostRoles || {};
        if (Object.entries(p.hostRoles).some(([host, role]) => !/^[A-Za-z0-9_-]{1,100}$/.test(host) || !["desktop", "worker", "storage"].includes(role))) throw error(400, "CONVERSION_CONTROL_INVALID", "Invalid host telemetry assignment.");
        const storage = Object.entries(p.hostRoles).filter(([, role]) => role === "storage");
        if (storage.length !== 1 || Object.keys(limits).some(worker => !["worker", "desktop"].includes(p.hostRoles[worker])) || Object.keys(p.hostRoles).some(host => host !== storage[0][0] && !Object.hasOwn(limits, host))) throw error(400, "CONVERSION_CONTROL_INVALID", "Telemetry must cover storage and every assigned worker.");
        if (first) { p.lastHealthy = {capacity: p.capacity, workerLimits: clone(p.workerLimits), downloadPerTypeLimit: p.downloadPerTypeLimit}; p.baselineHealthy = clone(p.lastHealthy); }
      });
    },
    async action(tx, body) {
      return mutate(tx, body.action, body, async p => {
        const worker = body.workerId == null ? null : id(body.workerId);
        if (["drain", "resume"].includes(body.action) && !worker) throw error(400, "CONVERSION_CONTROL_INVALID", "A configured worker is required.");
        if (worker && !Object.hasOwn(p.configuredWorkerLimits || {}, worker)) throw error(404, "CONVERSION_WORKER_UNASSIGNED", "Worker is not configured.");
        const time = tx.now ?? now();
        if (body.action === "drain") {
          if (p.drains[worker] && p.drains[worker].id !== body.requestId) conflict("This worker already has a drain owner.");
          if (body.targetFingerprint != null && !/^[a-f0-9]{64}$/.test(body.targetFingerprint)) throw error(400, "CONVERSION_CONTROL_INVALID", "Invalid maintenance target.");
          if (body.previousContainerId != null && !/^[a-f0-9]{64}$/.test(body.previousContainerId)) throw error(400, "CONVERSION_CONTROL_INVALID", "Invalid maintenance container identity.");
          p.drains[worker] = {id: body.requestId, reason: body.reason === "maintenance" ? "maintenance" : "owner", targetFingerprint: body.targetFingerprint || null, previousContainerId: body.previousContainerId || null, previousInstanceId: (await tx.getWorker(worker))?.instanceId || null, at: new Date(time).toISOString()};
        } else if (body.action === "resume") {
          if (p.drains[worker]?.id !== body.drainId) conflict("This drain decision is stale.");
          if (p.drains[worker].reason === "maintenance" && (!body.instanceId || body.instanceId === p.drains[worker].previousInstanceId)) conflict("Maintenance resumes only after the replacement worker is ready.");
          if (body.instanceId) { const saved = await tx.getWorker(worker); if (!saved || saved.instanceId !== body.instanceId || !saved.capabilities.selfTestPassed || Date.parse(saved.lastSeenAt) + 90000 < time) conflict("The expected worker instance is not ready."); }
          delete p.drains[worker];
        } else if (body.action === "admit") {
          if (p.guard?.active) conflict("A safety reduction is active.");
          const next = validated(conversionCapacity, body.capacity), limits = validated(conversionWorkerLimits, body.workerLimits);
          if (!limits || next > p.configuredCapacity || next > sum(limits) || Object.entries(limits).some(([w, n]) => n > (p.configuredWorkerLimits?.[w] || 0)) || Object.keys(limits).length !== Object.keys(p.configuredWorkerLimits).length) conflict("Admission exceeds configured resources.");
          const downloads = bounded(body.downloadCapacity ?? p.downloadCapacity, 1, 8);
          const increasing = next > p.capacity || downloads > p.downloadCapacity || Object.entries(limits).some(([w, n]) => n > (p.workerLimits?.[w] || 0)) || (body.downloadPerTypeLimit || 0) > p.downloadPerTypeLimit;
          if (increasing) {
            const hosts = (await tx.getControl("telemetry"))?.hosts || {};
            if (Object.keys(p.hostRoles || {}).some(host => !hosts[host] || Date.parse(hosts[host].receivedAt) + 90000 < time) || conversionPressure(p, hosts, time).reason) conflict("Fresh healthy host telemetry is required before increasing admission.");
            p.admittedAt = new Date(time).toISOString();
          }
          for (const [w, n] of Object.entries(limits)) if (next > p.capacity || n > (p.workerLimits?.[w] || 0)) {
            const current = await tx.getWorker(w);
            if (!current?.capabilities.selfTestPassed || (current.capabilities.chapterConcurrency || 0) < n || Date.parse(current.lastSeenAt) + 90000 < time) conflict("The configured worker process is not ready for higher admission.");
          }
          p.capacity = next; p.workerLimits = limits; p.downloadCapacity = downloads; p.downloadPerTypeLimit = bounded(body.downloadPerTypeLimit ?? p.downloadPerTypeLimit, 1, 4);
        } else if (body.action === "validate") {
          if (p.guard?.active || Object.keys(p.drains).length) conflict("Draining or guarded capacity cannot be validated.");
          const expanded = p.capacity > p.lastHealthy.capacity || p.downloadCapacity > (p.lastHealthy.downloadCapacity ?? 2) || p.downloadPerTypeLimit > p.lastHealthy.downloadPerTypeLimit || Object.entries(p.workerLimits).some(([w, n]) => n > (p.lastHealthy.workerLimits?.[w] || 0));
          if (expanded) {
            const hosts = (await tx.getControl("telemetry"))?.hosts || {};
            if (!p.admittedAt || time - Date.parse(p.admittedAt) < 1800000 || conversionPressure(p, hosts, time).reason
              || !hasConversionTelemetryCoverage(p, hosts, time, 1800000)) conflict("Thirty observed healthy minutes are required before validating higher capacity.");
          }
          if (expanded) p.previousHealthy = clone(p.lastHealthy);
          p.lastHealthy = {capacity: p.capacity, workerLimits: clone(p.workerLimits), downloadPerTypeLimit: p.downloadPerTypeLimit, downloadCapacity: p.downloadCapacity};
          if (body.readerBaselineMs != null) p.readerBaselineMs = bounded(body.readerBaselineMs, 1, 120000);
          else if (!p.readerBaselineMs) {
            const hosts = (await tx.getControl("telemetry"))?.hosts || {};
            const measured = Object.entries(p.hostRoles || {}).filter(([, role]) => role === "storage").map(([host]) => hosts[host]?.metrics.readerP95Ms).filter(n => Number.isFinite(n) && n > 0);
            if (measured.length) p.readerBaselineMs = Math.ceil(Math.max(...measured));
          }
        } else if (body.action === "acknowledge") {
          const hosts = (await tx.getControl("telemetry"))?.hosts || {};
          if (!p.guard?.active || !p.guard.healthySince || time - Date.parse(p.guard.healthySince) < 600000 || conversionPressure(p, hosts, time).reason || !hasConversionTelemetryCoverage(p, hosts, time, 600000)) conflict("Ten healthy minutes are required before acknowledging a safety reduction.");
          p.guard.active = false; p.guard.acknowledgedAt = new Date(time).toISOString();
        } else throw error(400, "CONVERSION_CONTROL_INVALID", "Unsupported control action.");
      });
    },
    async evaluate(tx, evaluate) {
      const p = await read(tx); if (!p.configured) return publicPolicy(p);
      const result = await evaluate(p);
      if (result.reason) {
        if (p.guard?.active && p.guard.reason === result.reason && !p.guard.healthySince) return publicPolicy(p);
        const trial = p.capacity > p.lastHealthy.capacity || p.downloadCapacity > (p.lastHealthy.downloadCapacity ?? 2) || p.downloadPerTypeLimit > p.lastHealthy.downloadPerTypeLimit || Object.entries(p.workerLimits || {}).some(([w, n]) => n > (p.lastHealthy.workerLimits?.[w] || 0));
        const candidates = [trial ? p.lastHealthy : p.previousHealthy || p.lastHealthy, p.previousHealthy, p.baselineHealthy];
        const affected = result.reason.split(":").at(-1), lanes = p.workerLimits?.[affected];
        const last = candidates.find(candidate => candidate && (lanes == null || (candidate.workerLimits?.[affected] ?? lanes) < lanes)) || candidates[0];
        p.capacity = Math.min(p.capacity, last.capacity); p.workerLimits = Object.fromEntries(Object.entries(p.workerLimits || {}).map(([w, n]) => [w, Math.min(n, last.workerLimits?.[w] || 1)]));
        p.downloadPerTypeLimit = Math.min(p.downloadPerTypeLimit, last.downloadPerTypeLimit);
        p.downloadCapacity = Math.min(p.downloadCapacity, last.downloadCapacity ?? 2);
        p.guard = {active: true, reason: result.reason, at: p.guard?.active ? p.guard.at : new Date(tx.now ?? now()).toISOString(), healthySince: null};
      } else if (p.guard?.active && !p.guard.healthySince) p.guard.healthySince = new Date(tx.now ?? now()).toISOString();
      else return publicPolicy(p);
      return publicPolicy(await save(tx, p));
    }
  };
};

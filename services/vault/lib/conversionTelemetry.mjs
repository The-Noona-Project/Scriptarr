/** @file Bounded, content-free host samples and conservative admission safety checks. */
const GiB = 1024 ** 3;
const fail = message => { throw Object.assign(new Error(message), {status: 400, code: "CONVERSION_TELEMETRY_INVALID"}); };
const arrayKeys = ["arrayDeviceCount", "arrayDeviceErrors", "arrayReadAwaitMs", "arrayWriteAwaitMs", "arrayQueueDepth", "arrayBusyPercent", "arrayReadBytesPerSecond", "arrayWriteBytesPerSecond"];
const keys = new Set(["cpuPercent", "availableMemoryBytes", "diskBusyPercent", "ioWaitPercent", "workerMemoryRatio", "readerP95Ms", "readerTimeouts", ...arrayKeys]);
const overWindow = (history, time, duration, key, predicate, average = false) => {
  const points = history.filter(p => Date.parse(p.sampledAt) >= time - duration && Number.isFinite(p.metrics[key]));
  if (points.length < Math.max(3, Math.ceil(duration / 45000)) || Date.parse(points[0].sampledAt) > time - duration + 35000 || points.some((p, i) => i && Date.parse(p.sampledAt) - Date.parse(points[i - 1].sampledAt) > 90000)) return false;
  return average ? predicate(points.reduce((n, p) => n + p.metrics[key], 0) / points.length) : points.every(p => predicate(p.metrics[key]));
};

/** Require fresh, substantially continuous samples before accepting a healthy observation window. */
export const hasConversionTelemetryCoverage = (policy, hosts, time, duration) => Object.keys(policy.hostRoles || {}).every(host => {
  const row = hosts[host], points = (row?.history || []).filter(p => Date.parse(p.sampledAt) >= time - duration);
  return row && Date.parse(row.receivedAt) + 90000 >= time && points.length >= Math.ceil(duration / 30000 * .9)
    && Date.parse(points[0].sampledAt) <= time - duration + 35000
    && points.every((point, i) => !i || Date.parse(point.sampledAt) - Date.parse(points[i - 1].sampledAt) <= 90000);
});

/** Pure threshold evaluation shared by the durable evaluator and regression fixtures. */
export const conversionPressure = (policy, hosts, time) => {
  for (const [host, role] of Object.entries(policy.hostRoles || {})) {
    const row = hosts[host], history = row?.history || [];
    if (!row || time - Date.parse(row.receivedAt) > 90000) {
      if (time - Date.parse(policy.configuredAt || policy.updatedAt || new Date(time).toISOString()) > 90000) return {reason: `telemetry-unavailable:${host}`};
      continue;
    }
    if (role !== "storage" && overWindow(history, time, 300000, "cpuPercent", n => n > (role === "desktop" ? 65 : 75), true)) return {reason: `host-cpu-pressure:${host}`};
    if (overWindow(history, time, 300000, "availableMemoryBytes", n => n < 8 * GiB)) return {reason: `host-memory-pressure:${host}`};
    if (overWindow(history, time, 120000, "workerMemoryRatio", n => n > 0.8)) return {reason: `worker-memory-pressure:${host}`};
    if (role === "storage") {
      if ((row.metrics.arrayDeviceErrors || 0) > 0) return {reason: `storage-device-errors:${host}`};
      // A complete window of actual device counters supersedes CPU idle-with-I/O time.
      // Busy parity disks alone do not establish slow reads, writes, or reader requests.
      const actual = Number.isInteger(row.metrics.arrayDeviceCount) && row.metrics.arrayDeviceCount > 0
        && overWindow(history, time, 300000, "arrayDeviceCount", n => n > 0);
      if (actual) {
        const reads = ms => overWindow(history, time, 300000, "arrayReadAwaitMs", n => n > ms, true);
        const writes = ms => overWindow(history, time, 300000, "arrayWriteAwaitMs", n => n > ms, true);
        const queued = overWindow(history, time, 300000, "arrayQueueDepth", n => n > 8, true);
        if (reads(100) || writes(200) || queued && (reads(50) || writes(100))) return {reason: `storage-pressure:${host}`};
      } else if (overWindow(history, time, 300000, "ioWaitPercent", n => n > 15, true)) return {reason: `storage-pressure:${host}`};
      if (policy.readerBaselineMs && overWindow(history, time, 300000, "readerP95Ms", n => n > Math.max(policy.readerBaselineMs * 1.5, policy.readerBaselineMs + 250), true)) return {reason: `reader-latency-pressure:${host}`};
      if ((row.metrics.readerTimeouts || 0) >= 2) return {reason: `reader-timeout-pressure:${host}`};
    }
  }
  return {};
};

/** Validate and retain only an hour of host-bound numeric counter samples. */
export const recordConversionTelemetry = async (tx, policy, body) => {
  const time = tx.now ?? Date.now(), host = body.hostId;
  if (Object.keys(body).some(key => !["hostId", "bootId", "sequence", "sampledAt", "metrics"].includes(key))) fail("Only system counter sample fields are accepted.");
  if (!Object.hasOwn(policy.hostRoles || {}, host)) fail("Host is not assigned telemetry responsibility.");
  if (typeof body.bootId !== "string" || !/^[A-Za-z0-9_.:-]{1,100}$/.test(body.bootId) || !Number.isSafeInteger(body.sequence) || body.sequence < 1) fail("Invalid sample identity.");
  const sampled = Date.parse(body.sampledAt);
  if (!Number.isFinite(sampled) || Math.abs(time - sampled) > 90000 || !body.metrics || typeof body.metrics !== "object" || Array.isArray(body.metrics)) fail("Invalid or stale sample.");
  if (Object.entries(body.metrics).some(([k, n]) => !keys.has(k) || !Number.isFinite(n) || n < 0 || (k.endsWith("Percent") && n > 100) || (k === "workerMemoryRatio" && n > 10) || n > Number.MAX_SAFE_INTEGER)) fail("Only bounded numeric system counters are accepted.");
  const required = ["cpuPercent", "availableMemoryBytes", ...(policy.hostRoles[host] === "storage" ? ["ioWaitPercent"] : ["workerMemoryRatio"])];
  if (required.some(key => !Number.isFinite(body.metrics[key]))) fail("CPU, available memory and role-specific resource counters are required.");
  if (arrayKeys.some(key => Object.hasOwn(body.metrics, key)) && (policy.hostRoles[host] !== "storage"
    || arrayKeys.some(key => !Number.isFinite(body.metrics[key]))
    || !Number.isInteger(body.metrics.arrayDeviceCount) || body.metrics.arrayDeviceCount < 1 || body.metrics.arrayDeviceCount > 256
    || !Number.isSafeInteger(body.metrics.arrayDeviceErrors))) fail("Complete physical-array counters are required from the storage host.");
  const state = await tx.getControl("telemetry") || {hosts: {}}, old = state.hosts[host];
  if (old && (sampled <= Date.parse(old.sampledAt) || old.bootId === body.bootId && body.sequence <= old.sequence)) throw Object.assign(new Error("Telemetry sample was already superseded."), {status: 409, code: "CONVERSION_TELEMETRY_STALE"});
  const sample = {sampledAt: new Date(sampled).toISOString(), metrics: structuredClone(body.metrics)};
  state.hosts[host] = {...sample, bootId: body.bootId, sequence: body.sequence, receivedAt: new Date(time).toISOString(), history: [...(old?.history || []).filter(p => Date.parse(p.sampledAt) >= time - 3600000), sample].slice(-121)};
  await tx.putControl("telemetry", state);
  return {accepted: true, hostId: host, sequence: body.sequence};
};

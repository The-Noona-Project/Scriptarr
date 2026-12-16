import assert from "node:assert/strict";
import {test} from "node:test";
import {conversionPressure, recordConversionTelemetry} from "../lib/conversionTelemetry.mjs";

const metrics = {cpuPercent: 30, availableMemoryBytes: 32 * 1024 ** 3, ioWaitPercent: 40, arrayDeviceCount: 12,
  arrayDeviceErrors: 0, arrayReadAwaitMs: 25, arrayWriteAwaitMs: 20, arrayQueueDepth: 5, arrayBusyPercent: 100,
  arrayReadBytesPerSecond: 700000000, arrayWriteBytesPerSecond: 5000000};
const time = Date.parse("2026-12-16T00:10:00Z"), policy = {hostRoles: {core: "storage"}, configuredAt: "2026-12-16T00:00:00Z", readerBaselineMs: 200};
const hosts = (changes = {}) => ({core: {receivedAt: new Date(time).toISOString(), metrics: {...metrics, ...changes},
  history: Array.from({length: 11}, (_, i) => ({sampledAt: new Date(time - (10 - i) * 30000).toISOString(), metrics: {...metrics, ...changes}}))}});

test("complete actual array windows distinguish parity activity from slow devices", () => {
  assert.deepEqual(conversionPressure(policy, hosts(), time), {});
  assert.deepEqual(conversionPressure(policy, hosts({arrayQueueDepth: 20, arrayReadAwaitMs: 10}), time), {});
  for (const changes of [{arrayReadAwaitMs: 101}, {arrayWriteAwaitMs: 201}, {arrayQueueDepth: 9, arrayReadAwaitMs: 51}, {arrayQueueDepth: 9, arrayWriteAwaitMs: 101}])
    assert.equal(conversionPressure(policy, hosts(changes), time).reason, "storage-pressure:core");
  assert.equal(conversionPressure(policy, hosts({arrayDeviceErrors: 1}), time).reason, "storage-device-errors:core");
});

test("incomplete actual coverage retains the I/O-wait fallback and reader failures still take precedence over headroom", () => {
  const incomplete = hosts(); delete incomplete.core.metrics.arrayDeviceCount;
  assert.equal(conversionPressure(policy, incomplete, time).reason, "storage-pressure:core");
  const warming = hosts(); warming.core.history = warming.core.history.map((p, i) => i < 8 ? {...p, metrics: {ioWaitPercent: 40}} : p);
  assert.equal(conversionPressure(policy, warming, time).reason, "storage-pressure:core");
  const gap = hosts(); gap.core.history.splice(1, 5);
  assert.deepEqual(conversionPressure(policy, gap, time), {}); // Neither sustained window is proven; acknowledgement still requires complete coverage.
  assert.equal(conversionPressure(policy, hosts({readerP95Ms: 500}), time).reason, "reader-latency-pressure:core");
  assert.equal(conversionPressure(policy, hosts({readerTimeouts: 2}), time).reason, "reader-timeout-pressure:core");
});

test("array observations must be complete, numeric and storage-host-bound", async () => {
  let saved, sequence = 0;
  const tx = {now: time, getControl: async () => null, putControl: async (_id, value) => {saved = value;}};
  const body = m => ({hostId: "core", bootId: "real-host", sequence: ++sequence, sampledAt: new Date(time).toISOString(), metrics: m});
  await recordConversionTelemetry(tx, policy, body(metrics)); assert.equal(saved.hosts.core.metrics.arrayDeviceCount, 12);
  const partial = {...metrics}; delete partial.arrayQueueDepth;
  await assert.rejects(recordConversionTelemetry(tx, policy, body(partial)), /Complete physical-array/);
  await assert.rejects(recordConversionTelemetry(tx, policy, body({...metrics, arrayDeviceCount: 0})), /Complete physical-array/);
  await assert.rejects(recordConversionTelemetry(tx, {hostRoles: {core: "desktop"}}, body({...metrics, workerMemoryRatio: .1})), /storage host/);
});

import assert from "node:assert/strict";
import {test} from "node:test";
import {createArrayMetricsSampler} from "../core/arrayMetricsSampler.mjs";

const md = "mdState=STARTED\nrdevName.0=sdf\nrdevName.1=sdk\nrdevStatus.0=DISK_OK\nrdevStatus.1=DISK_OK\nrdevNumErrors.0=0\nrdevNumErrors.1=0\n";
const disk = (name, values) => `8 0 ${name} ${values.join(" ")}`;
const fixture = () => {
  let clock = 0, listing = [disk("sdf", Array(11).fill(0)), disk("sdk", Array(11).fill(0))].join("\n"), state = md;
  const sample = createArrayMetricsSampler({now: () => clock, read: async path => path.endsWith("mdstat") ? state : listing});
  return {sample, set: (values, elapsed = 1000, metadata = md) => {clock += elapsed; listing = values; state = metadata;}};
};

test("array deltas measure physical latency, queue, busy time and bytes without exposing device identities", async () => {
  const f = fixture(); assert.equal(await f.sample(), null);
  f.set([disk("sdf", [10, 0, 200, 100, 5, 0, 100, 100, 0, 300, 2000]), disk("sdk", [20, 0, 400, 100, 0, 0, 0, 0, 0, 200, 1000]), disk("sda", [1, 0, 1, 999999, 0, 0, 0, 0, 0, 999999, 999999])].join("\n"));
  assert.deepEqual(await f.sample(), {arrayDeviceCount: 2, arrayDeviceErrors: 0, arrayReadAwaitMs: 10, arrayWriteAwaitMs: 20,
    arrayQueueDepth: 2, arrayBusyPercent: 30, arrayReadBytesPerSecond: 307200, arrayWriteBytesPerSecond: 51200});
});

test("missing devices, unsupported platforms, long gaps and counter resets never fabricate healthy zero samples", async () => {
  const f = fixture(); await f.sample();
  f.set(disk("sdf", Array(11).fill(0))); assert.equal(await f.sample(), null);
  f.set([disk("sdf", Array(11).fill(0)), disk("sdk", Array(11).fill(0))].join("\n")); assert.equal(await f.sample(), null);
  f.set([disk("sdf", Array(11).fill(10)), disk("sdk", Array(11).fill(10))].join("\n"), 100000); assert.equal(await f.sample(), null);
  f.set([disk("sdf", Array(11).fill(0)), disk("sdk", Array(11).fill(0))].join("\n")); assert.equal(await f.sample(), null);
  f.set("", 1000, "Personalities : [raid1]\n"); assert.equal(await f.sample(), null);
  assert.equal(await createArrayMetricsSampler({read: async () => {throw Error("unavailable");}})(), null);
});

test("idle complete devices are distinct from unavailable counters and device errors remain visible", async () => {
  const f = fixture(); await f.sample();
  f.set([disk("sdf", Array(11).fill(0)), disk("sdk", Array(11).fill(0))].join("\n"), 1000, md.replace("rdevNumErrors.0=0", "rdevNumErrors.0=3"));
  const result = await f.sample(); assert.equal(result.arrayDeviceErrors, 3); assert.equal(result.arrayReadAwaitMs, 0); assert.equal(result.arrayQueueDepth, 0);
  assert(Object.values(result).every(Number.isFinite));
});

test("a missing or disabled member remains a fault even when the remaining devices have healthy counters", async () => {
  const f = fixture(); await f.sample();
  f.set([disk("sdf", Array(11).fill(0)), disk("sdk", Array(11).fill(0))].join("\n"), 1000, md + "mdNumDisks=3\nmdNumMissing=1\n");
  assert.equal((await f.sample()).arrayDeviceErrors, 1);
});

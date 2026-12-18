import assert from "node:assert/strict";
import {test} from "node:test";
import {createArrayMetricsSampler} from "../core/arrayMetricsSampler.mjs";

const md = "mdState=STARTED\nrdevName.0=sdf\nrdevName.1=sdk\nrdevStatus.0=DISK_OK\nrdevStatus.1=DISK_OK\nrdevNumErrors.0=0\nrdevNumErrors.1=0\n";
const disk = (name, values) => `8 0 ${name} ${values.join(" ")}`;

test("sparse parity reads after a check do not mask data pressure, busy parity, stalls or ongoing checks", async () => {
  const measured = async ({slot=0, wait=162, depth=1.45, busy=18, rate=7, data=2, checking=0}={}) => {
    const f = fixture();
    await f.sample();
    const metadata = md.replaceAll(".0=", "."+slot+"=") + "mdResync="+checking+"\nmdResyncPos="+checking+"\n";
    f.set([disk("sdf", [rate*30,0,120,rate*30*wait,150,0,120,3000,0,300*busy,depth*30000]),
      disk("sdk", [7500,0,1500000,7500*data,0,0,0,0,0,14000,25000])].join("\n"),30000,metadata);
    return f.sample();
  };
  for (const slot of [0,29]) {
    const sample = await measured({slot});
    assert.equal(sample.arrayReadAwaitMs,2);
    assert.equal(sample.arrayWriteAwaitMs,20);
    assert.equal(sample.arrayQueueDepth,1.45);
  }
  for (const options of [{depth:4},{busy:50},{rate:20},{checking:1},{slot:2}])
    assert.equal((await measured(options)).arrayReadAwaitMs,162);
  assert.equal((await measured({wait:500})).arrayReadAwaitMs,500);
  assert.equal((await measured({data:138})).arrayReadAwaitMs,138);
});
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

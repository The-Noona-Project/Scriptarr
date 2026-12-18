/**
 * @file Optional worker ownership, restricted credentials, WebP policy and TLS isolation.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {resolveServicePlan} from "../config/servicePlan.mjs";
import {resourceLimitsMatchExtraArgs, createManagedStackRuntime} from "../core/managedStackRuntime.mjs";
import {createClusterRuntime} from "../core/clusterRuntime.mjs";
import {createConversionAdmissionRuntime} from "../core/conversionAdmissionRuntime.mjs";
import {createHostMetricsSampler} from "../core/hostMetricsSampler.mjs";
import {createConversionJobs, createMemoryConversionRepository} from "../../vault/lib/conversionJobs.mjs";

const topology = {primaryHostId: "core", hosts: [
  {id: "core", address: "192.168.50.6", agentUrl: "https://192.168.50.6:4401", services: ["scriptarr-mysql", "scriptarr-vault", "scriptarr-sage", "scriptarr-moon", "scriptarr-raven"]},
  {id: "ai", address: "192.168.50.7", agentUrl: "https://192.168.50.7:4401", services: ["scriptarr-oracle", "scriptarr-portal", "scriptarr-raven-worker"]}
]};
const environment = (hostId = "core") => ({
  ...Object.fromEntries(["WARDEN", "VAULT", "SAGE", "MOON", "RAVEN", "PORTAL", "ORACLE"].map(name => [`SCRIPTARR_${name}_SERVICE_TOKEN`, `isolated-${name}-credential`])),
  SCRIPTARR_WARDEN_TOPOLOGY: JSON.stringify(topology), SCRIPTARR_WARDEN_HOST_ID: hostId,
  SCRIPTARR_DATA_ROOT: "/isolated/appdata", SCRIPTARR_GPU_HINT: "nvidia",
  SCRIPTARR_ORACLE_CPUS: "4", SCRIPTARR_ORACLE_MEMORY: "8g",
  SCRIPTARR_RAVEN_WORKER_SERVICE_TOKEN: "isolated-worker-credential",
  SCRIPTARR_RAVEN_WORKER_SAGE_BASE_URL: "https://192.168.50.6:3444",
  SCRIPTARR_RAVEN_WORKER_CA_FILE: "/isolated/tls/ca.crt",
  SCRIPTARR_SAGE_WORKER_TLS_CERT_FILE: "/isolated/tls/worker-server.crt",
  SCRIPTARR_SAGE_WORKER_TLS_KEY_FILE: "/isolated/tls/worker-server.key"
});
const find = (plan, name) => plan.allServices.find(service => service.name === name);

const multiWorkerEnvironment = (hostId = "core") => {
  const placement = structuredClone(topology);
  placement.hosts.push({id: "local-pc", address: "192.168.50.196", agentUrl: "https://192.168.50.196:4401", services: ["scriptarr-raven-worker-local-pc"]});
  return {...environment(hostId), SCRIPTARR_WARDEN_TOPOLOGY: JSON.stringify(placement), SCRIPTARR_RAVEN_WORKER_CHAPTER_CONCURRENCY: "2",
    SCRIPTARR_RAVEN_WORKERS: JSON.stringify({"scriptarr-raven-worker-local-pc": {serviceToken: "isolated-local-credential", chapterConcurrency: 1, sageBaseUrl: "https://192.168.50.6:3444", caFile: "/isolated/tls/ca.crt", scratchVolume: "scriptarr-local-worker-scratch"}})};
};

test("three conversion hosts and restricted GPU workers have independent slots, tokens and mounts",()=>{
  const env=multiWorkerEnvironment(), placement=JSON.parse(env.SCRIPTARR_WARDEN_TOPOLOGY);
  placement.hosts[1].services.push("scriptarr-qdrant","scriptarr-ai-primary");
  placement.hosts[2].services.push("scriptarr-ai-desktop");
  placement.hosts.push({id:"na-west-2",address:"192.168.50.14",agentUrl:"https://192.168.50.14:4401",
    services:["scriptarr-raven-worker-na-west-2","scriptarr-ai-public"]});
  env.SCRIPTARR_WARDEN_TOPOLOGY=JSON.stringify(placement);
  const extra=JSON.parse(env.SCRIPTARR_RAVEN_WORKERS);
  extra["scriptarr-raven-worker-local-pc"].chapterConcurrency=3;
  extra["scriptarr-raven-worker-na-west-2"]={...extra["scriptarr-raven-worker-local-pc"],chapterConcurrency:1,
    serviceToken:"separate-webp",scratchVolume:"scriptarr-west-2"};
  env.SCRIPTARR_RAVEN_WORKERS=JSON.stringify(extra);
  env.SCRIPTARR_RAVEN_WORKER_CHAPTER_CONCURRENCY="3";
  env.SCRIPTARR_AI_WORKER_IMAGE="repo/worker@sha256:"+"a".repeat(64);
  env.SCRIPTARR_AI_VULKAN_IMAGE="repo/vulkan@sha256:"+"b".repeat(64);
  env.SCRIPTARR_VECTOR_KEY="z".repeat(48);
  for(const role of ["PRIMARY","DESKTOP","PUBLIC"]) {
    env["SCRIPTARR_AI_"+role+"_MODELS"]="/isolated/models";
    env["SCRIPTARR_AI_"+role+"_CA"]="/isolated/tls/ca.crt";
    env["SCRIPTARR_AI_"+role+"_TOKEN"]=role.repeat(8);
  }
  const plan=resolveServicePlan({env});
  assert.equal(find(plan,"scriptarr-vault").env.SCRIPTARR_RAVEN_WEBP_POOL_CAPACITY,"7");
  for(const service of ["scriptarr-ai-desktop","scriptarr-ai-public","scriptarr-ai-primary","scriptarr-qdrant"])
    assert.deepEqual(find(plan,service).publishedPorts,[]);
  const child=resolveServicePlan({env:{...env,SCRIPTARR_WARDEN_HOST_ID:"na-west-2"}});
  assert.equal(child.services.length,2);
  assert.equal(child.installMode,"worker-only");
  assert.equal(find(child,"scriptarr-ai-public").env.VECTOR_KEY,undefined);
  assert.ok(find(child,"scriptarr-ai-public").extraArgs.includes("/dev/dri/renderD128:/dev/dri/renderD128"));
  assert.equal(find(child,"scriptarr-raven-worker-na-west-2").env.SCRIPTARR_RAVEN_WORKER_CHAPTER_CONCURRENCY,"1");
  assert.throws(()=>resolveServicePlan({env:{...env,SCRIPTARR_AI_PUBLIC_TOKEN:env.SCRIPTARR_AI_PRIMARY_TOKEN}}));
});

test("multiple workers retain legacy identity, separate quotas and credentials, and three global lanes", () => {
  const plan = resolveServicePlan({env: multiWorkerEnvironment()}), vault = find(plan, "scriptarr-vault"), sage = find(plan, "scriptarr-sage");
  assert.equal(vault.env.SCRIPTARR_RAVEN_WEBP_POOL_CAPACITY, "3");
  assert.deepEqual(JSON.parse(vault.env.SCRIPTARR_RAVEN_WEBP_WORKER_LIMITS), {ai: 2, "local-pc": 1});
  assert.deepEqual(JSON.parse(sage.env.SCRIPTARR_RAVEN_WORKER_IDENTITIES), {"scriptarr-raven-worker": "ai", "scriptarr-raven-worker-local-pc": "local-pc"});
  assert.equal(JSON.parse(sage.env.SCRIPTARR_SERVICE_TOKENS)["scriptarr-raven-worker-local-pc"], "isolated-local-credential");
  assert.equal(JSON.parse(vault.env.SCRIPTARR_SERVICE_TOKENS)["scriptarr-raven-worker-local-pc"], undefined);
  assert.equal(find(plan, "scriptarr-raven-worker").env.SCRIPTARR_RAVEN_WORKER_ID, "ai");
  const rollback = resolveServicePlan({env: {...multiWorkerEnvironment(), SCRIPTARR_RAVEN_WEBP_POOL_CAPACITY: "2"}});
  assert.equal(find(rollback, "scriptarr-vault").env.SCRIPTARR_RAVEN_WEBP_POOL_CAPACITY, "2");
  const duplicate = JSON.parse(multiWorkerEnvironment().SCRIPTARR_RAVEN_WORKERS);
  duplicate["scriptarr-raven-worker-local-pc"].serviceToken = environment().SCRIPTARR_RAVEN_WORKER_SERVICE_TOKEN;
  assert.throws(() => resolveServicePlan({env: {...multiWorkerEnvironment(), SCRIPTARR_RAVEN_WORKERS: JSON.stringify(duplicate)}}), /distinct/);
  assert.throws(() => resolveServicePlan({env: {...multiWorkerEnvironment(), SCRIPTARR_RAVEN_WEBP_POOL_CAPACITY: "4"}}), /assigned lanes/);
});

test("six and seven lane plans bound resources while managed Vault configuration remains stable", () => {
  const env = {...multiWorkerEnvironment(), SCRIPTARR_RAVEN_WEBP_MANAGED_CAPACITY: "true", SCRIPTARR_RAVEN_WORKER_CHAPTER_CONCURRENCY: "3"};
  const extras = JSON.parse(env.SCRIPTARR_RAVEN_WORKERS); extras["scriptarr-raven-worker-local-pc"].chapterConcurrency = 3; env.SCRIPTARR_RAVEN_WORKERS = JSON.stringify(extras);
  const six = resolveServicePlan({env}), seven = resolveServicePlan({env: {...env, SCRIPTARR_RAVEN_WORKER_CHAPTER_CONCURRENCY: "4"}});
  assert.deepEqual(find(six, "scriptarr-vault").env, find(seven, "scriptarr-vault").env);
  assert.equal(find(six, "scriptarr-vault").env.SCRIPTARR_RAVEN_WEBP_MANAGED_CAPACITY, "true");
  for (const worker of [find(six, "scriptarr-raven-worker"), find(six, "scriptarr-raven-worker-local-pc")]) assert.deepEqual(worker.extraArgs.slice(0, 6), ["--cpus", "6", "--memory", "8g", "--memory-swap", "8g"]);
  assert.deepEqual(find(seven, "scriptarr-raven-worker").extraArgs.slice(0, 6), ["--cpus", "8", "--memory", "10g", "--memory-swap", "10g"]);
  assert.throws(() => resolveServicePlan({env: {...env, SCRIPTARR_RAVEN_WEBP_POOL_CAPACITY: "9"}}), /capacity/);
});

test("broker drain survives a lost response and finishes publication before replacement can proceed", async () => {
  const env = {...multiWorkerEnvironment(), SCRIPTARR_RAVEN_WEBP_MANAGED_CAPACITY: "true"};
  let clock = Date.now(), loseResponse = true, publishDuringWait = false;
  const store = createConversionJobs({repository: createMemoryConversionRepository({now: () => clock}), managedCapacity: true, now: () => clock, publishChapter: async (_tx, _job, chapter) => chapter});
  const transport = async (url, options) => {
    assert.equal(options.headers.Authorization, "Bearer isolated-WARDEN-credential");
    const route = new URL(url).pathname.split("raven-ingest")[1], body = options.body ? JSON.parse(options.body) : null;
    try {
      const result = route === "/pool" ? await store.getConversionPool() : route === "/control/plan" ? await store.applyConversionPlan(body) : await store.controlConversionWorker(body);
      if (route === "/control/action" && body.action === "drain" && loseResponse) {loseResponse = false; throw new TypeError("isolated response loss");}
      return Response.json(result);
    } catch (error) { if (error instanceof TypeError) throw error; return Response.json({error: error.message}, {status: error.status || 500}); }
  };
  const request = {workerId: "local-pc", instanceId: "old-instance", claimId: "claim", leaseToken: "L".repeat(40), capabilities: {format: "webp", profileVersion: 1, selfTestPassed: true, chapterConcurrency: 1}};
  let job, leased;
  const runtime = createConversionAdmissionRuntime({env, fetchImpl: transport, now: () => clock, wait: async ms => {
    clock += ms;
    if (!publishDuringWait || !leased) return;
    publishDuringWait = false;
    await store.submitConversionJob(job.jobId, {...request, epoch: leased.lease.epoch, artifact: {sha256: "b".repeat(64), manifestSha256: "c".repeat(64), size: 1, pageCount: 1, segmentCount: 1}});
    await store.publishConversionJob(job.jobId, {epoch: leased.lease.epoch, artifactSha256: "b".repeat(64)});
    await store.completeConversionJob(job.jobId, {epoch: leased.lease.epoch, artifactSha256: "b".repeat(64), chapter: {id: "chapter", ingestStatus: "ready"}});
  }});
  await runtime.syncPlan();
  const policy = store ? (await store.getConversionPool()).control : null;
  assert.ok(policy.configured);
  // MySQL JSON key ordering must not cause a new plan or runtime reload every tick.
  const reorderedEnv = {...env, SCRIPTARR_HOST_METRICS_ROLES: JSON.stringify({"local-pc": "worker", ai: "worker", core: "storage"})};
  const samePlan = createConversionAdmissionRuntime({env: reorderedEnv, fetchImpl: transport});
  await samePlan.syncPlan(); assert.equal((await store.getConversionPool()).control.revision, policy.revision);
  job = await store.createConversionJob({input: {titleId: "title", chapterId: "chapter", sourceFingerprint: {sha256: "a".repeat(64), size: 1}, sourcePageCount: 1, archiveName: "chapter.cbz", entries: ["001.png"]}});
  leased = await store.claimConversionJob(request);
  publishDuringWait = true;
  const descriptor = find(resolveServicePlan({env}), "scriptarr-raven-worker-local-pc"), operation = await runtime.begin(descriptor);
  assert.equal((await store.getConversionJob(job.jobId)).status, "completed");
  assert.equal((await store.getConversionPool()).workers.find(w => w.workerId === "local-pc").state, "drained");
  await store.heartbeatConversionWorker({...request, instanceId: "replacement-instance"});
  await runtime.finish(descriptor, operation);
  assert.equal((await store.getConversionPool()).control.drains["local-pc"], undefined);
});

test("worker replacement preserves owner drains without cancelling live leases", async () => {
  const env = {...multiWorkerEnvironment(), SCRIPTARR_RAVEN_WEBP_MANAGED_CAPACITY: "true"};let clock = Date.now();
  const policy = {revision: 1, configured: true, drains: {"local-pc": {id: "owner-drain", reason: "owner"}}};
  const runtime = createConversionAdmissionRuntime({env, now: () => clock, wait: async () => {clock += 21 * 60000;}, fetchImpl: async () => Response.json({control: policy, workers: []})});
  const descriptor = find(resolveServicePlan({env}), "scriptarr-raven-worker-local-pc");
  await assert.rejects(runtime.begin(descriptor), /owner drain/);
  assert.equal(await runtime.recover(descriptor), null);
  assert.equal(policy.drains["local-pc"].id, "owner-drain");
});

test("a drain timeout retains maintenance ownership and never authorizes deletion", async () => {
  const env = {...multiWorkerEnvironment(), SCRIPTARR_RAVEN_WEBP_MANAGED_CAPACITY: "true"}; let clock = Date.now();
  const policy = {revision: 1, configured: true, drains: {}}, calls = [];
  const runtime = createConversionAdmissionRuntime({env, now: () => clock, wait: async () => {clock += 21 * 60000;}, fetchImpl: async (url, options) => {
    const path = new URL(url).pathname; calls.push(path);
    if (path.endsWith("/action")) {const body = JSON.parse(options.body); policy.drains[body.workerId] = {id: body.requestId, reason: body.reason, targetFingerprint: body.targetFingerprint, previousInstanceId: "old"}; policy.revision++; return Response.json(policy);}
    return Response.json({control: policy, workers: [{workerId: "local-pc", state: "draining", activeJobs: 1}]});
  }});
  const descriptor = find(resolveServicePlan({env}), "scriptarr-raven-worker-local-pc");
  await assert.rejects(runtime.begin(descriptor), /timed out.*preserved/);
  assert.equal(policy.drains["local-pc"].reason, "maintenance");
  assert(calls.every(path => /\/(pool|action)$/.test(path)));
});

test("host sampler reports deltas and numeric worker memory without process or activity data", async () => {
  let sampled = 0;
  const sample = createHostMetricsSampler({workerNames: ["scriptarr-raven-worker"], read: async path => path.endsWith("meminfo") ? "MemAvailable: 16777216 kB\n" : ++sampled === 1 ? "cpu 100 0 20 800 80 0 0 0\n" : "cpu 130 0 30 840 100 0 0 0\n", docker: async args => {
    assert.deepEqual(args.slice(0, 3), ["stats", "--no-stream", "--format"]); return {stdout: '{"MemPerc":"24.5%"}\n'};
  }});
  assert.equal(await sample(), null); const result = await sample();
  assert.deepEqual(result, {cpuPercent: 40, ioWaitPercent: 20, availableMemoryBytes: 16 * 1024 ** 3, workerMemoryRatio: .245});
});

test("default telemetry responsibility excludes a separate bot/model host without conversion workers", async () => {
  const env = {...multiWorkerEnvironment(), SCRIPTARR_RAVEN_WEBP_MANAGED_CAPACITY: "true"}, placement = JSON.parse(env.SCRIPTARR_WARDEN_TOPOLOGY);
  placement.hosts[1].services = ["scriptarr-raven-worker"];
  placement.hosts.push({id: "bots", address: "192.168.50.9", agentUrl: "https://192.168.50.9:4401", services: ["scriptarr-oracle", "scriptarr-portal"]});
  env.SCRIPTARR_WARDEN_TOPOLOGY = JSON.stringify(placement);
  let saved;
  const fetchImpl = async (url, options) => {
    if (url.endsWith("/pool")) return Response.json({control: {revision: 0, configured: false}});
    saved = JSON.parse(options.body); return Response.json({revision: 1});
  };
  await createConversionAdmissionRuntime({env, fetchImpl}).syncPlan();
  assert.deepEqual(saved.hostRoles, {core: "storage", ai: "worker", "local-pc": "worker"});
  const background = createConversionAdmissionRuntime({env: {...env, SCRIPTARR_WARDEN_HOST_ID: "bots"}, fetchImpl: async () => assert.fail("A non-conversion host must not submit worker telemetry"), sampleHost: async () => assert.fail("No worker counters exist here")});
  const stop = background.start(); await new Promise(resolve => setTimeout(resolve, 10)); stop();
});

test("conversion control honors a deployment's configured Sage port", async () => {
  const env = {...multiWorkerEnvironment(), SCRIPTARR_RAVEN_WEBP_MANAGED_CAPACITY: "true", SCRIPTARR_SAGE_PORT: "3904"};
  const runtime = createConversionAdmissionRuntime({env, fetchImpl: async (url, options) => {
    assert.equal(new URL(url).port, "3904");
    return Response.json(options.body ? {revision: 1} : {control: {revision: 0, configured: false}});
  }});
  await runtime.syncPlan();
});

test("worker-only steward needs no database, Discord, coordinator, or provider credentials", () => {
  const all = multiWorkerEnvironment("local-pc");
  const env = Object.fromEntries(Object.entries(all).filter(([key]) => ["SCRIPTARR_WARDEN_TOPOLOGY", "SCRIPTARR_WARDEN_HOST_ID", "SCRIPTARR_DATA_ROOT", "SCRIPTARR_WARDEN_SERVICE_TOKEN", "SCRIPTARR_RAVEN_WORKERS"].includes(key)));
  const plan = resolveServicePlan({env});
  assert.equal(plan.installMode, "worker-only");
  assert.equal(plan.services.length, 1);
  assert.deepEqual(Object.keys(plan.serviceTokens), ["scriptarr-warden"]);
  const worker = plan.services[0];
  assert.equal(worker.name, "scriptarr-raven-worker-local-pc");
  assert.equal(worker.env.SCRIPTARR_RAVEN_WORKER_ID, "local-pc");
  assert.deepEqual(worker.mounts[0], {hostPath: "scriptarr-local-worker-scratch", containerPath: "/work", type: "volume"});
  assert.deepEqual(worker.publishedPorts, []);
  assert.equal(worker.extraArgs[1], "2");
  assert.equal(worker.extraArgs[3], "4g");
  assert.equal(Object.keys(worker.env).some(key => /MYSQL|WARDEN|DISCORD|VPN|NVIDIA|SERVICE_TOKENS/.test(key)), false);
});

test("an offline optional desktop does not fail core health or remove the server worker", async () => {
  const calls = [], local = {getBootstrap: () => ({services: []}), getRuntime: async () => ({warden: {dockerSocketAvailable: true}, managedServices: []}),
    getHealth: async () => ({ok: true}), getUpdates: async () => ({})};
  const client = {request: async (host, route, options) => {
    calls.push({hostId: host.id, route, body: options?.body});
    if (host.id === "local-pc") throw new Error("Desktop asleep");
    if (route === "/api/runtime") return {warden: {dockerSocketAvailable: true}, managedServices: [{name: "scriptarr-raven-worker", running: true, health: "healthy", managed: true}]};
    return {services: []};
  }};
  const runtime = createClusterRuntime({env: multiWorkerEnvironment(), local, client});
  const observed = await runtime.getRuntime();
  assert.equal(observed.degraded, false); assert.equal(observed.ingestDegraded, false);
  const health = await runtime.getHealth();
  assert.equal(health.ok, true); assert.equal(health.degraded, false); assert.equal(health.ingestDegraded, false);
  assert.equal(observed.hosts.find(host => host.hostId === "local-pc").available, false);
  const updated = await runtime.installUpdates(["scriptarr-raven-worker-local-pc"]);
  assert.equal(updated.ok, false);
  assert.deepEqual(calls.at(-1), {hostId: "local-pc", route: "/api/updates/install", body: {services: ["scriptarr-raven-worker-local-pc"]}});
});

test("unassigned optional workers leave WebP conversion waiting without local encoding or extra TLS grants", () => {
  const single = resolveServicePlan({env: {SCRIPTARR_GPU_HINT: "cpu", SCRIPTARR_RAVEN_AVIF_ENCODER: "nvenc", SCRIPTARR_RAVEN_REMOTE_INGEST_REQUIRED: "false"}});
  assert.equal(find(single, "scriptarr-raven-worker"), undefined);
  assert.equal(find(single, "scriptarr-raven").env.SCRIPTARR_RAVEN_REMOTE_INGEST_REQUIRED, "true");
  assert.equal(find(single, "scriptarr-raven").env.SCRIPTARR_RAVEN_AVIF_ENCODER, "cpu");
  const withoutWorker = structuredClone(topology);
  withoutWorker.hosts[1].services.pop();
  const plan = resolveServicePlan({env: {...environment(), SCRIPTARR_WARDEN_TOPOLOGY: JSON.stringify(withoutWorker)}});
  assert.equal(find(plan, "scriptarr-raven-worker"), undefined);
  assert.equal(find(plan, "scriptarr-sage").env.SCRIPTARR_SAGE_WORKER_TLS_PORT, undefined);
  assert.equal(find(plan, "scriptarr-raven").env.SCRIPTARR_RAVEN_REMOTE_INGEST_REQUIRED, "true");
});

test("only the remote steward owns the worker and shares the Raven artifact without granting shared storage", () => {
  const core = resolveServicePlan({env: environment()}), ai = resolveServicePlan({env: environment("ai")});
  assert.equal(core.services.some(service => service.name === "scriptarr-raven-worker"), false);
  assert.equal(ai.services.some(service => service.name === "scriptarr-raven"), false);
  const worker = find(ai, "scriptarr-raven-worker"), raven = find(core, "scriptarr-raven");
  assert.equal(worker.image, raven.image);
  assert.equal(worker.hostId, "ai");
  assert.equal(worker.optional, true);
  assert.match(worker.healthCheck.command, /grep -Eq.*ready/);
  assert.equal(worker.env.SCRIPTARR_RAVEN_ROLE, "ingest-worker");
  assert.equal(raven.env.SCRIPTARR_RAVEN_ROLE, "coordinator");
  assert.equal(raven.env.SCRIPTARR_RAVEN_REMOTE_INGEST_REQUIRED, "true");
  assert.equal(worker.env.SCRIPTARR_RAVEN_WORKER_ID, "ai");
  assert.deepEqual(worker.publishedPorts, []);
  assert.deepEqual(worker.mounts.map(mount => mount.containerPath), ["/work", "/app/logs", "/app/worker-tls/ca.crt"]);
  assert.equal(worker.mounts[2].readOnly, true);
  assert.equal(worker.env.SCRIPTARR_SERVICE_TOKEN, environment().SCRIPTARR_RAVEN_WORKER_SERVICE_TOKEN);
  assert.equal(Object.keys(worker.env).some(key => /MYSQL|VAULT|WARDEN|DISCORD|NVIDIA|VPN|SERVICE_TOKENS/.test(key)), false);
  assert.equal(worker.extraArgs.some(arg => /NET_ADMIN|gpus|docker.sock|net\/tun|nvidia/.test(arg)), false);
});

test("worker CPU/memory/JVM and single-job WebP policy cannot be overridden by host GPU or concurrency hints", () => {
  const worker = find(resolveServicePlan({env: {...environment("ai"), JAVA_TOOL_OPTIONS: "-Xmx16g", SCRIPTARR_RAVEN_WEBP_THREADS: "32",
    SCRIPTARR_RAVEN_WEBP_PAGE_CONCURRENCY: "8"}}), "scriptarr-raven-worker");
  assert.deepEqual(worker.extraArgs, ["--cpus", "2", "--memory", "4g", "--memory-swap", "4g", "--runtime", "runc", "--cap-drop", "ALL"]);
  assert.match(worker.env.JAVA_TOOL_OPTIONS, /-Xmx1536m/);
  assert.equal(worker.env.SCRIPTARR_RAVEN_WEBP_THREADS, "2");
  assert.equal(worker.env.SCRIPTARR_RAVEN_WEBP_PAGE_CONCURRENCY, "1");
  assert.equal(worker.env.SCRIPTARR_RAVEN_WORKER_CHAPTER_CONCURRENCY, "1");
  assert.equal(worker.env.SCRIPTARR_RAVEN_DERIVED_IMAGE_FORMAT, "webp");
  assert.equal(worker.env.SCRIPTARR_RAVEN_WEBP_QUALITY, "85");
  assert.equal(worker.env.SCRIPTARR_RAVEN_WEBP_METHOD, "4");
  const valid = {HostConfig: {NanoCpus: 2e9, Memory: 4 * 1024 ** 3, MemorySwap: 4 * 1024 ** 3}};
  assert.equal(resourceLimitsMatchExtraArgs(worker.extraArgs, valid), true);
  for (const key of ["NanoCpus", "Memory", "MemorySwap"]) {
    const bad = structuredClone(valid); bad.HostConfig[key] *= 2;
    assert.equal(resourceLimitsMatchExtraArgs(worker.extraArgs, bad), false);
  }
});

test("two chapter lanes share one authoritative deployment bound without changing output or GPU isolation", () => {
  const plan = resolveServicePlan({env: {...environment("ai"), SCRIPTARR_RAVEN_WORKER_CHAPTER_CONCURRENCY: "2"}});
  const worker = find(plan, "scriptarr-raven-worker"), vault = find(plan, "scriptarr-vault");
  assert.equal(vault.env.SCRIPTARR_RAVEN_WEBP_POOL_CAPACITY, "2");
  assert.equal(worker.env.SCRIPTARR_RAVEN_WORKER_CHAPTER_CONCURRENCY, "2");
  assert.deepEqual(worker.extraArgs, ["--cpus", "4", "--memory", "6g", "--memory-swap", "6g", "--runtime", "runc", "--cap-drop", "ALL"]);
  assert.match(worker.env.JAVA_TOOL_OPTIONS, /ActiveProcessorCount=4/);
  assert.equal(worker.env.SCRIPTARR_RAVEN_WEBP_PAGE_CONCURRENCY, "1");
  assert.equal(worker.env.SCRIPTARR_RAVEN_WEBP_QUALITY, "85");
  assert.equal(worker.env.SCRIPTARR_RAVEN_WEBP_METHOD, "4");
  assert.equal(find(resolveServicePlan({env: environment()}), "scriptarr-vault").env.SCRIPTARR_RAVEN_WEBP_POOL_CAPACITY, "1");
  for (const value of ["0", "5", "8", "2.0", "invalid"]) assert.throws(() => resolveServicePlan({env: {...environment(), SCRIPTARR_RAVEN_WORKER_CHAPTER_CONCURRENCY: value}}), /concurrency/);
});

test("worker token reaches only Sage and TLS is exact-file/read-only with unchanged ordinary ports", () => {
  const plan = resolveServicePlan({env: environment()}), sage = find(plan, "scriptarr-sage");
  assert.equal(JSON.parse(sage.env.SCRIPTARR_SERVICE_TOKENS)["scriptarr-raven-worker"], environment().SCRIPTARR_RAVEN_WORKER_SERVICE_TOKEN);
  for (const name of ["scriptarr-vault", "scriptarr-portal"]) {
    assert.equal(JSON.parse(find(plan, name).env.SCRIPTARR_SERVICE_TOKENS)["scriptarr-raven-worker"], undefined);
  }
  assert.deepEqual(sage.publishedPorts, [{hostIp: "192.168.50.6", hostPort: 3004, containerPort: 3004}, {hostIp: "192.168.50.6", hostPort: 3444, containerPort: 3444}]);
  assert.deepEqual(sage.mounts.filter(mount => mount.readOnly).map(mount => mount.containerPath), ["/app/worker-tls/server.crt", "/app/worker-tls/server.key"]);
  assert.equal(sage.env.SCRIPTARR_SAGE_WORKER_TLS_CERT_FILE, "/app/worker-tls/server.crt");
  assert.equal(sage.env.SCRIPTARR_SAGE_WORKER_TLS_KEY_FILE, "/app/worker-tls/server.key");
  const oracle = find(resolveServicePlan({env: environment("ai")}), "scriptarr-oracle");
  assert.equal(oracle.env.SCRIPTARR_SAGE_BASE_URL, "http://192.168.50.6:3004");
  assert.deepEqual(oracle.extraArgs, ["--runtime", "nvidia", "--gpus", "all", "--cpus", "4", "--memory", "8g"]);
  assert.equal(find(plan, "scriptarr-raven").extraArgs.includes("NET_ADMIN"), true);
});

test("unsafe credentials, HTTP/foreign broker, TLS key sharing and malformed certificate paths fail before Docker", () => {
  for (const override of [
    {SCRIPTARR_RAVEN_WORKER_SERVICE_TOKEN: ""}, {SCRIPTARR_RAVEN_WORKER_SERVICE_TOKEN: "worker-dev-token"},
    {SCRIPTARR_RAVEN_WORKER_SERVICE_TOKEN: environment().SCRIPTARR_RAVEN_SERVICE_TOKEN},
    {SCRIPTARR_RAVEN_WORKER_SAGE_BASE_URL: "http://192.168.50.6:3444"},
    {SCRIPTARR_RAVEN_WORKER_SAGE_BASE_URL: "https://192.168.50.7:3444"},
    {SCRIPTARR_RAVEN_WORKER_SAGE_BASE_URL: "https://192.168.50.6:3444/anything"},
    {SCRIPTARR_RAVEN_WORKER_CA_FILE: "ca.crt"}, {SCRIPTARR_RAVEN_WORKER_CA_FILE: "/private/server.key"},
    {SCRIPTARR_SAGE_WORKER_TLS_KEY_FILE: "key"}, {SCRIPTARR_SAGE_WORKER_TLS_PORT: "3004"},
    {SCRIPTARR_WARDEN_TLS_KEY_FILE: environment().SCRIPTARR_SAGE_WORKER_TLS_KEY_FILE}
  ]) assert.throws(() => resolveServicePlan({env: {...environment(), ...override}}));
  const duplicate = structuredClone(topology); duplicate.hosts[0].services.push("scriptarr-raven-worker");
  assert.throws(() => resolveServicePlan({env: {...environment(), SCRIPTARR_WARDEN_TOPOLOGY: JSON.stringify(duplicate)}}), /duplicate ownership/);
  const local = structuredClone(topology); local.hosts[1].services.pop(); local.hosts[0].services.push("scriptarr-raven-worker");
  assert.throws(() => resolveServicePlan({env: {...environment(), SCRIPTARR_WARDEN_TOPOLOGY: JSON.stringify(local)}}), /remote host/);
});

test("worker image can be pinned independently while defaulting to the coordinator image", () => {
  const coordinatorPin = "registry/raven@sha256:" + "a".repeat(64), workerPin = "registry/raven@sha256:" + "b".repeat(64);
  const env = {...environment(), SCRIPTARR_RAVEN_IMAGE: coordinatorPin};
  assert.equal(find(resolveServicePlan({env}), "scriptarr-raven-worker").image, coordinatorPin);
  assert.equal(find(resolveServicePlan({env: {...env, SCRIPTARR_RAVEN_WORKER_IMAGE: workerPin}}), "scriptarr-raven-worker").image, workerPin);
});

test("unhealthy optional worker does not fail sibling initialization or trigger repeated recreations", async () => {
  const rows = new Map(), created = [], removed = [];
  let permitRepair = false;
  const runtime = createManagedStackRuntime({env: {}, logger: {info() {}, warn() {}, error() {}, debug() {}},
    resolvePlan: () => ({mysql: {mode: "external"}, services: [
      {name: "scriptarr-portal", containerName: "portal", image: "portal:test", env: {}},
      {name: "scriptarr-raven-worker", containerName: "worker", image: "raven:test", env: {}, optional: true,
        mounts: [{hostPath: "/isolated/ca.crt", containerPath: "/app/worker-tls/ca.crt", readOnly: true}]}
    ]}),
    dockerOps: {
      dockerSocketAvailable: async () => true, ensureDockerNetwork: async () => ({created: false}),
      inspectDockerContainer: async name => rows.get(name) || null, listContainersByLabel: async () => [],
      runDetachedContainer: async options => {
        created.push(options.name);
        rows.set(options.name, {Config: {Image: options.image, Env: [], Labels: options.labels},
          State: {Running: true, Status: "running", Health: {Status: options.name === "worker" ? "unhealthy" : "healthy"}},
          Mounts: (options.mounts || []).map(mount => ({Type: "bind", Source: mount.hostPath, Destination: mount.containerPath, RW: !mount.readOnly})),
          HostConfig: {RestartPolicy: {Name: "unless-stopped"}, CapDrop: ["ALL"]}});
      },
      waitForContainerHealthy: async name => { if (name === "worker") throw new Error("Optional encoder not ready"); },
      removeDockerContainer: async name => { assert.equal(permitRepair, true, "Must not recreate a matching unhealthy worker"); removed.push(name); rows.delete(name); },
      startDockerContainer: async () => assert.fail("Must not restart a running worker")
    }});
  await runtime.initialize();
  await runtime.initialize();
  const snapshot = runtime.getStatusSnapshot();
  assert.equal(snapshot.warden.lastError, null);
  assert.equal(snapshot.managedServices.find(service => service.name === "scriptarr-raven-worker").optional, true);
  assert.deepEqual(created, ["portal", "worker"]);
  assert.deepEqual(removed, []);
  permitRepair = true;
  rows.get("worker").Mounts[0].RW = true;
  await assert.rejects(runtime.reconcileSelectedServices(["scriptarr-raven-worker"]), /Optional encoder not ready/);
  assert.deepEqual(removed, ["worker"]);
  assert.equal(rows.get("worker").Mounts[0].RW, false);
});

test("remote ingest degradation preserves core health and worker updates route only to their Docker owner", async () => {
  const calls = [];
  const local = {getBootstrap: () => ({services: []}), getRuntime: async () => ({warden: {dockerSocketAvailable: true}, managedServices: []}),
    getHealth: async () => ({ok: true}), getUpdates: async () => ({}), installUpdates: async () => assert.fail("Worker must not be installed on core")};
  const client = {request: async (host, route, options) => {
    calls.push({hostId: host.id, route, body: options?.body});
    if (route === "/api/runtime") return {warden: {dockerSocketAvailable: true}, managedServices: [{name: "scriptarr-raven-worker", running: true, health: "unhealthy", managed: true}]};
    return {services: [{name: "scriptarr-raven-worker"}], job: {status: "running"}};
  }};
  const runtime = createClusterRuntime({env: environment(), local, client});
  assert.equal((await runtime.getRuntime()).ingestDegraded, true);
  assert.equal((await runtime.getHealth()).ok, true);
  assert.equal((await runtime.getHealth()).ingestDegraded, true);
  assert.equal((await runtime.installUpdates(["scriptarr-raven-worker"])).ok, true);
  assert.deepEqual(calls.at(-1), {hostId: "ai", route: "/api/updates/install", body: {services: ["scriptarr-raven-worker"]}});
  const without = structuredClone(topology); without.hosts[1].services.pop();
  const legacy = createClusterRuntime({env: {...environment(), SCRIPTARR_WARDEN_TOPOLOGY: JSON.stringify(without)}, local, client});
  assert.equal((await legacy.getRuntime()).ingestDegraded, true);
  assert.equal((await legacy.getHealth()).ingestDegraded, true);
  assert.equal((await legacy.getHealth()).ok, true);
  await assert.rejects(legacy.installUpdates(["scriptarr-raven-worker"]), /assigned first-party/);
  const foreign = createClusterRuntime({env: environment(), local, client: {request: async () => ({warden: {dockerSocketAvailable: true},
    managedServices: [{name: "scriptarr-raven-worker", running: true, health: "healthy", managed: false}]})}});
  assert.equal((await foreign.getRuntime()).ingestDegraded, true);
});


test("empty telemetry overrides keep full host coverage and incomplete role changes are rejected", async () => {
  const env = {...multiWorkerEnvironment(), SCRIPTARR_RAVEN_WEBP_MANAGED_CAPACITY: "true", SCRIPTARR_HOST_METRICS_ROLES: "{}"};
  let plan;
  await createConversionAdmissionRuntime({env, fetchImpl: async (_url, options) => {
    if (!options.body) return Response.json({control: {revision: 0}});
    plan = JSON.parse(options.body); return Response.json({});
  }}).syncPlan();
  assert.deepEqual(plan.hostRoles, {core: "storage", ai: "worker", "local-pc": "worker"});
  await assert.rejects(createConversionAdmissionRuntime({env: {...env, SCRIPTARR_HOST_METRICS_ROLES: '{"core":"worker"}'}, fetchImpl: async () => Response.json({})}).syncPlan(), /Telemetry must cover/);
});

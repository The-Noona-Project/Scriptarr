import {createHash, randomUUID, timingSafeEqual} from "node:crypto";
import {conversionCapacity, conversionWorkerLimits} from "./conversionWorkers.mjs";
import {createConversionControl} from "./conversionControl.mjs";
import {conversionPressure, recordConversionTelemetry} from "./conversionTelemetry.mjs";
import {publicationMetric, summarizePublications, PUBLICATION_WINDOW_MS} from "./conversionPublicationMetrics.mjs";
import {createTitleAffinity} from "./conversionTitleAffinity.mjs";
import {reserveConversionTitle} from "./conversionTitleScheduling.mjs";

export const CONVERSION_LEASE_MS = 120000;
const LEASE_RENEW_SECONDS = 20;
const ACTIVE = new Set(["running", "result-ready", "publishing"]);
const PRIORITIES = {interactive: 0, bulk: 10, migration: 100};
const hash = value => createHash("sha256").update(value).digest("hex");
const copy = value => value == null ? value : structuredClone(value);
const text = value => typeof value === "string" ? value.trim() : "";
const fail = (status, code, message) => { throw Object.assign(new Error(message), {status, code}); };
const integer = (value, name, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) => {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) fail(400, "CONVERSION_INVALID", `Invalid ${name}.`);
  return value;
};
const identifier = (value, name) => {
  const result = text(value);
  if (!/^[a-zA-Z0-9_.:-]{1,160}$/.test(result)) fail(400, "CONVERSION_INVALID", `Invalid ${name}.`);
  return result;
};
const sha = (value, name) => {
  const result = text(value).toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(result)) fail(400, "CONVERSION_INVALID", `Invalid ${name}.`);
  return result;
};
const canonical = value => value == null || typeof value !== "object" ? JSON.stringify(value)
  : Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
    : `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
const secretHash = value => {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(value)) fail(400, "CONVERSION_INVALID", "A random lease token is required.");
  return hash(value);
};
const sameSecret = (left, right) => typeof left === "string" && typeof right === "string"
  && left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right));
const publicJob = job => job ? Object.fromEntries(Object.entries(copy(job)).filter(([key]) => !key.startsWith("_"))) : null;
const conflict = message => fail(409, "CONVERSION_FENCE_CONFLICT", message);
const ownerValue = value => {
  const owner = copy(value || {});
  if (!owner || typeof owner !== "object" || Array.isArray(owner) || Buffer.byteLength(JSON.stringify(owner)) > 65536) fail(400, "CONVERSION_INVALID", "Invalid conversion owner.");
  return owner;
};
const priorityValue = value => {
  if (typeof value !== "string" || !Object.hasOwn(PRIORITIES, value)) fail(400, "CONVERSION_INVALID", "Invalid conversion priority.");
  return value;
};

/** Normalize immutable chapter conversion inputs and derive its content identity. */
export const normalizeConversionSpec = body => {
  const input = body?.input || body?.spec?.input || {};
  const supplied = body?.profile || body?.spec?.profile || {};
  const profile = {
    format: "webp", quality: 85, method: 4, threads: 2, pageConcurrency: 1,
    maxDimension: 16383, segmentationVersion: 1,
    ...supplied
  };
  const expectedKeys = ["format", "quality", "method", "threads", "pageConcurrency", "maxDimension", "segmentationVersion"];
  if (Object.keys(profile).some(key => !expectedKeys.includes(key)) || profile.format !== "webp"
    || profile.quality !== 85 || profile.method !== 4 || profile.threads !== 2 || profile.pageConcurrency !== 1
    || profile.maxDimension !== 16383 || ![1, 2].includes(profile.segmentationVersion)) {
    fail(400, "CONVERSION_INVALID", "Unsupported conversion profile.");
  }
  const archiveName = text(input.archiveName);
  if (!archiveName || archiveName.length > 512 || /[\\/\0\r\n]/.test(archiveName) || !archiveName.toLowerCase().endsWith(".cbz")) fail(400, "CONVERSION_INVALID", "Invalid archive name.");
  const entries = input.entries;
  if (!Array.isArray(entries) || entries.length !== input.sourcePageCount || new Set(entries).size !== entries.length
    || entries.some(name => typeof name !== "string" || !name || name.length > 2048 || /[\\\0\r\n]/.test(name)
      || name.startsWith("/") || /^[a-z]:/i.test(name) || name.split("/").some(part => part === ".." || part === "."))) {
    fail(400, "CONVERSION_INVALID", "Ordered ZIP image entries are required.");
  }
  const orderingIdentity = {};
  const hasVersion = Object.hasOwn(input, "contentIdentityVersion"), hasOrder = Object.hasOwn(input, "orderedEntriesSha256");
  if (hasVersion !== hasOrder) fail(400, "CONVERSION_INVALID", "Both content identity fields are required.");
  if (hasVersion) {
    if (input.contentIdentityVersion !== 2) fail(400, "CONVERSION_INVALID", "Unsupported content identity version.");
    const orderedEntriesSha256 = sha(input.orderedEntriesSha256, "ordered entries SHA256");
    if (orderedEntriesSha256 !== hash(JSON.stringify(entries))) fail(400, "CONVERSION_INVALID", "The ordered entries digest does not match the input pages.");
    orderingIdentity.contentIdentityVersion = 2;
    orderingIdentity.orderedEntriesSha256 = orderedEntriesSha256;
  }
  const normalizedInput = {
    titleId: identifier(input.titleId, "title id"), chapterId: identifier(input.chapterId, "chapter id"),
    sourceFingerprint: {sha256: sha(input.sourceFingerprint?.sha256, "source SHA256"), size: integer(input.sourceFingerprint?.size, "source size", 1, 20 * 1024 ** 3)},
    sourcePageCount: integer(input.sourcePageCount, "logical page count", 1, 100000), archiveName, entries: [...entries], ...orderingIdentity
  };
  const profileHash = hash(canonical(profile));
  const jobId = `raven_webp_${hash(canonical({titleId: normalizedInput.titleId, chapterId: normalizedInput.chapterId, sourceSha256: normalizedInput.sourceFingerprint.sha256, profile, ...orderingIdentity}))}`;
  if (body.jobId && body.jobId !== jobId) fail(409, "CONVERSION_ID_CONFLICT", "The conversion id does not match its immutable inputs.");
  const owner = ownerValue(body.owner || body.spec?.owner);
  const priority = priorityValue(body.priority || owner.kind || "interactive");
  return {jobId, priority, profileHash, specHash: hash(canonical({input: normalizedInput, profile})), spec: {input: normalizedInput, profile, owner}};
};

const artifactValue = (value, job) => ({
  sha256: sha(value?.sha256, "artifact SHA256"), manifestSha256: sha(value?.manifestSha256, "manifest SHA256"),
  size: integer(value?.size, "artifact size", 1, 20 * 1024 ** 3),
  pageCount: integer(value?.pageCount, "artifact logical pages", job.spec.input.sourcePageCount, job.spec.input.sourcePageCount),
  ...(value?.segmentCount == null ? {} : {segmentCount: integer(value.segmentCount, "segment count", job.spec.input.sourcePageCount, 1000000)})
});

/** Validate the immutable reader manifest against an artifact accepted by this exact content job. */
const publicationValue = (value, job) => {
  if (value == null) return null;
  const publication = {jobId: identifier(value.jobId, "publication job id"), epoch: integer(value.epoch, "publication epoch", 1),
    artifactSha256: sha(value.artifactSha256, "publication artifact SHA256"), manifestSha256: sha(value.manifestSha256, "publication manifest SHA256")};
  const accepted = publication.epoch === job.lease.epoch ? job.result : job._publicationHistory?.[publication.epoch]?.result;
  if (publication.jobId !== job.jobId || publication.artifactSha256 !== accepted?.artifact?.sha256) conflict("The reader publication does not belong to an accepted artifact of this conversion.");
  return publication;
};

/** Retain accepted evidence before cancellation advances its epoch or an explicit retry clears its result. */
const rememberAcceptedPublication = job => {
  if (!job.result?.artifact) return;
  const epoch = job.lease.epoch - (job.status === "cancelled" ? 1 : 0);
  if (epoch < 1) conflict("The accepted publication epoch cannot be recovered.");
  artifactValue(job.result.artifact, job);
  job._publicationHistory ||= {};
  const prior = job._publicationHistory[epoch];
  if (prior && prior.result?.artifact?.sha256 !== job.result.artifact.sha256) conflict("Accepted publication evidence conflicts with its retained history.");
  if (!prior) job._publicationHistory[epoch] = {result: copy(job.result)};
};

/** Create authoritative conversion state transitions over a transactional repository. */
export const createConversionJobs = ({repository, now = Date.now, publishChapter = null, repairChapter = null, capacity = 1, workerLimits = null, managedCapacity = false}) => {
  if (typeof capacity !== "number") throw new Error("Conversion pool capacity must be numeric.");
  conversionCapacity(capacity);
  const limits = conversionWorkerLimits(workerLimits);
  if (limits && capacity > Object.values(limits).reduce((sum, lanes) => sum + lanes, 0)) throw new Error("Conversion pool capacity cannot exceed assigned worker lanes.");
  const time = tx => Number.isFinite(tx.now) ? tx.now : now();
  const affinityEnabled = Boolean(limits && Object.keys(limits).length > 1);
  const controls = createConversionControl({capacity, workerLimits: limits, managed: managedCapacity, now});
  const affinityFor = policy => createTitleAffinity({enabled: Boolean(policy.configuredWorkerLimits && Object.keys(policy.configuredWorkerLimits).length > 1) || affinityEnabled,
    limits: policy.configuredWorkerLimits || limits,
    admissionLimits: Object.fromEntries(Object.keys(policy.configuredWorkerLimits || limits || {}).map(id => [id, controls.admission(policy, id)])), identifier, conflict, now: time});
  const requireJob = async (tx, id) => {
    const job = await tx.get(identifier(id, "job id"));
    if (!job) fail(404, "CONVERSION_NOT_FOUND", "Conversion job not found.");
    return job;
  };
  const assertUnfenced = async (tx, job) => {
    if (await tx.isTitleFenced?.(job.spec.input.titleId, job.spec.owner)) conflict("This content is under maintenance.");
  };
  const epoch = (job, body) => {
    if (integer(body.epoch, "lease epoch", 1) !== job.lease.epoch) conflict("This conversion epoch is no longer current.");
  };
  const workerProof = (job, body) => {
    epoch(job, body);
    if (identifier(body.workerId, "worker id") !== job.lease.workerId || !sameSecret(secretHash(body.leaseToken), job._leaseTokenHash)) conflict("This worker does not own the conversion lease.");
  };
  const liveWorker = (tx, job, body) => {
    workerProof(job, body);
    if (job.status !== "running" || Date.parse(job.lease.expiresAt) <= time(tx)) conflict("The conversion lease expired or is no longer encoding.");
  };
  const save = async (tx, job) => {
    job.updatedAt = new Date(time(tx)).toISOString();
    await tx.put(job);
    return publicJob(job);
  };
  const coordinatorFence = async (tx, job, body, statuses) => {
    epoch(job, body);
    await assertUnfenced(tx, job);
    if (!statuses.includes(job.status)) conflict("The conversion is not in the expected state.");
    if (body.artifactSha256 !== job.result?.artifact?.sha256) conflict("The artifact digest does not match the accepted result.");
  };
  const workerHeartbeat = async (tx, body, {existingOnly = false} = {}) => {
    const workerId = identifier(body.workerId, "worker id");
    const configuredLimits = (await controls.read(tx)).configuredWorkerLimits;
    if (!existingOnly && configuredLimits && !Object.hasOwn(configuredLimits, workerId)) fail(403, "CONVERSION_WORKER_UNASSIGNED", "This worker is not assigned conversion capacity.");
    const previous = await tx.getWorker?.(workerId);
    if (existingOnly && !previous) return;
    const capabilities = body.capabilities || previous?.capabilities || {};
    if (!existingOnly && (capabilities.format !== "webp" || capabilities.profileVersion !== 1 || typeof capabilities.selfTestPassed !== "boolean")) fail(400, "CONVERSION_INVALID", "A real WebP self-test result is required.");
    if (capabilities.chapterConcurrency != null && ![1, 2, 3, 4].includes(capabilities.chapterConcurrency)) fail(400, "CONVERSION_INVALID", "Invalid actual worker lane count.");
    const worker = {workerId, instanceId: identifier(body.instanceId || previous?.instanceId || workerId, "worker instance id"),
      capabilities: {format: capabilities.format, profileVersion: capabilities.profileVersion, selfTestPassed: capabilities.selfTestPassed === true, ...(capabilities.chapterConcurrency != null ? {chapterConcurrency: capabilities.chapterConcurrency} : {})},
      lastSeenAt: new Date(time(tx)).toISOString(), ...(body.hostId || previous?.hostId ? {hostId: identifier(body.hostId || previous.hostId, "host id")} : {})};
    await tx.putWorker?.(worker);
    return worker;
  };
  return {
    async getConversionPool() {
      const snapshot = await repository.pool();
      const current = snapshot.now ?? now();
      const policy = await controls.read({getControl: id => repository.getControl(id)}), telemetry = await repository.getControl("telemetry") || {hosts: {}};
      const workers = policy.managed ? Array.from(new Set([...snapshot.workers.map(w => w.workerId), ...Object.keys(policy.configuredWorkerLimits || {})])).map(workerId => snapshot.workers.find(w => w.workerId === workerId) || {workerId, instanceId: null, lastSeenAt: null, capabilities: {format: "webp", selfTestPassed: false}}) : snapshot.workers;
      return {capacity: policy.capacity, configuredCapacity: policy.configuredCapacity, control: controls.publicPolicy(policy), telemetry: Object.fromEntries(Object.entries(telemetry.hosts).map(([id, row]) => [id, {...row, history: row.history.slice(-10)}])), titleAffinity: affinityEnabled || Boolean(policy.configuredWorkerLimits && Object.keys(policy.configuredWorkerLimits).length > 1), activeJobs: snapshot.jobs.filter(j => j.status === "running" && Date.parse(j.expiresAt) > current).length,
        queuedJobs: snapshot.jobs.filter(j => j.status === "queued" || (j.status === "running" && Date.parse(j.expiresAt) <= current)).length,
        resultReadyJobs: snapshot.jobs.filter(j => j.status === "result-ready").length, publishingJobs: snapshot.jobs.filter(j => j.status === "publishing").length,
        throughput: snapshot.throughput,
        workers: workers.map(w => ({workerId: w.workerId, instanceId: w.instanceId, ready: (!policy.configuredWorkerLimits || Object.hasOwn(policy.configuredWorkerLimits, w.workerId)) && w.capabilities.selfTestPassed === true && Date.parse(w.lastSeenAt) + CONVERSION_LEASE_MS > current,
          capacity: controls.admission(policy, w.workerId), configuredCapacity: policy.configuredWorkerLimits?.[w.workerId] ?? policy.configuredCapacity,
          processCapacity: w.capabilities.chapterConcurrency ?? null,
          state: policy.drains[w.workerId] ? snapshot.jobs.some(j => j.workerId === w.workerId && (j.status === "running" && Date.parse(j.expiresAt) > current || ["result-ready", "publishing"].includes(j.status))) ? "draining" : "drained" : policy.guard?.active ? "guarded" : "ready",
          drain: policy.drains[w.workerId] || null,
          queuedJobs: snapshot.jobs.filter(j => (j.assignedWorkerId || j.workerId) === w.workerId && (j.status === "queued" || j.status === "running" && Date.parse(j.expiresAt) <= current)).length,
          idleReason: policy.drains[w.workerId] ? "Worker is draining; existing chapters may finish." : policy.guard?.active ? policy.guard.reason : !w.capabilities.selfTestPassed ? "Waiting for a successful WebP self-test." : Date.parse(w.lastSeenAt) + CONVERSION_LEASE_MS <= current ? "Worker heartbeat is unavailable." : snapshot.jobs.filter(j => j.workerId === w.workerId && j.status === "running" && Date.parse(j.expiresAt) > current).length >= controls.admission(policy, w.workerId) ? "All admitted lanes are busy." : snapshot.jobs.some(j => (j.assignedWorkerId || j.workerId) === w.workerId && j.status === "queued") ? "Waiting for a free global slot or next claim." : "No queued chapters assigned to this worker; title affinity is preserved.",
          activeJobs: snapshot.jobs.filter(j => j.workerId === w.workerId && j.status === "running" && Date.parse(j.expiresAt) > current).length,
          progress: snapshot.jobs.filter(j => j.workerId === w.workerId && j.status === "running" && Date.parse(j.expiresAt) > current).map(j => j.progress || {}),
          lastSeenAt: w.lastSeenAt, format: w.capabilities.format, ...(w.hostId ? {hostId: w.hostId} : {})}))};
    },
    async applyConversionPlan(body) { return repository.transaction(tx => controls.plan(tx, body)); },
    async controlConversionWorker(body) { return repository.transaction(tx => controls.action(tx, body)); },
    async recordConversionTelemetry(body) { return repository.transaction(async tx => recordConversionTelemetry(tx, await controls.read(tx), body)); },
    async evaluateConversionSafety() { return repository.transaction(tx => controls.evaluate(tx, async policy => conversionPressure(policy, (await tx.getControl("telemetry"))?.hosts || {}, time(tx)))); },
    async heartbeatConversionWorker(body) { return repository.transaction(tx => workerHeartbeat(tx, body)); },
    async getConversionTitleWorker(titleId) { return repository.transaction(tx => tx.getTitleWorker(identifier(titleId, "title id"))); },
    async reserveConversionTitle(titleId, body) { return repository.transaction(async tx => reserveConversionTitle(tx, identifier(titleId, "title id"), body, await controls.read(tx), {identifier, conflict, time: time(tx)})); },
    async reassignConversionTitleWorker(titleId, body) { return repository.transaction(async tx => affinityFor(await controls.read(tx)).reassign(tx, identifier(titleId, "title id"), body)); },
    async createConversionJob(body) {
      const normalized = normalizeConversionSpec(body);
      return repository.transaction(async tx => {
        const existing = await tx.get(normalized.jobId);
        if (existing) {
          if (existing.specHash !== normalized.specHash) fail(409, "CONVERSION_ID_CONFLICT", "This conversion id already has different inputs.");
          await assertUnfenced(tx, existing);
          if (existing.status === "queued" && PRIORITIES[normalized.priority] < PRIORITIES[existing.priority || "interactive"]) {
            existing.priority = normalized.priority;
            existing.spec.owner = normalized.spec.owner;
            existing.spec.coordinatorGeneration = randomUUID();
            return save(tx, existing);
          }
          return publicJob(existing);
        }
        const job = {...normalized, status: "queued", lease: {epoch: 0, workerId: null, expiresAt: null}, progress: {completedLogicalPages: 0, totalLogicalPages: normalized.spec.input.sourcePageCount}, result: {}, createdAt: new Date(time(tx)).toISOString()};
        job.spec.coordinatorGeneration = randomUUID();
        await assertUnfenced(tx, job);
        return save(tx, job);
      });
    },
    async getConversionJob(id) { return publicJob(await repository.get(identifier(id, "job id"))); },
    async listConversionJobs(filters = {}) { return (await repository.list(filters)).map(publicJob); },
    async claimConversionJob(body) {
      const workerId = identifier(body.workerId, "worker id"), claimId = identifier(body.claimId, "claim id"), tokenHash = secretHash(body.leaseToken);
      if (body.capabilities?.format !== "webp" || body.capabilities?.profileVersion !== 1 || body.capabilities?.selfTestPassed !== true) fail(400, "CONVERSION_INVALID", "A successful real WebP self-test is required before claiming.");
      return repository.transaction(async tx => {
        await workerHeartbeat(tx, body);
        const receipt = await tx.getClaim(workerId, claimId);
        if (receipt) {
          if (!sameSecret(receipt.tokenHash, tokenHash)) conflict("This claim id was already used with a different token.");
          const previous = await requireJob(tx, receipt.jobId);
          if (previous.lease.epoch !== receipt.epoch || previous.lease.workerId !== workerId || previous.status !== "running" || Date.parse(previous.lease.expiresAt) <= time(tx)) conflict("The previous claim is no longer active; use a new claim id.");
          return {job: publicJob(previous), lease: {...previous.lease, renewAfterSeconds: LEASE_RENEW_SECONDS}};
        }
        const jobs = await tx.list();
        const policy = await controls.read(tx), affinity = affinityFor(policy);
        const inProgress = await tx.activeJobs();
        const active = inProgress.filter(job => job.status === "running" && Date.parse(job.lease.expiresAt) > time(tx));
        if (!policy.configured || active.length >= policy.capacity || active.filter(job => job.lease.workerId === workerId).length >= controls.admission(policy, workerId)) return null;
        const candidates = jobs.filter(job => job.status === "queued" || (job.status === "running" && Date.parse(job.lease.expiresAt) <= time(tx)))
          .sort((a, b) => PRIORITIES[a.priority || "interactive"] - PRIORITIES[b.priority || "interactive"] || a.createdAt.localeCompare(b.createdAt) || a.jobId.localeCompare(b.jobId));
        for (const job of candidates) {
          if (await tx.isTitleFenced?.(job.spec.input.titleId, job.spec.owner)) continue;
          const worker = await affinity.workerFor(tx, job.spec.input.titleId, workerId);
          if (inProgress.some(other => other.jobId !== job.jobId && other.spec.input.titleId === job.spec.input.titleId
            && ACTIVE.has(other.status) && (other.status !== "running" || Date.parse(other.lease.expiresAt) > time(tx)))) continue;
          if (worker !== workerId) continue;
          job.status = "running";
          if (affinityEnabled || policy.configuredWorkerLimits && Object.keys(policy.configuredWorkerLimits).length > 1) job.assignedWorkerId = workerId;
          job.lease = {workerId, epoch: job.lease.epoch + 1, expiresAt: new Date(time(tx) + CONVERSION_LEASE_MS).toISOString()};
          job._leaseTokenHash = tokenHash;
          job.progress = {completedLogicalPages: 0, totalLogicalPages: job.spec.input.sourcePageCount, claimedAt: new Date(time(tx)).toISOString(), actualProgressAt: new Date(time(tx)).toISOString()};
          job.result = {};
          delete job.error;
          await save(tx, job);
          await tx.putClaim(workerId, claimId, {jobId: job.jobId, epoch: job.lease.epoch, tokenHash});
          return {job: publicJob(job), lease: {...job.lease, renewAfterSeconds: LEASE_RENEW_SECONDS}};
        }
        return null;
      });
    },
    async authorizeConversionLease(id, body, {artifactReplay = false} = {}) {
      return repository.transaction(async tx => {
        const job = await requireJob(tx, id);
        await assertUnfenced(tx, job);
        if (artifactReplay && ["result-ready", "publishing", "completed"].includes(job.status)) {
          workerProof(job, body);
          if (body.artifactSha256 !== job.result?.artifact?.sha256) conflict("A completed upload may only replay the same artifact.");
        } else liveWorker(tx, job, body);
        return publicJob(job);
      });
    },
    async renewConversionJob(id, body, {coordinator = false} = {}) {
      return repository.transaction(async tx => {
        const job = await requireJob(tx, id);
        await assertUnfenced(tx, job);
        if (coordinator) { epoch(job, body); if (!ACTIVE.has(job.status)) conflict("This conversion is not active."); }
        else liveWorker(tx, job, body);
        if (!coordinator) await workerHeartbeat(tx, body, {existingOnly: true});
        const progress = body.progress || body;
        const previousLogical = job.progress.completedLogicalPages || 0, previousSegments = job.progress.completedSegments || 0;
        if (progress.totalLogicalPages != null && progress.totalLogicalPages !== job.spec.input.sourcePageCount) fail(400, "CONVERSION_INVALID", "Logical page totals cannot change.");
        if (progress.completedLogicalPages != null) job.progress.completedLogicalPages = Math.max(job.progress.completedLogicalPages, integer(progress.completedLogicalPages, "completed logical pages", 0, job.spec.input.sourcePageCount));
        for (const field of ["completedSegments", "totalSegments", "currentLogicalPage"]) if (progress[field] != null) job.progress[field] = Math.max(job.progress[field] || 0, integer(progress[field], field, 0, field === "currentLogicalPage" ? job.spec.input.sourcePageCount : 1000000));
        if (job.progress.totalSegments != null && (job.progress.completedSegments || 0) > job.progress.totalSegments) fail(400, "CONVERSION_INVALID", "Completed segments exceed the reported total.");
        if (progress.phase != null) {
          const phases = ["input_transfer", "encoding", "artifact_upload"];
          if (!phases.includes(progress.phase)) fail(400, "CONVERSION_INVALID", "Invalid conversion phase.");
          if (phases.indexOf(progress.phase) > phases.indexOf(job.progress.phase)) {
            job.progress.phase = progress.phase;
            job.progress.phaseStartedAt = new Date(time(tx)).toISOString();
          }
        }
        if (progress.timingsMs != null) {
          if (!progress.timingsMs || typeof progress.timingsMs !== "object" || Array.isArray(progress.timingsMs)
            || Object.keys(progress.timingsMs).some(key => !["inputTransfer", "preparation", "encoding", "validation", "packaging", "artifactUpload"].includes(key))) fail(400, "CONVERSION_INVALID", "Invalid conversion timings.");
          const timings = {...job.progress.timingsMs};
          for (const [key, value] of Object.entries(progress.timingsMs)) timings[key] = Math.max(timings[key] || 0, integer(value, "stage duration", 0, 7 * 86400000));
          job.progress.timingsMs = timings;
        }
        if (job.progress.completedLogicalPages > previousLogical || (job.progress.completedSegments || 0) > previousSegments) job.progress.actualProgressAt = new Date(time(tx)).toISOString();
        job.lease.expiresAt = new Date(time(tx) + CONVERSION_LEASE_MS).toISOString();
        return save(tx, job);
      });
    },
    async submitConversionJob(id, body) {
      return repository.transaction(async tx => {
        const job = await requireJob(tx, id);
        workerProof(job, body);
        await assertUnfenced(tx, job);
        const artifact = artifactValue(body.artifact, job);
        if (["result-ready", "publishing", "completed"].includes(job.status)) {
          if (canonical(artifact) !== canonical(job.result.artifact)) conflict("This epoch already accepted a different artifact.");
          return publicJob(job);
        }
        liveWorker(tx, job, body);
        job.status = "result-ready";
        job.result = {artifact, submittedAt: new Date(time(tx)).toISOString()};
        job.progress.completedLogicalPages = job.spec.input.sourcePageCount;
        if (artifact.segmentCount != null) {
          job.progress.completedSegments = artifact.segmentCount;
          job.progress.totalSegments = artifact.segmentCount;
        }
        job.progress.actualProgressAt = job.result.submittedAt;
        return save(tx, job);
      });
    },
    async recordConversionTimings(id, body) {
      return repository.transaction(async tx => {
        const job = await requireJob(tx, id);
        workerProof(job, body); await assertUnfenced(tx, job);
        if (!["result-ready", "publishing", "completed"].includes(job.status) || !body.timingsMs || typeof body.timingsMs !== "object" || Array.isArray(body.timingsMs)
          || Object.keys(body.timingsMs).some(k => !["inputTransfer", "preparation", "encoding", "validation", "packaging", "artifactUpload"].includes(k))) fail(400, "CONVERSION_INVALID", "Accepted artifact timings are required.");
        job.progress.timingsMs ||= {};
        for (const [key, ms] of Object.entries(body.timingsMs)) job.progress.timingsMs[key] = Math.max(job.progress.timingsMs[key] || 0, integer(ms, "stage duration", 0, 7 * 86400000));
        // Telemetry cannot renew a lease, advance progress or alter completion timestamps.
        await tx.put(job);
        if (job.status === "completed") await tx.recordPublication(job);
        return publicJob(job);
      });
    },
    async publishConversionJob(id, body) {
      return repository.transaction(async tx => {
        const job = await requireJob(tx, id);
        await coordinatorFence(tx, job, body, ["result-ready", "publishing", "completed"]);
        if (job.status === "completed") return publicJob(job);
        job._publicationHistory ||= {};
        job._publicationHistory[job.lease.epoch] = {result: copy(job.result)};
        job.status = "publishing";
        return save(tx, job);
      });
    },
    async completeConversionJob(id, body) {
      return repository.transaction(async tx => {
        const job = await requireJob(tx, id);
        await coordinatorFence(tx, job, body, ["publishing", "completed"]);
        if (!body.chapter || typeof body.chapter !== "object") fail(400, "CONVERSION_INVALID", "A fenced chapter checkpoint is required.");
        if (body.repair != null) {
          if (job.status !== "completed" || body.expectedCoordinatorGeneration !== job.spec.coordinatorGeneration) conflict("This completed coordinator execution no longer owns the repair.");
          const requestId = identifier(body.repair.requestId, "repair request id");
          sha(body.repair.expectedCurrentChapterFingerprint, "current chapter fingerprint");
          if (!repairChapter) fail(503, "CONVERSION_PUBLISH_UNAVAILABLE", "The catalogue repair publisher is unavailable.");
          const requestHash = hash(canonical(body));
          const previous = job._repairReceipts?.[requestId];
          if (previous && previous.requestHash !== requestHash) conflict("This repair request id already accepted different content.");
          const chapter = await repairChapter(tx, job, body, {replay: Boolean(previous)});
          if (previous) return copy(previous.response);
          const response = {job: publicJob(job), chapter, repair: {requestId, repairedAt: chapter.updatedAt}};
          job._repairReceipts ||= {};
          job._repairReceipts[requestId] = {requestHash, response: copy(response)};
          // A repair receipt must not rewrite the original public completion checkpoint or timestamps.
          await tx.put(job);
          return response;
        }
        const completionHash = hash(canonical(body.chapter));
        const publication = publicationValue(body.publication, job);
        if (job.status === "completed") {
          if (job._completionHash !== completionHash) conflict("This conversion already completed with another chapter checkpoint.");
          if (publication && canonical(publication) !== canonical(job.result.publication)) conflict("This conversion already completed with another reader publication.");
          return {job: publicJob(job), chapter: copy(job.result.chapter)};
        }
        if (!publishChapter) fail(503, "CONVERSION_PUBLISH_UNAVAILABLE", "The catalogue publisher is unavailable.");
        const chapter = await publishChapter(tx, job, body.chapter);
        job.status = "completed";
        job.finishedAt = new Date(time(tx)).toISOString();
        job._completionHash = completionHash;
        job.result.chapter = copy(chapter);
        if (publication) job.result.publication = publication;
        await tx.recordPublication(job);
        return {job: await save(tx, job), chapter};
      });
    },
    async failConversionJob(id, body) {
      return repository.transaction(async tx => {
        const job = await requireJob(tx, id);
        workerProof(job, body);
        await assertUnfenced(tx, job);
        const error = {code: identifier(body.error?.code || "ENCODE_FAILED", "error code"), message: text(body.error?.message).slice(0, 1000) || "Worker conversion failed."};
        if (job.status === "failed" && canonical(job.error) === canonical(error)) return publicJob(job);
        liveWorker(tx, job, body);
        job.status = "failed"; job.error = error; job.finishedAt = new Date(time(tx)).toISOString();
        return save(tx, job);
      });
    },
    async cancelConversionJob(id, body = {}) {
      return repository.transaction(async tx => {
        const job = await requireJob(tx, id);
        if (Object.hasOwn(body, "expectedCoordinatorGeneration")) {
          if (typeof body.expectedCoordinatorGeneration !== "string" || !body.expectedCoordinatorGeneration || body.expectedCoordinatorGeneration.length > 160) fail(400, "CONVERSION_INVALID", "A captured coordinator generation is required.");
          if (body.expectedCoordinatorGeneration !== job.spec.coordinatorGeneration) conflict("This coordinator execution no longer owns the conversion.");
        }
        if (["cancelled", "completed"].includes(job.status)) return publicJob(job);
        if (body.expectedEpoch != null && body.expectedEpoch !== job.lease.epoch) conflict("This cancellation epoch is no longer current.");
        rememberAcceptedPublication(job);
        job.status = "cancelled"; job.lease.epoch += 1; job.lease.expiresAt = null;
        job.finishedAt = new Date(time(tx)).toISOString();
        return save(tx, job);
      });
    },
    async retryConversionJob(id, body) {
      const requestId = identifier(body.requestId, "retry request id");
      return repository.transaction(async tx => {
        const job = await requireJob(tx, id);
        if (job._retryReceipts?.[requestId]) return copy(job._retryReceipts[requestId]);
        const rebuild = job.status === "completed" && body.rebuildPublished === true
          && body.expectedCoordinatorGeneration === job.spec.coordinatorGeneration
          && body.expectedArtifactSha256 === job.result?.artifact?.sha256;
        if (body.expectedEpoch !== job.lease.epoch || (!["failed", "cancelled"].includes(job.status) && !rebuild)) conflict("This conversion cannot be retried in its current state.");
        await assertUnfenced(tx, job);
        const owner = body.owner == null ? null : ownerValue(body.owner);
        const priority = priorityValue(body.priority || owner?.kind || job.priority || "interactive");
        rememberAcceptedPublication(job);
        if (rebuild) {
          job._publicationHistory ||= {};
          job._publicationHistory[job.lease.epoch] = {result: copy(job.result), completionHash: job._completionHash, finishedAt: job.finishedAt};
          if (job.result.publication) job.spec.rebuildPublication = {...copy(job.result.publication), chapter: copy(job.result.chapter)};
        }
        job.status = "queued"; job.lease = {epoch: job.lease.epoch + 1, workerId: null, expiresAt: null};
        job.progress = {completedLogicalPages: 0, totalLogicalPages: job.spec.input.sourcePageCount}; job.result = {};
        delete job.error; delete job.finishedAt; delete job._leaseTokenHash; delete job._completionHash;
        if (PRIORITIES[priority] <= PRIORITIES[job.priority || "interactive"]) {
          job.priority = priority;
          if (owner) job.spec.owner = owner;
        }
        job.spec.coordinatorGeneration = randomUUID();
        job._retryReceipts ||= {};
        job.updatedAt = new Date(time(tx)).toISOString();
        const result = publicJob(job);
        job._retryReceipts[requestId] = result;
        await save(tx, job);
        return result;
      });
    }
  };
};

/** In-memory transactional repository used by development and deterministic tests. */
export const createMemoryConversionRepository = ({now = Date.now, records = new Map(), claims = new Map(), fences = new Map(), workers = new Map(), titleWorkers = new Map(), controls = new Map(), publications = new Map(), controlReceipts = new Map(), getDownloadState} = {}) => {
  let tail = Promise.resolve();
  if (!controls.has("publication-observation")) controls.set("publication-observation", {startedAt: new Date(now()).toISOString()});
  return {
    records, claims, fences, workers, titleWorkers, controls, publications, controlReceipts,
    async init() {},
    async get(id) { return copy(records.get(id) || null); },
    async getControl(id) { return copy(controls.get(id) || null); },
    async list(filters = {}) { return Array.from(records.values()).filter(j => (!filters.titleId || j.spec.input.titleId === filters.titleId) && (!filters.status || j.status === filters.status)).map(copy); },
    async pool() { return {now: now(), throughput: summarizePublications(Array.from(publications.values()).filter(r => Date.parse(r.completedAt) >= now() - PUBLICATION_WINDOW_MS), now(), controls.get("publication-observation").startedAt), jobs: Array.from(records.values()).filter(j => ACTIVE.has(j.status) || j.status === "queued").map(j => ({status: j.status, expiresAt: j.lease.expiresAt, workerId: j.lease.workerId, assignedWorkerId: titleWorkers.get(j.spec.input.titleId)?.workerId, progress: copy(j.progress)})), workers: Array.from(workers.values()).map(copy)}; },
    async transaction(action) {
      const work = tail.catch(() => {}).then(async () => {
        const working = new Map(Array.from(records, ([id, value]) => [id, copy(value)]));
        const claimWorking = new Map(Array.from(claims, ([id, value]) => [id, copy(value)]));
        const fenceWorking = new Map(Array.from(fences, ([id, value]) => [id, copy(value)]));
        const workerWorking = new Map(Array.from(workers, ([id, value]) => [id, copy(value)]));
        const titleWorking = new Map(Array.from(titleWorkers, ([id, value]) => [id, copy(value)]));
        const controlWorking = new Map(Array.from(controls, ([id, value]) => [id, copy(value)]));
        const receiptWorking = new Map(Array.from(controlReceipts, ([id, value]) => [id, copy(value)]));
        const publicationWorking = new Map(Array.from(publications, ([id, value]) => [id, copy(value)]));
        const commits = [];
        const result = await action({now: now(), raw: null, afterCommit: fn => commits.push(fn), get: async id => copy(working.get(id) || null), put: async job => working.set(job.jobId, copy(job)), list: async () => Array.from(working.values()).map(copy), getClaim: async (worker, id) => copy(claimWorking.get(`${worker}:${id}`) || null), putClaim: async (worker, id, value) => claimWorking.set(`${worker}:${id}`, copy(value)),
          ...(getDownloadState ? {downloadStateRequired: true, getDownloadState: async id => copy(await getDownloadState(id))} : {}),
          getWorker: async id => copy(workerWorking.get(id) || null), putWorker: async w => workerWorking.set(w.workerId, copy(w)),
          listWorkers: async () => Array.from(workerWorking.values()).map(copy),
          getControl: async id => copy(controlWorking.get(id) || null), putControl: async (id, value) => controlWorking.set(id, copy(value)),
          getControlReceipt: async id => copy(receiptWorking.get(id) || null), putControlReceipt: async (id, value) => receiptWorking.set(id, copy(value)),
          recordPublication: async job => publicationWorking.set(job.jobId + ":" + job.lease.epoch, publicationMetric(job)),
          activeJobs: async () => Array.from(working.values()).filter(j => ACTIVE.has(j.status)).map(copy),
          getTitleWorker: async id => copy(titleWorking.get(id) || null), putTitleWorker: async row => titleWorking.set(row.titleId, copy(row)),
          priorTitleWorker: async id => Array.from(working.values()).filter(job => job.spec.input.titleId === id && job.lease.workerId && ["running", "result-ready", "publishing", "completed"].includes(job.status))
            .sort((a, b) => Number(a.status === "completed") - Number(b.status === "completed") || b.updatedAt.localeCompare(a.updatedAt))[0]?.lease.workerId || null,
          getReset: async id => copy(fenceWorking.get(id) || null), putReset: async reset => fenceWorking.set(reset.operationId, copy(reset)),
          clearContent: async () => {
            const counts = {conversionJobs: working.size, conversionClaims: claimWorking.size, conversionPublications: publicationWorking.size, contentResetOperations: fenceWorking.size};
            working.clear(); claimWorking.clear(); publicationWorking.clear(); fenceWorking.clear(); return counts;
          },
          jobsForTitles: async ids => Array.from(working.values()).filter(j => ids.includes(j.spec.input.titleId)).map(copy),
          isTitleFenced: async (titleId, owner = {}) => Array.from(fenceWorking.values()).some(f => ["maintenance", "catalog-cleared"].includes(f.status) && ((f.fencedTitleIds || f.titleIds).includes(titleId) || (owner.logicalKey && f.logicalKeys.includes(owner.logicalKey))))});
        for (const commit of commits) commit();
        records.clear(); for (const [id, value] of working) records.set(id, value);
        claims.clear(); for (const [id, value] of claimWorking) claims.set(id, value);
        fences.clear(); for (const [id, value] of fenceWorking) fences.set(id, value);
        workers.clear(); for (const [id, value] of workerWorking) workers.set(id, value);
        titleWorkers.clear(); for (const [id, value] of titleWorking) titleWorkers.set(id, value);
        controls.clear(); for (const [id, value] of controlWorking) controls.set(id, value);
        controlReceipts.clear(); for (const [id, value] of receiptWorking) controlReceipts.set(id, value);
        publications.clear(); for (const [id, value] of publicationWorking) publications.set(id, value);
        return copy(result);
      });
      tail = work;
      return work;
    }
  };
};

/** @file Transactional title assignment and bounded coordinator-load reservations. */
import {createHash} from "node:crypto";
const key = owner => createHash("sha256").update(JSON.stringify([owner.downloadTaskId, owner.runId || "", owner.attemptId || "initial"])).digest("hex");
const terminal = new Set(["completed", "failed", "cancelled", "superseded"]);

/** Choose an awake worker by unfinished title load, independently of which worker polls first.
 * @param {object} tx Pool-locked storage transaction.
 * @param {object} limits Effective worker quotas.
 * @param {number} time Authoritative time.
 * @returns {Promise<string|null>} Selected worker, or null while none is ready.
 */
export const chooseConversionWorker = async (tx, limits, time) => {
  const state = await tx.getControl("title-admissions") || {titles: {}, served: {}, sequence: 0};
  for (const [id, row] of Object.entries(state.titles)) {
    const task = row.owner?.downloadTaskId && await tx.getDownloadState?.(row.owner.downloadTaskId);
    if (task && terminal.has(task.status)) delete state.titles[id];
  }
  const jobs = [...new Map([...await tx.list(), ...await tx.activeJobs()].map(job => [job.jobId, job])).values()], load = new Map();
  for (const [id, row] of Object.entries(state.titles)) {
    const workerId = (await tx.getTitleWorker(id))?.workerId || row.workerId;
    if (!load.has(workerId)) load.set(workerId, new Set());
    load.get(workerId).add(id);
  }
  for (const job of jobs) if (["queued", "running", "result-ready", "publishing"].includes(job.status)) {
    const saved = await tx.getTitleWorker(job.spec.input.titleId), worker = saved?.workerId || job.lease?.workerId;
    if (worker) { if (!load.has(worker)) load.set(worker, new Set()); load.get(worker).add(job.spec.input.titleId); }
  }
  const candidates = [];
  for (const [id, count] of Object.entries(limits || {})) {
    const worker = await tx.getWorker(id);
    if (count > 0 && worker?.capabilities.selfTestPassed && Date.parse(worker.lastSeenAt) + 120000 > time) {
      candidates.push({id, load: (load.get(id)?.size || 0) / count, served: state.served[id] || 0});
    }
  }
  candidates.sort((a, b) => a.load - b.load || a.served - b.served || a.id.localeCompare(b.id));
  const selected = candidates[0]?.id;
  if (!selected) return null;
  state.served[selected] = ++state.sequence;
  await tx.putControl("title-admissions", state);
  return selected;
};

/** Reserve or release title load without changing an existing sticky assignment.
 * @param {object} tx Pool-locked transaction.
 * @param {string} titleId Canonical title.
 * @param {object} body Stable execution owner and active flag.
 * @param {object} policy Current effective policy.
 * @param {object} helpers Validation and clock helpers.
 * @returns {Promise<object|null>} Durable assignment, or null while workers are unavailable.
 */
export const reserveConversionTitle = async (tx, titleId, body, policy, {identifier, conflict, time}) => {
  if (typeof body.active !== "boolean") conflict("An explicit title reservation state is required.");
  const owner = {downloadTaskId: body.owner?.downloadTaskId, runId: body.owner?.runId || "", attemptId: body.owner?.attemptId || "initial"};
  identifier(owner.downloadTaskId, "download task id");
  if (owner.runId) identifier(owner.runId, "run id");
  identifier(owner.attemptId, "attempt id");
  const identity = key(owner), current = await tx.getControl("title-admissions") || {titles: {}, served: {}, sequence: 0};
  const saved = await tx.getTitleWorker(titleId);
  if (body.active === false) {
    if (current.titles[titleId]?.identity === identity) { delete current.titles[titleId]; await tx.putControl("title-admissions", current); }
    return saved;
  }
  const task = await tx.getDownloadState?.(owner.downloadTaskId);
  if ((tx.downloadStateRequired && !task) || task && (terminal.has(task.status)
      || (task.details?.bulkRunId || "") !== (owner.runId || "")
      || (task.details?.bulkRetryAttempt?.attemptId || "initial") !== (owner.attemptId || "initial"))) conflict("Title scheduling owner changed.");
  if (await tx.isTitleFenced?.(titleId, owner)) conflict("Title is fenced for maintenance.");
  let assignment = saved;
  if (!assignment) {
    const prior = await tx.priorTitleWorker(titleId);
    const configured = policy.workerLimits || policy.configuredWorkerLimits;
    const registered = configured || Object.fromEntries((await tx.listWorkers()).map(w =>
      [w.workerId, Math.min(policy.capacity, w.capabilities?.chapterConcurrency || policy.capacity)]));
    const limits = Object.fromEntries(Object.entries(registered).map(([id, n]) => [id, policy.drains?.[id] ? 0 : n]));
    const workerId = prior || await chooseConversionWorker(tx, limits, time);
    if (!workerId) return null;
    assignment = {titleId, workerId, assignedAt: new Date(time).toISOString(), history: []};
    await tx.putTitleWorker(assignment);
  }
  const state = await tx.getControl("title-admissions") || current;
  state.titles[titleId] = {workerId: assignment.workerId, identity, owner, at: new Date(time).toISOString()};
  await tx.putControl("title-admissions", state);
  return assignment;
};

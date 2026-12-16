/** @file Durable title-to-worker affinity, independent of transient chapter leases. */
import {createHash} from "node:crypto";
import {chooseConversionWorker} from "./conversionTitleScheduling.mjs";

/** @param {object} options Store dependencies. @returns {object} Transaction-scoped assignment and explicit handoff operations. */
export const createTitleAffinity = ({enabled, limits, admissionLimits = limits, identifier, conflict, now}) => ({
  async workerFor(tx, titleId, requestingWorker) {
    const saved = await tx.getTitleWorker(titleId);
    if (saved) return saved.workerId;
    if (!enabled) return requestingWorker;
    // Adopt the existing worker for already-started titles; finished files never need rebuilding.
    const previous = await tx.priorTitleWorker(titleId);
    const workerId = previous || await chooseConversionWorker(tx, admissionLimits, now(tx)) || requestingWorker;
    await tx.putTitleWorker({titleId, workerId, assignedAt: new Date(now(tx)).toISOString(), history: []});
    return workerId;
  },
  async reassign(tx, titleId, body) {
    if (!enabled) conflict("Title affinity is not enabled for this deployment.");
    const requestId = identifier(body.requestId, "handoff request id"), workerId = identifier(body.workerId, "worker id");
    if (!Object.hasOwn(limits, workerId) || !["worker-unavailable", "worker-removed", "owner-request"].includes(body.reason)) conflict("A configured worker and an explicit handoff reason are required.");
    const old = await tx.getTitleWorker(titleId);
    if (!old) conflict("This title has no worker assignment.");
    const fingerprint = createHash("sha256").update(JSON.stringify([body.expectedWorkerId, workerId, body.reason])).digest("hex");
    const receipt = old.history.find(row => row.requestId === requestId);
    if (receipt) { if (receipt.fingerprint !== fingerprint) conflict("This handoff request id has different parameters."); return old; }
    if (old.workerId !== body.expectedWorkerId || old.workerId === workerId) conflict("The title worker assignment has changed.");
    const jobs = await tx.activeJobs();
    if (jobs.some(job => job.spec.input.titleId === titleId && (job.status === "running" && Date.parse(job.lease.expiresAt) > now(tx) || ["result-ready", "publishing"].includes(job.status)))) conflict("Wait for active chapter leases and publication to settle before handing off this title.");
    if (old.history.length >= 2000) conflict("Retained title handoff history requires operator attention.");
    const at = new Date(now(tx)).toISOString(), next = {...old, workerId, assignedAt: at,
      history: [...old.history, {requestId, fingerprint, from: old.workerId, to: workerId, reason: body.reason, at}]};
    await tx.putTitleWorker(next);
    return next;
  }
});

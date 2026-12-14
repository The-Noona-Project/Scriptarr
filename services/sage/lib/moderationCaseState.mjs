/** @file Shared case revisions, staff previews and human-readable moderation state. */
import {createHash} from "node:crypto";

/** Identify operational failures which can never establish a violation.
 * @param {object} decision Classifier result.
 * @returns {boolean} True for missing, busy or invalid checks.
 */
export const failedModerationCheck = decision => ["unavailable", "busy", "timeout", "malformed", "disabled"].includes(decision?.category);

/** Fingerprint state relevant to controls, excluding card delivery acknowledgments.
 * @param {object} job Durable case.
 * @returns {string} Bounded revision usable in Discord custom IDs.
 */
export const moderationRevision = job => createHash("sha256").update(JSON.stringify({
  assessment: job.payload?.assessmentHash, decision: job.result?.decision, confirmed: job.result?.confirmed,
  dismissed: job.result?.dismissed, manualTimeout: job.result?.manualTimeout, mode: job.result?.mode,
  superseded: job.result?.supersededBy, targetStaff: job.result?.targetStaff, recoveredAt: job.result?.recoveredAt,
  feedback: job.result?.feedback,
  approval: job.result?.executionApproval?.previewId, executionBlocked: job.result?.executionBlocked, sourceChanged: job.result?.sourceChanged,
  actions: Object.fromEntries(Object.entries(job.result?.actions || {}).filter(([key]) => key !== "report"))
})).digest("hex").slice(0, 12);

/** Bind a penalty preview to the exact currently enabled policy.
 * @param {object} settings Guild settings.
 * @returns {string} Policy fingerprint.
 */
export const moderationPolicyVersion = settings => createHash("sha256").update(JSON.stringify([
  settings.guildId, settings.superuserId, settings.appa?.adminRoleIds, settings.appa?.moderation
])).digest("hex");

/** Describe a recorded case and only the staff controls appropriate to its state.
 * @param {object} job Durable case.
 * @param {number} strikes Current confirmed strikes.
 * @returns {object} Detached view for Discord and web administration.
 */
export const moderationCaseView = (job, strikes = 0) => {
  const r = job.result || {}, health = job.payload?.caseType === "health" || failedModerationCheck(r.decision);
  const controls = health ? [] : r.supersededBy || r.sourceChanged ? [] : r.dismissed ? [] : r.confirmed
    ? [...(r.confirmationSource !== "staff" || r.executionBlocked || Object.values(r.actions || {}).some(a => a.phase === "failed") ? ["confirm"] : []), "undo-strike", ...(job.payload.direction === "input" ? ["timeout"] : [])] : ["confirm", "dismiss"];
  if (!health && !r.supersededBy && !r.sourceChanged && !r.feedback && job.payload.direction === "input") controls.push("false-positive");
  if (!health && r.actions?.timeout?.phase === "accepted" && r.actions.timeout.timeoutUntil && !r.actions?.untimeout) controls.push("untimeout");
  if (r.actions?.timeout && r.actions.timeout.phase !== "failed" && controls.includes("timeout")) controls.splice(controls.indexOf("timeout"), 1);
  return {...job, view: {revision: moderationRevision(job), health, strikes, controls,
    state: r.supersededBy ? "superseded" : r.sourceChanged ? "source changed" : r.feedback?.classification === "false-positive" ? "false positive" : r.dismissed ? "dismissed" : r.executionBlocked ? "approval needs refresh" : r.confirmed ? "confirmed" : health ? "check unavailable" : "needs review"}};
};

/** Produce a precise staff acknowledgment from durable receipts, never assumed sends.
 * @param {object} job Latest durable case.
 * @param {string} action Staff decision.
 * @returns {string} Concise action outcome.
 */
export const moderationOutcome = (job, action) => {
  const r = job.result || {};
  const heading = action === "false-positive" ? "False positive recorded. No active strike from this case. Existing Discord actions remain recorded." : action === "dismiss" ? "Case dismissed. No strike added." : action === "undo-strike" ? "This case’s strike was removed. Previous messages are unchanged."
    : r.mode !== "enforce" ? "Decision recorded only: report-only mode." : job.payload?.direction !== "input" ? "Generated-reply issue recorded. No user strike."
      : "Approval recorded. Discord actions await execution; refresh the case for delivery results.";
  const names = {remove: "Message removal", "warning-dm": "Private warning", "warning-public": "Channel notice", timeout: "Timeout", untimeout: "Timeout removal"};
  const outcomes = Object.entries(r.actions || {}).filter(([name]) => names[name]).map(([name, receipt]) => `${names[name]}: ${
    receipt.phase === "accepted" ? "confirmed" : receipt.phase === "ambiguous" || receipt.phase === "sending" ? "awaiting reconciliation"
      : receipt.phase === "skipped" ? `skipped${receipt.reason ? ` (${receipt.reason})` : ""}` : `failed${receipt.reason ? ` (${receipt.reason})` : ""}`}.`);
  return [heading, ...outcomes].join("\n");
};

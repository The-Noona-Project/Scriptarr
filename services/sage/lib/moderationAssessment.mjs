/** @file Normalize bounded classifier evidence independently of enforcement policy. */
export const MODERATION_POLICY_VERSION = "context-v2";
const categories = new Set(["sexual-content", "threat", "harassment", "secret-extraction", "repeated-flood"]);

/** Redact compact evidence before durable audit or Discord rendering.
 * @param {unknown} value Untrusted text.
 * @param {number} [limit] Maximum retained characters.
 * @returns {string} Bounded, redacted excerpt.
 */
export const moderationExcerpt = (value, limit = 240) => String(value || "").replace(/\b(?:https?:\/\/\S+|[\w-]{20,}\.[\w-]{6,}\.[\w-]{20,})/g, "[redacted]")
  .replace(/\b(token|password|secret|api[_ -]?key)\s*[:=]\s*\S+/gi, "$1=[redacted]").slice(0, limit);

/** Bound anonymous conversation context; transcripts never enter durable case payloads.
 * @param {unknown} value Portal-provided context.
 * @returns {Array<object>} Eight redacted snippets at most.
 */
export const moderationContext = value => (Array.isArray(value) ? value : []).slice(-8).flatMap(row => {
  if (typeof row === "string") return [{speaker: "unknown", content: moderationExcerpt(row, 600)}];
  return row && typeof row.content === "string" ? [{speaker: String(row.speaker || "unknown").slice(0, 20), content: moderationExcerpt(row.content, 600), replyTarget: row.replyTarget === true}] : [];
});

/** Require a recognized policy and current-message evidence before a text report.
 * @param {object} decision Classifier decision.
 * @param {string} message Current authored message.
 * @returns {boolean} Whether the classifier established concrete reportable evidence.
 */
export const groundedModerationDecision = (decision, message) => decision?.policyVersion === MODERATION_POLICY_VERSION
  && categories.has(decision.category) && typeof decision.evidence === "string" && decision.evidence.length >= 3
  && decision.evidence.length <= 240 && /[\p{L}\p{N}]{3,}/u.test(decision.evidence) && message.includes(decision.evidence);

/** Limit automation to grounded text violations; images and unsupported media stay manual.
 * @param {object} decision Saved decision.
 * @returns {boolean} Whether this decision can be considered by the rollout gate.
 */
export const automaticModerationCandidate = decision => decision?.policyVersion === MODERATION_POLICY_VERSION
  && categories.has(decision.category) && decision.verdict === "block" && decision.confidence >= 0.98 && decision.grounded === true;

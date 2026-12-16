/** @file Accurate public fallback copy without exposing provider exception details. */

/** Remove presentation artifacts without rewriting facts or asking the model again.
 * @param {string} value Generated reply.
 * @returns {string} Clean conversational text.
 */
export const cleanDiscordChatReply = value => String(value || "").trim()
  .replace(/^(?:(?:Noona|Appa)\s*:\s*)+/i, "")
  .replace(/<@!?\d+>/g, "")
  .replace(/\s*\(\s*\d+\s+characters?\s*\)\s*$/i, "")
  .replace(/\s*(?:Let me know if you (?:have any questions|need anything(?: else)?)|Feel free to ask me anything)[.!]*\s*$/i, "")
  .trim();

/** Classify an unsuccessful chat result without confusing generation failure with an offline model.
 * @param {object} result Oracle HTTP/result metadata.
 * @param {string} persona Display persona.
 * @returns {object} Safe reply and internal failure category.
 */
export const discordChatFallback = (result, persona) => {
  const p = result.payload || {}, error = String(p.error || "");
  const reason = p.disabled ? "disabled" : /timeout|timed? out|aborted/i.test(error) ? "generation-timeout"
    : /probe failed|econnrefused|not ready|unreachable/i.test(error) ? "readiness-failed" : "generation-failed";
  const detail = {disabled: "AI conversation is currently disabled.", "generation-timeout": "My reply took too long to generate. Please try again.",
    "readiness-failed": "My AI connection isn’t ready right now.", "generation-failed": "I couldn’t generate a reply that time. Please try again."}[reason];
  return {reason, reply: `${detail} ${persona === "Appa" ? "Staff operational reports still work without AI." : "Verified staff can still ask for operational reports."}`};
};

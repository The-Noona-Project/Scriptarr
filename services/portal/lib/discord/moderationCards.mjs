/** @file Deterministic, escaped moderation cards and explicit penalty previews. */
const escape = value => String(value || "").replace(/[\\`*_~|>\[\]]/g, "\\$&").slice(0, 600);
const actionNames = {remove: "Remove the message", "warning-dm": "Send a private warning", "warning-public": "Post a channel notice", timeout: "Apply timeout", untimeout: "Remove Appa timeout"};

/** Build the current private staff report without implying an unavailable check found abuse.
 * @param {object} job Current Sage case projection.
 * @param {object} settings Saved guild policy.
 * @returns {object} Editable Discord message payload.
 */
export const moderationCard = (job, settings) => {
  const r = job.result || {}, v = job.view || {}, p = job.payload || {}, health = v.health;
  const closed = Boolean(r.dismissed || r.supersededBy), fields = [];
  if (r.executionBlocked && !closed) fields.push({name: "Execution paused", value: escape(r.executionBlocked)});
  if (p.discordUserId) fields.push({name: "Member / channel", value: `<@${p.discordUserId}> · <#${p.channelId}>`});
  fields.push({name: "Status", value: r.sourceChanged ? "Source changed · new assessment required; no active strike from this case" : r.feedback?.classification === "false-positive" ? "False positive · no active strike from this case" : closed ? r.supersededBy ? "Superseded by an edited message" : "Dismissed · no active strike from this case" : health ? "Check unavailable · no violation established" : r.confirmed ? r.confirmationSource === "staff" ? "Staff-approved" : "Automatically confirmed" : "Possible violation · needs staff review"});
  if (!health) fields.push({name: "Policy", value: `${r.targetStaff || p.targetStaff ? "Staff message: human approval required. " : ""}${settings.appa?.moderation?.mode !== "enforce" ? "Report only" : settings.appa.moderation.approvalPolicy === "limited-auto" ? "Limited automation requires a validated rollout; timeouts need staff approval" : "Staff approval required for all penalties"}`},
    {name: "Strikes", value: v.separateStrikes ? v.strikes+"/3 active · 90 days each. If warranted, a moderator can use /strike issue with message "+p.messageId+". Case actions never add a strike." : `${v.strikes || 0} confirmed within 24 hours · timeouts require staff approval`});
  if (!health && r.decision?.evidence) fields.push({name: "Evidence / rule", value: `${escape(r.decision.category)} · ${escape(r.decision.evidence)}`});
  const effects = Object.entries(r.actions || {}).filter(([name]) => actionNames[name]).map(([name, receipt]) => `${actionNames[name]}: ${receipt.phase}${receipt.reason ? ` — ${escape(receipt.reason)}` : ""}`).join("\n");
  fields.push({name: "Actions", value: effects.slice(0, 1000) || "No deletion, warning, or timeout recorded."});
  const description = [p.messageId ? `[Open original message](https://discord.com/channels/${p.guildId}/${p.channelId}/${p.messageId})` : "", escape(r.decision?.reason), p.excerpt ? `> ${escape(p.excerpt)}` : "",
    p.direction === "output" ? "Generated reply review. No user strike or timeout." : ""].filter(Boolean).join("\n");
  const labels = {confirm: "Review & apply", dismiss: "Dismiss", "false-positive": "False positive", "undo-strike": "Undo strike", timeout: "Review timeout", untimeout: "Remove Appa timeout"};
  const controls = health ? [{type: 2, style: 2, label: "Recheck health", custom_id: `appa:health:${job.jobId}:${v.revision}`}]
    : (v.controls || []).map(action => ({type: 2, style: action === "confirm" || action === "timeout" ? 4 : 2, label: labels[action], custom_id: `appa:${action}:${job.jobId}:${v.revision}`}));
  return {content: "", allowedMentions: {parse: []}, embeds: [{title: `Appa · ${closed ? health && r.recoveredAt ? "checks recovered" : "dismissed" : health ? "checks unavailable" : r.confirmed ? "case confirmed" : "review needed"}`, color: closed ? 0x668b78 : 0xc88932, description, fields, footer: {text: job.jobId}}], components: controls.length ? [{type: 1, components: controls}] : []};
};

/** Render the exact Sage-approved actions before a staff member applies them.
 * @param {string} caseId Durable case identity.
 * @param {object} preview Actor-bound, expiring Sage preview.
 * @returns {object} Ephemeral message edit payload.
 */
export const moderationPreview = (caseId, preview) => ({
  content: [`**Review before applying**`, preview.actions.length ? preview.actions.map(action => `• ${actionNames[action]}${action === "timeout" ? ` for ${preview.timeoutMinutes} minutes` : ""}`).join("\n") : "Record the review only. No Discord penalties will run.",
    preview.strikes ? `Case strike: ${preview.strikes}.` : "No user strike.", "Expires in five minutes. Changes to the case, member roles, or policy require a fresh preview."].join("\n"),
  components: [{type: 1, components: [{type: 2, style: 4, label: "Apply these actions", custom_id: `appa:apply-${preview.action}:${caseId}:${preview.previewId}`}, {type: 2, style: 2, label: "Cancel", custom_id: `appa:cancel-preview:${caseId}`}]}], allowedMentions: {parse: []}
});

/** Summarize actual durable receipts after a decision rather than promising enforcement.
 * @param {object} job Current case.
 * @param {string} action Requested decision.
 * @returns {string} Precise staff acknowledgment.
 */
export const moderationActionOutcome = (job, action) => {
  const r = job.result || {}, heading = action === "false-positive" ? "False positive recorded. No active strike from this case. Existing Discord actions remain recorded." : action === "dismiss" ? "Case dismissed. No strike added." : action === "undo-strike" ? "This case’s strike was removed. Previous messages are unchanged."
    : r.mode !== "enforce" ? "Review recorded only: report-only mode." : job.payload?.direction !== "input" ? "Reply issue recorded. No user strike." : "Review recorded.";
  const effects = Object.entries(r.actions || {}).filter(([name]) => actionNames[name]).map(([name, receipt]) => `${actionNames[name]}: ${receipt.phase === "accepted" ? "confirmed" : ["ambiguous", "sending"].includes(receipt.phase) ? "awaiting reconciliation" : receipt.phase}${receipt.reason ? ` — ${receipt.reason}` : ""}.`);
  return [heading, ...effects].join("\n").slice(0, 1900);
};

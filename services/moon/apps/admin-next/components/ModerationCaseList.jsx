"use client";
/** @file Versioned, preview-first staff decisions on brokered moderation cases. */
import {useState} from "react";
const labels = {confirm: "Review penalty", dismiss: "Dismiss", "false-positive": "False positive", "undo-strike": "Undo this strike", timeout: "Preview timeout", untimeout: "Remove Appa timeout"};
const effects = {remove: "Remove the original message", "warning-dm": "Send a private warning", "warning-public": "Post a channel notice", timeout: "Apply timeout"};

/** Render state-dependent case controls with explicit confirmation before penalties.
 * @param {object} props Redacted cases, write access and same-origin broker callback.
 * @returns {import("react").ReactElement} Case list.
 */
export default function ModerationCaseList({cases, canWrite, decide}) {
  const [preview, setPreview] = useState(null), [busy, setBusy] = useState(false), [notice, setNotice] = useState("");
  const act = async (row, action, apply = false) => {
    setBusy(true); setNotice("");
    try {
      const result = await decide({caseId: row.jobId, action, expectedRevision: row.view?.revision,
        requestId: crypto.randomUUID(), phase: row.view?.health ? "healthcheck" : !apply && ["confirm", "timeout"].includes(action) ? "preview" : "apply",
        ...(apply ? {previewId: preview.value.previewId} : {})});
      if (result.preview) setPreview({caseId: row.jobId, value: result.preview});
      else {setPreview(null); setNotice(result.outcome || (result.degraded ? "Local checks remain unavailable. No member penalty was created." : "Health check passed; the alert is updated."));}
    } catch (error) {setNotice(error.message); setPreview(null);}
    finally {setBusy(false);}
  };
  return <>
    <p role="status">{notice}</p>
    {!cases.length && <p className="admin-muted">No cases available. Current Discord staff membership is required to review cases.</p>}
    {cases.slice(0, 30).map(row => <section key={row.jobId} className="admin-panel">
      <h4>{row.view?.health ? "Local check health" : row.result?.decision?.category || "Review"} · {row.view?.state || "needs review"}</h4>
      <p>{row.view?.health ? "A check failure is not evidence of a violation. No user strike." : row.payload.direction === "output" ? "Generated reply — no user strike." : `${row.view?.strikes || 0} confirmed strikes in the current window.`}</p>
      <p>{row.result?.decision?.reason}</p>{row.payload.excerpt && <blockquote>{row.payload.excerpt}</blockquote>}
      {row.result?.decision?.evidence && <p className="admin-muted">Rule: {row.result.decision.category} · Evidence: {row.result.decision.evidence}</p>}
      <p className="admin-muted">{Object.entries(row.result?.actions || {}).filter(([name]) => name !== "report").map(([name, receipt]) => `${name}: ${receipt.phase}${receipt.reason ? ` (${receipt.reason})` : ""}`).join(" · ")}</p>
      {row.payload.messageId && <a href={`https://discord.com/channels/${row.payload.guildId}/${row.payload.channelId}/${row.payload.messageId}`} target="_blank" rel="noreferrer">Open original message</a>}
      <div className="admin-action-row">{(row.view?.health ? row.result?.dismissed ? [] : ["health"] : row.view?.controls || []).map(action => <button className="admin-button ghost" type="button" disabled={!canWrite || busy} key={action} onClick={() => act(row, action)}>{labels[action] || "Recheck health"}</button>)}</div>
      {preview?.caseId === row.jobId && <div role="region" aria-label="Penalty preview">
        <h4>Review before applying</h4><p>{preview.value.actions.length ? `Strike count after approval: ${preview.value.strikes}.` : "Record the review only. No Discord penalties in this mode."}</p>
        <ul>{preview.value.actions.map(action => <li key={action}>{effects[action] || action}{action === "timeout" ? ` (${preview.value.timeoutMinutes} minutes)` : ""}</li>)}</ul>
        <p className="admin-muted">Expires after five minutes. Changes to the case, member roles or policy require a fresh preview. Discord delivery results appear on the case.</p>
        <button className="admin-button" disabled={busy || !canWrite} onClick={() => act(row, preview.value.action, true)}>Apply reviewed actions</button>{" "}
        <button className="admin-button ghost" disabled={busy} onClick={() => setPreview(null)}>Cancel</button>
      </div>}
    </section>)}
  </>;
}

"use client";
/** @file Conversation access and Appa moderation settings. */
const ids = v => String(v || "").split(/[\s,]+/).filter(Boolean);
/** Render brokered AI controls without exposing internal endpoints to readers.
 * @param {object} props Settings, mutation callbacks, access and redacted cases.
 * @returns {import("react").ReactElement} AI administration panel.
 */
export default function DiscordAiControls({draft, setNoonaChat, setAppa, canWrite, cases = [], decide}) {
  const m = draft.appa.moderation || {}, setModeration = patch => setAppa({moderation: {...m, ...patch}});
  return <article className="admin-panel admin-discord-ai">
    <div className="admin-section-heading"><div><div className="admin-kicker">Conversation & moderation</div><h2>Noona and Appa</h2>
      <p className="admin-muted">Noona uses temporary conversation context. Personalized public picks keep reading history private. Appa checks content locally and reports to a private staff channel.</p></div></div>
    <div className="admin-task-form">
      <label><span>Active conversation channel IDs</span><textarea disabled={!canWrite} value={(draft.noonaChat.activeChannelIds || []).join("\n")} onChange={e => setNoonaChat({activeChannelIds: ids(e.target.value)})} /></label>
      <label><span>Reader role IDs</span><textarea disabled={!canWrite} value={(draft.noonaChat.readerRoleIds || []).join("\n")} onChange={e => setNoonaChat({readerRoleIds: ids(e.target.value)})} /></label>
      <label><span>Appa administrator role IDs</span><textarea disabled={!canWrite} value={(draft.appa.adminRoleIds || []).join("\n")} onChange={e => setAppa({adminRoleIds: ids(e.target.value)})} /></label>
      <label><span>Moderation channel IDs (includes their threads)</span><textarea disabled={!canWrite} value={(m.channelIds || []).join("\n")} onChange={e => setModeration({channelIds: ids(e.target.value)})} /></label>
      <label><span>Private moderation report channel ID</span><input disabled={!canWrite} value={m.reportChannelId || ""} onChange={e => setModeration({reportChannelId: e.target.value.trim()})} /></label>
      <label><span>Moderation mode</span><select disabled={!canWrite} value={m.mode || "observe"} onChange={e => setModeration({mode: e.target.value})}><option value="observe">Report only</option><option value="enforce">Warn, remove and timeout</option></select></label>
      <label><span>Strikes within 24 hours before timeout</span><input type="number" min="2" max="10" disabled={!canWrite} value={m.strikesBeforeTimeout || 3} onChange={e => setModeration({strikesBeforeTimeout: Number(e.target.value)})} /></label>
      <label><span>Timeout minutes</span><input type="number" min="1" max="60" disabled={!canWrite} value={m.timeoutMinutes || 10} onChange={e => setModeration({timeoutMinutes: Number(e.target.value)})} /></label>
    </div>
    <div className="admin-checkbox-grid"><label><input type="checkbox" disabled={!canWrite} checked={m.enabled === true} onChange={e => setModeration({enabled: e.target.checked})} /> Enable local moderation</label></div>
    <p className="admin-muted">Normal swearing, friendly teasing and non-graphic mature discussion are allowed. Uncertain content and unsupported media require moderator review. Case evidence expires after 30 days. Failed checks do not create strikes.</p>
    <h3>Recent cases</h3>
    {!cases.length && <p className="admin-muted">No cases available. Current Discord staff membership is required to review cases.</p>}
    {cases.slice(0, 30).map(row => <div key={row.jobId} className="admin-panel"><p><strong>{row.result?.decision?.category || "Review"}</strong> · {row.result?.dismissed ? "dismissed" : row.result?.confirmed ? "confirmed" : "pending"}</p>
      <p>{row.payload.direction === "output" ? "Generated reply — no user strikes. " : ""}{row.result?.decision?.reason}</p><p className="admin-muted">{Object.entries(row.result?.actions || {}).map(([name, receipt]) => `${name}: ${receipt.phase}`).join(" · ")}</p><a href={`https://discord.com/channels/${row.payload.guildId}/${row.payload.channelId}/${row.payload.messageId}`} target="_blank" rel="noreferrer">Open original message</a>
      <div className="admin-action-row">{["confirm", "dismiss", "undo-strike", "timeout", "untimeout"].map((action, i) => <button className="admin-button ghost" type="button" disabled={!canWrite || row.payload.direction === "output" && ["timeout", "untimeout"].includes(action)} key={action} onClick={() => decide(row.jobId, action)}>{["Confirm violation", "Dismiss", "Undo strike", "Timeout", "Remove timeout"][i]}</button>)}</div>
    </div>)}
  </article>;
}

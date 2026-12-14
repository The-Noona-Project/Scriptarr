"use client";
/** @file Conversation access and Appa moderation settings. */
import ModerationCaseList from "./ModerationCaseList.jsx";
const ids = v => String(v || "").split(/[\s,]+/).filter(Boolean);
/** Render brokered AI controls without exposing internal endpoints to readers.
 * @param {object} props Settings, mutation callbacks, access and redacted cases.
 * @returns {import("react").ReactElement} AI administration panel.
 */
export default function DiscordAiControls({draft, setNoonaChat, setAppa, canWrite, cases = [], decide, rollout = {}}) {
  const m = draft.appa.moderation || {}, setModeration = patch => setAppa({moderation: {...m, ...patch}});
  return <article className="admin-panel admin-discord-ai">
    <div className="admin-section-heading"><div><div className="admin-kicker">Conversation & moderation</div><h2>Noona and Appa</h2>
      <p className="admin-muted">Noona uses temporary conversation context. Personalized public picks keep reading history private. Appa checks content locally and reports to a private staff channel.</p></div></div>
    <div className="admin-task-form">
      <label><span>Active conversation channel IDs</span><textarea disabled={!canWrite} value={(draft.noonaChat.activeChannelIds || []).join("\n")} onChange={e => setNoonaChat({activeChannelIds: ids(e.target.value)})} /></label>
      <label><span>Reader role IDs</span><textarea disabled={!canWrite} value={(draft.noonaChat.readerRoleIds || []).join("\n")} onChange={e => setNoonaChat({readerRoleIds: ids(e.target.value)})} /></label>
      <label><span>Appa administrator role IDs</span><textarea disabled={!canWrite} value={(draft.appa.adminRoleIds || []).join("\n")} onChange={e => setAppa({adminRoleIds: ids(e.target.value)})} /></label>
      <label><span>Moderation staff role IDs (Mods and Helpers)</span><textarea disabled={!canWrite} value={(m.staffRoleIds || draft.appa.adminRoleIds || []).join("\n")} onChange={e => setModeration({staffRoleIds: ids(e.target.value)})} /></label>
      <label><span>Moderation channel IDs (includes their threads)</span><textarea disabled={!canWrite} value={(m.channelIds || []).join("\n")} onChange={e => setModeration({channelIds: ids(e.target.value)})} /></label>
      <label><span>Private moderation report channel ID</span><input disabled={!canWrite} value={m.reportChannelId || ""} onChange={e => setModeration({reportChannelId: e.target.value.trim()})} /></label>
      <label><span>Moderation mode</span><select disabled={!canWrite} value={m.mode || "observe"} onChange={e => setModeration({mode: e.target.value})}><option value="observe">Report only</option><option value="enforce">Warn, remove and timeout</option></select></label>
      <label><span>Penalty approval</span><select disabled={!canWrite} value={m.approvalPolicy || "staff"} onChange={e => setModeration({approvalPolicy: e.target.value})}><option value="staff">Staff approval for every penalty</option><option value="limited-auto" disabled={!rollout.eligible}>Validated removal and private warnings</option></select></label>
      <label><span>Strike reference threshold (timeouts stay staff-approved)</span><input type="number" min="2" max="10" disabled={!canWrite} value={m.strikesBeforeTimeout || 3} onChange={e => setModeration({strikesBeforeTimeout: Number(e.target.value)})} /></label>
      <label><span>Timeout minutes</span><input type="number" min="1" max="60" disabled={!canWrite} value={m.timeoutMinutes || 10} onChange={e => setModeration({timeoutMinutes: Number(e.target.value)})} /></label>
    </div>
    <div className="admin-checkbox-grid"><label><input type="checkbox" disabled={!canWrite} checked={m.enabled === true} onChange={e => setModeration({enabled: e.target.checked})} /> Enable local moderation</label></div>
    <p className="admin-muted">Ordinary swearing, teasing, fragments and book discussions are allowed. Only evidence-backed concerns reach staff. Timeouts always need staff approval; automatic actions never post public warnings. Context is temporary; case evidence expires after 30 days.</p>
    <p className="admin-muted">Tuning: {rollout.assessedMessages || 0} messages assessed · {rollout.falsePositives || 0} false positives · benchmark {rollout.benchmarkPassed ? "passed" : "pending or failed"}. Limited automation requires a passing benchmark, 100 assessed messages, 24 hours of observation and no confirmed false positives.</p>
    <h3>Recent cases</h3>
    <ModerationCaseList cases={cases} canWrite={canWrite} decide={decide} />
  </article>;
}

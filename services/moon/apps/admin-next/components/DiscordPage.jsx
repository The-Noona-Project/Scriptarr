"use client";

/**
 * @file Dedicated Discord settings page for Moon admin.
 */

import ServerEditor from "./ServerEditor.jsx";
import DiscordAiControls from "./DiscordAiControls.jsx";
import {useEffect, useMemo, useState} from "react";
import {hasAdminGrant} from "../lib/access.js";
import {requestJson, useAdminEventStaleness, useAdminJson} from "../lib/api.js";
import {buildDiscordCommandRows, normalizeDiscordSettings} from "../lib/adminDiscord.js";
import {formatDate, formatDisplayValue, normalizeString} from "../lib/format.js";
import {AdminActionBanner, AdminDenseTable, AdminStatusBadge} from "./AdminUi.jsx";

const normalizeArray = (value) => Array.isArray(value) ? value : [];
const RELEASE_LIBRARY_TYPES = ["manga", "manhwa", "manhua", "oel", "webtoon", "comic"];

const parseChannelIds = (value) => normalizeString(value)
  .split(/[\s,]+/g)
  .map((entry) => normalizeString(entry))
  .filter(Boolean);

const formatChannelIds = (value) => normalizeArray(value).map((entry) => normalizeString(entry)).filter(Boolean).join("\n");
const formatTypeLabel = (value) => normalizeString(value)
  .replace(/-/g, " ")
  .replace(/\b\w/g, (letter) => letter.toUpperCase());

const patchNested = (source, key, patch) => ({
  ...source,
  [key]: {
    ...(source[key] || {}),
    ...patch
  }
});

/**
 * Render the dedicated Discord admin page.
 *
 * @param {{user: Record<string, any>}} props
 * @returns {import("react").ReactNode}
 */
export const DiscordPage = ({user}) => {
  const {loading, refreshing, error, data, refresh, setData} = useAdminJson("/api/moon/v3/admin/discord", {
    fallback: {settings: normalizeDiscordSettings({}), runtime: {}, commandCatalog: []}
  });
  const sections = ["Connections","Server editor","Access","Delivery","Chat","Moderation","Games","Commands"];
  const [tab, setTab] = useState("Connections");
  const [member, setMember] = useState("");
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    if (sections.includes(query.get("tab"))) setTab(query.get("tab"));
    setMember(query.get("member") || "");
  }, []);
  const [draft, setDraft] = useState(() => normalizeDiscordSettings({}));
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [failure, setFailure] = useState("");
  const live = useAdminEventStaleness({
    domains: ["discord"],
    locked: busy !== "",
    onStale: () => {},
    onRefresh: refresh
  });
  const canWrite = hasAdminGrant(user, "discord", "write");
  const canRevealTriviaAnswer = hasAdminGrant(user, "discord", "root");
  const [answerCopied, setAnswerCopied] = useState(false);

  useEffect(() => {
    setDraft(normalizeDiscordSettings(data?.settings));
  }, [data?.settings]);

  const persistDraft = async () => {
    const result = await requestJson("/api/moon/v3/admin/discord", {
      method: "PUT",
      json: draft
    });
    if (!result.ok) {
      return result;
    }
    setData(result.payload);
    setDraft(normalizeDiscordSettings(result.payload?.settings));
    return result;
  };

  const commandRows = useMemo(() => buildDiscordCommandRows(
    draft,
    data?.commandCatalog,
    data?.runtime?.commandInventory
  ), [data?.commandCatalog, data?.runtime?.commandInventory, draft]);

  const setField = (patch) => setDraft((current) => ({...current, ...patch}));
  const setOnboarding = (patch) => setDraft((current) => patchNested(current, "onboarding", patch));
  const setNotifications = (patch) => setDraft((current) => patchNested(current, "notifications", patch));
  const setReleaseTypeChannel = (typeSlug, channelId) => setDraft((current) => ({
    ...current,
    notifications: {
      ...current.notifications,
      releaseChannelIdsByLibraryType: {
        ...(current.notifications?.releaseChannelIdsByLibraryType || {}),
        [typeSlug]: channelId
      }
    }
  }));
  const setNoonaChat = (patch) => setDraft((current) => patchNested(current, "noonaChat", patch));
  const setAppa = (patch) => setDraft((current) => patchNested(current, "appa", patch));
  const setTrivia = (patch) => setDraft((current) => patchNested(current, "trivia", patch));
  const setCommand = (id, patch) => setDraft((current) => ({
    ...current,
    commands: {
      ...current.commands,
      [id]: {
        ...(current.commands[id] || {enabled: true, roleId: ""}),
        ...patch
      }
    }
  }));
  const setAppaCommand = (id, patch) => setDraft((current) => ({
    ...current,
    appa: {
      ...current.appa,
      commands: {
        ...current.appa.commands,
        [id]: {
          ...(current.appa.commands[id] || {enabled: true, roleId: ""}),
          ...patch
        }
      }
    }
  }));

  const runAction = async (label, url, options = {}, onSuccess = null) => {
    setBusy(label);
    setNotice("");
    setFailure("");
    const result = await requestJson(url, options);
    setBusy("");
    if (!result.ok) {
      setFailure(result.payload?.error || `${label} failed.`);
      return;
    }
    onSuccess?.(result.payload);
    setNotice(result.payload?.queued ? `${label} queued.` : `${label} completed.`);
  };

  const saveThenRunAction = async (label, url, options = {}, onSuccess = null) => {
    setBusy(label);
    setNotice("");
    setFailure("");
    const saved = await persistDraft();
    if (!saved.ok) {
      setBusy("");
      setFailure(saved.payload?.error || "Discord settings could not be saved before that action.");
      return;
    }
    const result = await requestJson(url, options);
    setBusy("");
    if (!result.ok) {
      setFailure(result.payload?.error || `${label} failed.`);
      return;
    }
    onSuccess?.(result.payload);
    setNotice(result.payload?.queued ? `${label} queued.` : `${label} completed.`);
  };

  const save = () => runAction(
    "Save Discord settings",
    "/api/moon/v3/admin/discord",
    {method: "PUT", json: draft},
    (payload) => {
      setData(payload);
      setDraft(normalizeDiscordSettings(payload?.settings));
    }
  );

  const reload = () => runAction(
    "Reload Discord runtime",
    "/api/moon/v3/admin/discord/runtime/reload",
    {method: "POST", json: {}},
    setData
  );

  const testOnboarding = () => runAction(
    "Send onboarding test",
    "/api/moon/v3/admin/discord/onboarding/test",
    {method: "POST", json: {...draft, username: user?.username || "Admin"}}
  );

  const testRelease = () => runAction(
    "Send release test",
    "/api/moon/v3/admin/discord/release-notifications/test",
    {method: "POST", json: draft}
  );

  const testUpdate = () => runAction(
    "Send update test",
    "/api/moon/v3/admin/discord/update-notifications/test",
    {method: "POST", json: draft}
  );

  const clearNoonaMemory = (scope = "all", discordUserId = "") => runAction(
    scope === "user" ? "Clear Noona user memory" : scope === "server" ? "Clear Noona server memory" : "Clear Noona memory",
    "/api/moon/v3/admin/discord/noona-memory",
    {method: "DELETE", json: {scope, discordUserId}},
    (payload) => setData((current) => ({
      ...(current || {}),
      noonaMemory: payload?.memory || current?.noonaMemory
    }))
  );

  const startTrivia = () => {
    if (!draft.trivia.enabled) {
      setFailure("Enable trivia before starting a round.");
      return;
    }
    if (!draft.trivia.channelId) {
      setFailure("Set a trivia channel id before starting a round.");
      return;
    }
    saveThenRunAction(
      "Start trivia",
      "/api/moon/v3/admin/discord/trivia/start",
      {method: "POST", json: {force: true}},
      () => void refresh()
    );
  };

  const stopTrivia = () => runAction(
    "Stop trivia",
    "/api/moon/v3/admin/discord/trivia/stop",
    {method: "POST", json: {}},
    () => void refresh()
  );

  const testLeaderboard = () => {
    if (!draft.trivia.channelId && !draft.trivia.leaderboardChannelId) {
      setFailure("Set a trivia or leaderboard channel id before posting a leaderboard.");
      return;
    }
    saveThenRunAction(
      "Post trivia leaderboard",
      "/api/moon/v3/admin/discord/trivia/leaderboard/test",
      {method: "POST", json: {window: "all", defer: true}}
    );
  };

  const copyTriviaAnswer = async (answer) => {
    const normalized = normalizeString(answer);
    if (!normalized) {
      return;
    }
    await navigator.clipboard?.writeText(normalized);
    setAnswerCopied(true);
    window.setTimeout(() => setAnswerCopied(false), 2000);
  };

  if (loading) {
    return (
      <section className="admin-panel admin-state-panel">
        <div className="admin-kicker">System</div>
        <h2>Loading Discord</h2>
        <p>Moon is loading Portal Discord settings and runtime state.</p>
      </section>
    );
  }

  if (error) {
    return (
      <section className="admin-panel admin-state-panel is-danger">
        <div className="admin-kicker">System</div>
        <h2>Discord unavailable</h2>
        <p>{error}</p>
      </section>
    );
  }

  const runtime = data?.runtime || {};
  const triviaRuntime = data?.triviaRuntime || {};
  const noonaMemory = data?.noonaMemory || {};
  const appaAudit = normalizeArray(data?.appaAudit?.events);
  const noonaUsers = normalizeArray(noonaMemory.users);
  const noonaCapability = runtime.capabilities?.noonaChat || {};
  const appaCapability = runtime.capabilities?.appa || {};
  const noonaAllowedChannelCount = normalizeArray(draft.noonaChat.allowedChannelIds).length;
  const appaAllowedChannelCount = normalizeArray(draft.appa.adminMentionChannelIds).length;
  const activeTriviaRound = triviaRuntime.activeRound || null;
  const latestTriviaRound = triviaRuntime.latestRound || activeTriviaRound || null;
  const triviaAnswer = normalizeString(activeTriviaRound?.answer || latestTriviaRound?.answer);
  const triviaAnswerUrl = normalizeString(latestTriviaRound?.moonTitleUrl || latestTriviaRound?.sourceUrl);
  const triviaGuesses = normalizeArray(triviaRuntime.recentGuesses);
  const commandCount = normalizeArray(runtime.commandInventory).length;
  const releaseChannels = draft.notifications.releaseChannelIdsByLibraryType || {};
  const hasReleaseChannel = Boolean(
    normalizeString(draft.notifications.releaseChannelId)
    || Object.values(releaseChannels).some((channelId) => normalizeString(channelId))
  );

  return (
    <>
      <section className="admin-panel">
        <div className="admin-section-heading">
          <div>
            <div className="admin-kicker">System</div>
            <h2>Discord</h2>
            <p className="admin-muted">Guild workflow settings, slash-command access, onboarding, release posts, and Noona chat.</p>
          </div>
          <AdminStatusBadge tone={runtime.connected ? "good" : "warning"}>
            {refreshing ? "refreshing" : runtime.connected ? "connected" : formatDisplayValue(runtime.connectionState, "degraded")}
          </AdminStatusBadge>
        </div>
        {failure ? <AdminActionBanner tone="bad">{failure}</AdminActionBanner> : null}
        {notice ? <AdminActionBanner tone="good">{notice}</AdminActionBanner> : null}
        <div className="admin-metric-grid">
          <article className="admin-metric-card"><span>Auth</span><strong>{runtime.authConfigured ? "configured" : "missing"}</strong></article>
          <article className="admin-metric-card"><span>Bot token</span><strong>{runtime.botTokenConfigured ? "configured" : "missing"}</strong></article>
          <article className="admin-metric-card"><span>Appa</span><strong>{runtime.appa?.connected ? "connected" : draft.appa.enabled ? formatDisplayValue(runtime.appa?.mode, "pending") : "fallback"}</strong></article>
          <article className="admin-metric-card"><span>Registered guild</span><strong>{formatDisplayValue(runtime.registeredGuildId, "unknown")}</strong></article>
          <article className="admin-metric-card"><span>Commands</span><strong>{commandCount}</strong></article>
        </div>
        <div className="admin-log-meta">
          <span>Live stream: {live.state}</span>
          <span>Last sync: {formatDate(runtime.portal?.runtime?.lastSyncAt || runtime.lastSyncAt)}</span>
          <span>Default avatar: {formatDisplayValue(runtime.lastBotAvatarSyncStatus, runtime.botIdentity ? `${runtime.botIdentity} pending` : "none")}</span>
          <span>Appa avatar: {formatDisplayValue(runtime.appa?.lastBotAvatarSyncStatus, "none")}</span>
          <span>Last Noona mention: {formatDate(runtime.lastNoonaMentionAt)}</span>
          <span>Last Appa review: {formatDate(runtime.appa?.lastReviewAt)}</span>
          <span>Warning: {formatDisplayValue(runtime.warning || runtime.syncError || runtime.error, "none")}</span>
        </div>
      </section>

      <nav className="ops-row" aria-label="Discord tools">
        {sections.map(name=><button key={name} className={"admin-button "+(tab===name?"solid":"ghost")} aria-pressed={tab===name} onClick={()=>setTab(name)}>{name}</button>)}
      </nav>
      {["Commands","Access"].includes(tab) && <div><button className="admin-button solid" disabled={!canWrite || !!busy} onClick={save}>Save settings</button></div>}
      {tab==="Server editor" && <ServerEditor owner={user?.isOwner || user?.role==="owner"}/>}
      {tab==="Delivery" && <section className="ops-panel"><h3>Recent delivery events</h3>
        {!data?.deliveries?.length && <p>No recent delivery events recorded.</p>}
        {data?.deliveries?.map((row,i)=><p key={i}>{formatDate(row.at)} · {row.type}</p>)}
      </section>}
      <section className="admin-settings-grid" hidden={["Server editor","Commands"].includes(tab)}>
        <article hidden={tab!=="Connections"} className="admin-panel">
          <div className="admin-section-heading">
            <div>
              <div className="admin-kicker">Guild</div>
              <h2>Runtime identifiers</h2>
            </div>
          </div>
          <div className="admin-task-form">
            <label>
              <span>Guild id</span>
              <input disabled={!canWrite} value={draft.guildId} onChange={(event) => setField({guildId: event.target.value})} />
            </label>
            <label>
              <span>Public Discord invite</span>
              <input type="url" placeholder="https://discord.gg/…" disabled={!canWrite} value={draft.inviteUrl}
                onChange={event => setField({inviteUrl:event.target.value})}/>
              <small>Shown on sign-in and Reader access screens. Use a permanent invite to #welcome.</small>
            </label>
            <label>
              <span>Superuser id</span>
              <input disabled={!canWrite} value={draft.superuserId} onChange={(event) => setField({superuserId: event.target.value})} />
            </label>
            <label>
              <span>Release channel id</span>
              <input disabled={!canWrite} value={draft.notifications.releaseChannelId} onChange={(event) => setNotifications({releaseChannelId: event.target.value})} />
            </label>
            {RELEASE_LIBRARY_TYPES.map((typeSlug) => (
              <label key={typeSlug}>
                <span>{formatTypeLabel(typeSlug)} release channel</span>
                <input
                  disabled={!canWrite}
                  value={releaseChannels[typeSlug] || ""}
                  onChange={(event) => setReleaseTypeChannel(typeSlug, event.target.value)}
                />
              </label>
            ))}
            <label>
              <span>Staff announcement review channel ID</span>
              <input disabled={!canWrite} value={draft.notifications.announcementStaffChannelId || ""} onChange={(event) => setNotifications({announcementStaffChannelId: event.target.value})} />
            </label>
            <label>
              <span>Update channel id</span>
              <input disabled={!canWrite} value={draft.notifications.updateChannelId} onChange={(event) => setNotifications({updateChannelId: event.target.value})} />
            </label>
          </div>
          <div className="admin-action-row">
            <button className="admin-button solid" type="button" disabled={!canWrite || busy !== ""} onClick={save}>Save settings</button>
            <button className="admin-button ghost" type="button" disabled={!canWrite || busy !== ""} onClick={reload}>Reload runtime</button>
            <button className="admin-button ghost" type="button" disabled={!canWrite || busy !== "" || !hasReleaseChannel} onClick={testRelease}>Test release post</button>
            <button className="admin-button ghost" type="button" disabled={!canWrite || busy !== "" || !draft.notifications.updateChannelId} onClick={testUpdate}>Test update post</button>
          </div>
        </article>

        <article hidden={tab!=="Delivery"} className="admin-panel">
          <div className="admin-section-heading"><div>
            <div className="admin-kicker">Reader alerts</div><h2>Notification roles and title actions</h2>
            <p className="admin-muted">Permission-free opt-in roles mention readers for new titles and grouped chapter updates. Individual title follows send private chapter DMs.</p>
          </div></div>
          <div className="admin-task-form">
            <label><span>Enable persistent follow/save controls and chapter-ready DMs</span>
              <input type="checkbox" disabled={!canWrite} checked={draft.notifications.readerActionsEnabled} onChange={event => setNotifications({readerActionsEnabled: event.target.checked})} />
            </label>
            <label><span>Get-roles channel</span><input readOnly value={draft.notifications.notificationRoleChannelId} /></label>
            <label><span>Role panel message</span><input readOnly value={draft.notifications.notificationRoleMessageId} /></label>
            {["manga", "manhwa", "manhua", "oel"].map(type => <label key={type}><span>{type === "oel" ? "OEL" : formatTypeLabel(type)} notification role</span>
              <input readOnly value={draft.notifications.notificationRoleIdsByLibraryType[type] || ""} /></label>)}
          </div>
          <div className="admin-action-row">
            <button className="admin-button solid" disabled={!canWrite || busy !== ""} onClick={save}>Save settings</button>
            <button className="admin-button ghost" disabled={!(user?.isOwner || user?.role==="owner") || busy !== "" || !draft.guildId || !hasReleaseChannel}
              onClick={() => saveThenRunAction("Provision or repair notification roles", "/api/moon/v3/admin/discord/notification-roles/reconcile", {method: "POST", json: {}}, () => refresh())}>Provision / repair roles and panel</button>
          </div>
        </article>

        {tab==="Moderation" && member && <button className="admin-button" onClick={()=>setMember("")}>Filtering cases for {member} · Show all</button>}
        {tab==="Moderation" && <DiscordAiControls draft={draft} setNoonaChat={setNoonaChat} setAppa={setAppa} canWrite={canWrite}
          cases={(data?.moderationCases || []).filter(row=>!member||row.payload?.discordUserId===member)} rollout={data?.moderationRollout || {}} decide={async body => {
            const result = await requestJson("/api/moon/v3/admin/discord/ai/cases/action", {method: "POST", json: body});
            if (!result.ok) throw new Error(result.payload?.error || "Case action unavailable.");
            if (body.phase !== "preview") void refresh();
            return result.payload;
          }} />}
        <article hidden={tab!=="Chat"} className="admin-panel">
          <div className="admin-section-heading">
            <div>
              <div className="admin-kicker">Noona Chat</div>
              <h2>Mention replies</h2>
              <p className="admin-muted">Public replies use temporary conversation context and local AI. Configured Reader roles can chat; additional access is managed in <a href="/admin/users">Users</a> with Member-AI or another Noona Chat group.</p>
            </div>
            <AdminStatusBadge tone={draft.noonaChat.enabled ? "good" : "queued"}>
              {draft.noonaChat.enabled ? "enabled" : "disabled"}
            </AdminStatusBadge>
          </div>
          <div className="admin-task-form">
            <label>
              <span>Enabled</span>
              <select disabled={!canWrite} value={draft.noonaChat.enabled ? "true" : "false"} onChange={(event) => setNoonaChat({enabled: event.target.value === "true"})}>
                <option value="true">Enabled</option>
                <option value="false">Disabled</option>
              </select>
            </label>
            <label>
              <span>Proposal mode</span>
              <select disabled={!canWrite} value={draft.noonaChat.proposalMode} onChange={(event) => setNoonaChat({proposalMode: event.target.value})}>
                <option value="conservative">Conservative</option>
                <option value="off">Off</option>
              </select>
            </label>
            <label>
              <span>Allowed channel ids</span>
              <textarea
                disabled={!canWrite}
                rows={4}
                placeholder="Empty means any guild channel"
                value={formatChannelIds(draft.noonaChat.allowedChannelIds)}
                onChange={(event) => setNoonaChat({allowedChannelIds: parseChannelIds(event.target.value)})}
              />
            </label>
          </div>
          <div className="admin-checkbox-grid">
            <label><input disabled={!canWrite} type="checkbox" checked={draft.noonaChat.memoryEnabled} onChange={(event) => setNoonaChat({memoryEnabled: event.target.checked})} /> Memory enabled</label>
            <label><input disabled type="checkbox" checked={draft.noonaChat.publicReplies} readOnly /> Public replies</label>
          </div>
          <div className="admin-detail-grid">
            <span><strong>Mention status</strong>{formatDisplayValue(noonaCapability.status, draft.noonaChat.enabled ? "pending" : "disabled")}</span>
            <span><strong>Allowed scope</strong>{noonaAllowedChannelCount ? `${noonaAllowedChannelCount} channel${noonaAllowedChannelCount === 1 ? "" : "s"}` : "any guild channel"}</span>
            <span><strong>Last channel</strong>{formatDisplayValue(runtime.lastNoonaMentionChannelId, "none")}</span>
            <span><strong>Last user</strong>{formatDisplayValue(runtime.lastNoonaMentionUserId, "none")}</span>
            <span><strong>Users remembered</strong>{noonaMemory.userCount || 0}</span>
            <span><strong>User facts</strong>{noonaMemory.userFactCount || 0}</span>
            <span><strong>Server lore</strong>{noonaMemory.serverFactCount || 0}</span>
            <span><strong>Last error</strong>{formatDisplayValue(runtime.lastNoonaMentionError, "none")}</span>
          </div>
          {noonaCapability.detail ? (
            <div className="admin-log-box">
              <div className="admin-kicker">Mention chat runtime</div>
              <p>{noonaCapability.detail}</p>
            </div>
          ) : null}
          {normalizeArray(noonaMemory.serverFacts).length ? (
            <div className="admin-log-box">
              <div className="admin-kicker">Server lore</div>
              <p>{normalizeArray(noonaMemory.serverFacts).join("; ")}</p>
            </div>
          ) : null}
          <AdminDenseTable
            rows={noonaUsers}
            getKey={(row) => row.discordUserId}
            empty="No durable Noona memory has been saved yet."
            columns={[
              {key: "user", label: "User", render: (row) => (
                <span>
                  <strong>{formatDisplayValue(row.username, "Discord user")}</strong>
                  <br />
                  <span className="admin-muted">{formatDisplayValue(row.discordUserId, "unknown id")}</span>
                </span>
              )},
              {key: "facts", label: "Facts", render: (row) => `${row.factCount || 0}`},
              {key: "updated", label: "Updated", render: (row) => formatDate(row.updatedAt)},
              {key: "actions", label: "Actions", render: (row) => (
                <button
                  className="admin-button ghost"
                  type="button"
                  disabled={!canWrite || busy !== ""}
                  onClick={() => clearNoonaMemory("user", row.discordUserId)}
                >
                  Clear
                </button>
              )}
            ]}
          />
          <div className="admin-action-row">
            <button className="admin-button solid" type="button" disabled={!canWrite || busy !== ""} onClick={save}>Save settings</button>
            <button className="admin-button ghost" type="button" disabled={!canWrite || busy !== "" || !noonaMemory.serverFactCount} onClick={() => clearNoonaMemory("server")}>Clear server lore</button>
            <button className="admin-button ghost" type="button" disabled={!canWrite || busy !== "" || (!noonaMemory.userCount && !noonaMemory.serverFactCount)} onClick={() => clearNoonaMemory("all")}>Clear all memory</button>
          </div>
          <p className="admin-muted">Message Content intent must be enabled in the Discord developer portal for mentions and trivia guesses to arrive.</p>
        </article>

        <article hidden={tab!=="Moderation"} className="admin-panel">
          <div className="admin-section-heading">
            <div>
              <div className="admin-kicker">Appa</div>
              <h2>Admin bot and review</h2>
              <p className="admin-muted">Appa owns admin Discord controls when configured, reviews public Noona replies, and posts only serious corrections.</p>
            </div>
            <AdminStatusBadge tone={draft.appa.enabled ? runtime.appa?.connected ? "good" : "warning" : "queued"}>
              {draft.appa.enabled ? runtime.appa?.connected ? "connected" : "enabled" : "fallback"}
            </AdminStatusBadge>
          </div>
          <div className="admin-task-form">
            <label>
              <span>Enabled</span>
              <select disabled={!canWrite} value={draft.appa.enabled ? "true" : "false"} onChange={(event) => setAppa({enabled: event.target.value === "true"})}>
                <option value="true">Enabled</option>
                <option value="false">Disabled</option>
              </select>
            </label>
            <label>
              <span>Review mode</span>
              <select disabled={!canWrite} value={draft.appa.reviewEnabled ? "true" : "false"} onChange={(event) => setAppa({reviewEnabled: event.target.value === "true"})}>
                <option value="true">Enabled</option>
                <option value="false">Disabled</option>
              </select>
            </label>
            <label>
              <span>Correction mode</span>
              <select disabled={!canWrite} value={draft.appa.correctionMode} onChange={(event) => setAppa({correctionMode: event.target.value})}>
                <option value="serious">Serious only</option>
                <option value="off">Off</option>
              </select>
            </label>
            <label>
              <span>Admin mention channel ids</span>
              <textarea
                disabled={!canWrite}
                rows={4}
                placeholder="Empty means any guild channel"
                value={formatChannelIds(draft.appa.adminMentionChannelIds)}
                onChange={(event) => setAppa({adminMentionChannelIds: parseChannelIds(event.target.value)})}
              />
            </label>
          </div>
          <div className="admin-detail-grid">
            <span><strong>Runtime</strong>{formatDisplayValue(appaCapability.status, draft.appa.enabled ? "pending" : "fallback")}</span>
            <span><strong>Allowed scope</strong>{appaAllowedChannelCount ? `${appaAllowedChannelCount} channel${appaAllowedChannelCount === 1 ? "" : "s"}` : "any guild channel"}</span>
            <span><strong>Last mention</strong>{formatDate(runtime.appa?.lastMentionAt)}</span>
            <span><strong>Last mention error</strong>{formatDisplayValue(runtime.appa?.lastMentionError, "none")}</span>
            <span><strong>Last verdict</strong>{formatDisplayValue(runtime.appa?.lastReviewVerdict, "none")}</span>
            <span><strong>Last correction</strong>{formatDate(runtime.appa?.lastCorrectionAt)}</span>
          </div>
          {appaCapability.detail ? (
            <div className="admin-log-box">
              <div className="admin-kicker">Appa runtime</div>
              <p>{appaCapability.detail}</p>
            </div>
          ) : null}
          <AdminDenseTable
            rows={appaAudit}
            getKey={(row) => row.sequence || row.id || row.createdAt}
            empty="No Appa public-review events have been recorded yet."
            columns={[
              {key: "createdAt", label: "Time", render: (row) => formatDate(row.createdAt)},
              {key: "severity", label: "Severity", render: (row) => <AdminStatusBadge tone={row.severity === "warning" ? "warning" : ""}>{formatDisplayValue(row.severity, "info")}</AdminStatusBadge>},
              {key: "message", label: "Event", render: (row) => formatDisplayValue(row.message, "review")},
              {key: "verdict", label: "Verdict", render: (row) => formatDisplayValue(row.metadata?.verdict, "ok")}
            ]}
          />
          <div className="admin-action-row">
            <button className="admin-button solid" type="button" disabled={!canWrite || busy !== ""} onClick={save}>Save settings</button>
          </div>
        </article>

        <article hidden={tab!=="Games"} className="admin-panel">
          <div className="admin-section-heading">
            <div>
              <div className="admin-kicker">Trivia</div>
              <h2>Noona title game</h2>
              <p className="admin-muted">Noona rotates summary, cover and choice games. The first correct answer wins XP; Trivia alerts are opt-in.</p>
            </div>
            <AdminStatusBadge tone={draft.trivia.enabled ? "good" : "queued"}>
              {draft.trivia.enabled ? "enabled" : "disabled"}
            </AdminStatusBadge>
          </div>
          <div className="admin-task-form">
            <label>
              <span>Enabled</span>
              <select disabled={!canWrite} value={draft.trivia.enabled ? "true" : "false"} onChange={(event) => setTrivia({enabled: event.target.value === "true"})}>
                <option value="true">Enabled</option>
                <option value="false">Disabled</option>
              </select>
            </label>
            <label>
              <span>Trivia channel id</span>
              <input disabled={!canWrite} value={draft.trivia.channelId} onChange={(event) => setTrivia({channelId: event.target.value})} />
            </label>
            <label>
              <span>Leaderboard channel id</span>
              <input disabled={!canWrite} value={draft.trivia.leaderboardChannelId} onChange={(event) => setTrivia({leaderboardChannelId: event.target.value})} placeholder="Defaults to trivia channel" />
            </label>
            <label><span>Trivia alert role id</span><input disabled={!canWrite} value={draft.trivia.alertRoleId} onChange={event => setTrivia({alertRoleId: event.target.value})} /></label>
            <label><span>Trivia administrator role id</span><input disabled={!canWrite} value={draft.trivia.adminRoleId} onChange={event => setTrivia({adminRoleId: event.target.value})} /></label>
            <label>
              <span>Round minutes</span>
              <input disabled={!canWrite} type="number" min="1" max="240" value={draft.trivia.roundDurationMinutes} onChange={(event) => setTrivia({roundDurationMinutes: event.target.value})} />
            </label>
            <label>
              <span>Cooldown min</span>
              <input disabled={!canWrite} type="number" min="1" max="1440" value={draft.trivia.cooldownMinMinutes} onChange={(event) => setTrivia({cooldownMinMinutes: event.target.value})} />
            </label>
            <label>
              <span>Cooldown max</span>
              <input disabled={!canWrite} type="number" min="1" max="1440" value={draft.trivia.cooldownMaxMinutes} onChange={(event) => setTrivia({cooldownMaxMinutes: event.target.value})} />
            </label>
            <label>
              <span>Base XP</span>
              <input disabled={!canWrite} type="number" min="1" value={draft.trivia.baseXp} onChange={(event) => setTrivia({baseXp: event.target.value})} />
            </label>
            <label>
              <span>Speed bonus max</span>
              <input disabled={!canWrite} type="number" min="0" value={draft.trivia.speedBonusMax} onChange={(event) => setTrivia({speedBonusMax: event.target.value})} />
            </label>
            <label>
              <span>Streak bonus</span>
              <input disabled={!canWrite} type="number" min="0" value={draft.trivia.streakBonusPerWin} onChange={(event) => setTrivia({streakBonusPerWin: event.target.value})} />
            </label>
            <label>
              <span>Streak cap</span>
              <input disabled={!canWrite} type="number" min="0" value={draft.trivia.streakBonusMax} onChange={(event) => setTrivia({streakBonusMax: event.target.value})} />
            </label>
          </div>
          <div className="admin-checkbox-grid">
            {["summary", "cover", "choice"].map(mode => <label key={mode}><input disabled={!canWrite} type="checkbox" checked={draft.trivia.modes.includes(mode)} onChange={event => setTrivia({modes: event.target.checked ? [...draft.trivia.modes, mode] : draft.trivia.modes.filter(value => value !== mode)})} /> {mode} rounds</label>)}
            <label><input disabled={!canWrite} type="checkbox" checked={draft.trivia.hintsEnabled} onChange={(event) => setTrivia({hintsEnabled: event.target.checked})} /> Timed hints</label>
            <label><input disabled={!canWrite} type="checkbox" checked={draft.trivia.aiMatchingEnabled} onChange={(event) => setTrivia({aiMatchingEnabled: event.target.checked})} /> AI borderline matching</label>
            <label><input disabled={!canWrite} type="checkbox" checked={draft.trivia.leaderboardAfterRound} onChange={(event) => setTrivia({leaderboardAfterRound: event.target.checked})} /> Post leaderboard after rounds</label>
          </div>
          <div className="admin-detail-grid">
            <span><strong>Current round</strong>{activeTriviaRound?.id ? formatDisplayValue(activeTriviaRound.status, "open") : "none"}</span>
            <span><strong>Answer</strong>{activeTriviaRound?.answerHidden ? "hidden" : formatDisplayValue(triviaAnswer, "unknown")}</span>
            <span><strong>Ends</strong>{activeTriviaRound?.expiresAt ? formatDate(activeTriviaRound.expiresAt) : "Unknown"}</span>
            <span><strong>Daily leader</strong>{formatDisplayValue(triviaRuntime.leaderboard?.rows?.[0]?.username, "none")}</span>
          </div>
          {latestTriviaRound?.prompt ? (
            <div className="admin-log-box">
              <div className="admin-kicker">Current clue</div>
              <p>{latestTriviaRound.prompt}</p>
            </div>
          ) : null}
          {canRevealTriviaAnswer && triviaAnswer ? (
            <div className="admin-action-row">
              {triviaAnswerUrl ? <a className="admin-button ghost" href={triviaAnswerUrl} target="_blank" rel="noreferrer">Open answer</a> : null}
              <button className="admin-button ghost" type="button" onClick={() => copyTriviaAnswer(triviaAnswer)}>
                {answerCopied ? "Copied" : "Copy answer"}
              </button>
            </div>
          ) : null}
          {activeTriviaRound?.answerHidden ? (
            <p className="admin-muted">Active answers are only revealed to owner or discord root admins.</p>
          ) : null}
          <AdminDenseTable
            rows={triviaGuesses}
            getKey={(row) => row.id}
            empty="No guesses recorded for the latest round."
            columns={[
              {key: "createdAt", label: "Time", render: (row) => formatDate(row.createdAt)},
              {key: "user", label: "User", render: (row) => formatDisplayValue(row.username, row.discordUserId)},
              {key: "guess", label: "Guess", render: (row) => row.redacted ? "hidden during active round" : formatDisplayValue(row.content, "blank")},
              {key: "result", label: "Result", render: (row) => (
                <AdminStatusBadge tone={row.correct ? "good" : row.close ? "warning" : ""}>
                  {row.correct ? "correct" : row.close ? "close" : "wrong"}
                </AdminStatusBadge>
              )},
              {key: "matchedBy", label: "Matched by", render: (row) => formatDisplayValue(row.matchedBy, "deterministic")}
            ]}
          />
          <div className="admin-action-row">
            <button className="admin-button solid" type="button" disabled={!canWrite || busy !== ""} onClick={save}>Save settings</button>
            <button className="admin-button ghost" type="button" disabled={!canWrite || busy !== "" || !draft.trivia.enabled || !draft.trivia.channelId} onClick={startTrivia}>Start round</button>
            <button className="admin-button ghost" type="button" disabled={!canWrite || busy !== ""} onClick={stopTrivia}>Stop round</button>
            <button className="admin-button ghost" type="button" disabled={!canWrite || busy !== "" || (!draft.trivia.channelId && !draft.trivia.leaderboardChannelId)} onClick={testLeaderboard}>Post leaderboard</button>
          </div>
          <p className="admin-muted">Schedules use America/Los_Angeles: daily 8 PM, weekly Sunday 8 PM, monthly first day 8 PM.</p>
        </article>

        <article hidden={tab!=="Access"} className="admin-panel">
          <div className="admin-section-heading">
            <div>
              <div className="admin-kicker">Onboarding</div>
              <h2>Reader access and welcome</h2>
            </div>
          </div>
          <div className="admin-task-form">
            <label><span>Automatic Reader access</span><input disabled={!canWrite} type="checkbox" checked={draft.onboarding.autoReaderRoleEnabled} onChange={event => setOnboarding({autoReaderRoleEnabled: event.target.checked})} />New human members only; existing members are unchanged.</label>
            <label><span>Reader role id</span><input disabled={!canWrite} value={draft.onboarding.readerRoleId} onChange={event => setOnboarding({readerRoleId: event.target.value})} /></label>
            <p className="admin-muted">Activation: {draft.onboarding.readerRoleEnabledAt || "Set by the server when enabled"}. Screening must finish before access and welcome.</p>
            <label>
              <span>Channel id</span>
              <input disabled={!canWrite} value={draft.onboarding.channelId} onChange={(event) => setOnboarding({channelId: event.target.value})} />
            </label>
            <label>
              <span>Template</span>
              <textarea disabled={!canWrite} rows={5} value={draft.onboarding.template} onChange={(event) => setOnboarding({template: event.target.value})} />
            </label>
          </div>
          <div className="admin-action-row">
            <button className="admin-button ghost" type="button" disabled={!canWrite || busy !== "" || !draft.onboarding.channelId} onClick={testOnboarding}>Send onboarding test</button>
          </div>
          <p className="admin-muted">Supported placeholders: {"{siteName}"}, {"{username}"}, {"{user_mention}"}, {"{guild_name}"}, {"{guild_id}"}, {"{moon_url}"}.</p>
        </article>
      </section>

      <section hidden={tab!=="Commands"} className="admin-panel">
        <div className="admin-section-heading">
          <div>
            <div className="admin-kicker">Commands</div>
            <h2>{commandRows.length} command{commandRows.length === 1 ? "" : "s"}</h2>
            <p className="admin-muted">Enable commands and assign required Discord role ids where the command supports role gates.</p>
          </div>
        </div>
        <AdminDenseTable
          rows={commandRows}
          getKey={(row) => row.id}
          columns={[
            {key: "enabled", label: "Enabled", render: (row) => (
              <input
                aria-label={`${row.label} enabled`}
                checked={draft.appa.enabled && row.owner === "both"
                  ? row.enabled && draft.appa.commands[row.id]?.enabled !== false
                  : draft.appa.enabled && row.owner === "appa"
                    ? draft.appa.commands[row.id]?.enabled !== false
                  : row.enabled}
                disabled={!canWrite}
                type="checkbox"
                onChange={(event) => {
                  if (draft.appa.enabled && row.owner === "both") {
                    setCommand(row.id, {enabled: event.target.checked});
                    setAppaCommand(row.id, {enabled: event.target.checked});
                  } else if (draft.appa.enabled && row.owner === "appa") {
                    setAppaCommand(row.id, {enabled: event.target.checked});
                  } else {
                    setCommand(row.id, {enabled: event.target.checked});
                  }
                }}
              />
            )},
            {key: "command", label: "Command", render: (row) => (
              <span>
                <strong>{row.label}</strong>
                <br />
                <span className="admin-muted">{row.description}</span>
              </span>
            )},
            {key: "status", label: "Status", render: (row) => <AdminStatusBadge tone={row.registered ? "good" : "warning"}>{row.status}</AdminStatusBadge>},
            {key: "scope", label: "Scope", render: (row) => `${row.ownerOnly ? "owner DM" : row.scope}${row.owner ? ` / ${row.owner}` : ""}`},
            {key: "role", label: "Required role id", render: (row) => {
              const appaOwned = draft.appa.enabled && row.owner === "appa";
              const sharedOwned = draft.appa.enabled && row.owner === "both";
              const appaSetting = draft.appa.commands[row.id] || {enabled: true, roleId: ""};
              if (row.id === "chat") {
                return <span className="admin-muted">Managed in Users</span>;
              }
              if (sharedOwned && row.id !== "downloadall") {
                return (
                  <span className="admin-command-role-stack">
                    <input
                      aria-label={`${row.label} Noona role id`}
                      disabled={!canWrite || !row.enabled}
                      value={draft.commands[row.id]?.roleId || ""}
                      onChange={(event) => setCommand(row.id, {roleId: event.target.value})}
                      placeholder="Noona role id"
                    />
                    <input
                      aria-label={`${row.label} Appa role id`}
                      disabled={!canWrite || appaSetting.enabled === false}
                      value={appaSetting.roleId || ""}
                      onChange={(event) => setAppaCommand(row.id, {roleId: event.target.value})}
                      placeholder="Appa role id"
                    />
                  </span>
                );
              }
              if (appaOwned && row.id !== "downloadall") {
                return (
                  <input
                    aria-label={`${row.label} Appa role id`}
                    disabled={!canWrite || appaSetting.enabled === false}
                    value={appaSetting.roleId || ""}
                    onChange={(event) => setAppaCommand(row.id, {roleId: event.target.value})}
                    placeholder="Optional Appa role id"
                  />
                );
              }
              return row.roleManaged ? (
              <input
                aria-label={`${row.label} role id`}
                disabled={!canWrite || !row.enabled}
                value={draft.commands[row.id]?.roleId || ""}
                onChange={(event) => setCommand(row.id, {roleId: event.target.value})}
                placeholder="Optional role id"
              />
            ) : "owner only";
            }}
          ]}
        />
      </section>
    </>
  );
};

export default DiscordPage;

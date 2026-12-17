"use client";
import MemberSecurity from "./MemberSecurity.jsx";

/**
 * @file Purpose-built Users access-control page for Moon admin.
 */

import {useEffect, useMemo, useState} from "react";
import {hasAdminGrant} from "../lib/access.js";
import {requestJson, useAdminEventStaleness, useAdminJson} from "../lib/api.js";
import {
  buildGroupDraft,
  buildUserMetrics,
  filterUsers,
  grantLevels,
  hasNoonaChatAccess,
  patchGroupCapability,
  patchGroupGrant,
  resolveExistingUserSelection,
  serializeGroupDraft,
  userRowKey
} from "../lib/adminUsers.js";
import {formatDate, formatDisplayValue, normalizeString} from "../lib/format.js";
import {AdminActionBanner, AdminDenseTable, AdminDrawer, AdminFilterBar, AdminStatusBadge} from "./AdminUi.jsx";
import {useAdminToast} from "./AdminToasts.jsx";

const normalizeArray = (value) => Array.isArray(value) ? value : [];

const emptyPayload = Object.freeze({
  users: [],
  groups: [],
  domains: [],
  defaultGroupId: "",
  events: []
});

const groupNames = (user) => normalizeArray(user.groups).map((group) => normalizeString(group.name, group.id)).join(", ") || "No groups";

const noonaChatBadge = (user) => (
  <AdminStatusBadge tone={hasNoonaChatAccess(user) ? "good" : "queued"}>
    {hasNoonaChatAccess(user) ? "Noona Chat" : "No AI"}
  </AdminStatusBadge>
);

const accessTone = (user) => {
  if (user.isOwner || user.role === "owner") {
    return "good";
  }
  return normalizeArray(user.accessSummary?.adminDomains).length ? "warning" : "";
};

/**
 * Render the group grant matrix.
 *
 * @param {{domains: string[], draft: any, disabled: boolean, onChange: (draft: any) => void}} props
 * @returns {import("react").ReactNode}
 */
const GrantMatrix = ({domains, draft, disabled, onChange}) => (
  <div className="admin-grant-matrix">
    {normalizeArray(domains).map((domain) => (
      <label key={domain}>
        <span>{domain}</span>
        <select
          disabled={disabled}
          value={draft.adminGrants?.[domain] || ""}
          onChange={(event) => onChange(patchGroupGrant(draft, domain, event.target.value))}
        >
          {grantLevels.map((level) => (
            <option key={level || "none"} value={level}>{level || "none"}</option>
          ))}
        </select>
      </label>
    ))}
  </div>
);

/**
 * Render the Moon admin users access-control console.
 *
 * @param {{user: any}} props
 * @returns {import("react").ReactNode}
 */
export const UsersPage = ({user}) => {
  const canRoot = hasAdminGrant(user, "users", "root");
  const [tab,openTab]=useState("Members");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [selectedUserId, setSelectedUserId] = useState("");
  const [selectedGroupIds, setSelectedGroupIds] = useState([]);
  const [groupDrawer, setGroupDrawer] = useState(null);
  const [flash, setFlash] = useState("");
  const [flashTone, setFlashTone] = useState("");
  const [busy, setBusy] = useState("");
  const {notify} = useAdminToast();
  const {loading, refreshing, error, data, refresh} = useAdminJson("/api/moon/v3/admin/users", {
    fallback: emptyPayload
  });
  useAdminEventStaleness({
    domains: ["auth", "users", "access"],
    enabled: true,
    locked: Boolean(busy || groupDrawer),
    onStale: () => {},
    onRefresh: refresh
  });

  const payload = data || emptyPayload;
  const users = normalizeArray(payload.users);
  const groups = normalizeArray(payload.groups);
  const domains = normalizeArray(payload.domains);
  const metrics = useMemo(() => buildUserMetrics(users, groups), [users, groups]);
  const visibleUsers = useMemo(() => filterUsers(users, {query, filter}), [users, query, filter]);
  const selectedUser = users.find((entry) => userRowKey(entry) === selectedUserId) || null;

  useEffect(() => {
    setSelectedUserId((current) => resolveExistingUserSelection(users, current));
  }, [users]);

  useEffect(() => {
    setSelectedGroupIds(normalizeArray(selectedUser?.groups).map((group) => normalizeString(group.id)).filter(Boolean));
  }, [selectedUserId, selectedUser]);

  const setResult = (ok, message) => {
    setFlash(message);
    setFlashTone(ok ? "good" : "bad");
    notify({message, tone: ok ? "good" : "bad", category: "action"});
  };

  const toggleSelectedGroup = (groupId) => setSelectedGroupIds((current) => {
    const next = new Set(current);
    if (next.has(groupId)) {
      next.delete(groupId);
    } else {
      next.add(groupId);
    }
    return Array.from(next).sort();
  });

  const saveUserGroups = async () => {
    if (!selectedUser) {
      return;
    }
    setBusy("user-groups");
    if(!window.confirm("Change "+selectedUser.username+" from "+selectedUser.groups.map(g=>g.name).join(", ")+" to "+groups.filter(g=>selectedGroupIds.includes(g.id)).map(g=>g.name).join(", ")+"?")){setBusy("");return}
    const result = await requestJson(`/api/moon/v3/admin/users/${encodeURIComponent(userRowKey(selectedUser))}/groups`, {
      method: "PUT",
      json: {groupIds: selectedGroupIds}
    });
    setBusy("");
    setResult(result.ok, result.ok ? "User access groups saved." : result.payload?.error || "Moon could not save user groups.");
    if (result.ok) {
      await refresh();
    }
  };

  const deleteSelectedUser = async () => {
    if (!selectedUser || !window.confirm(`Remove local access for ${selectedUser.username}?`)) {
      return;
    }
    setBusy("delete-user");
    const result = await requestJson(`/api/moon/v3/admin/users/${encodeURIComponent(userRowKey(selectedUser))}`, {
      method: "DELETE"
    });
    setBusy("");
    setResult(result.ok, result.ok ? "User access removed." : result.payload?.error || "Moon could not remove that user.");
    if (result.ok) {
      setSelectedUserId("");
      await refresh();
    }
  };

  const openGroupDrawer = (group = null) => setGroupDrawer({
    mode: group ? "edit" : "create",
    draft: buildGroupDraft(group || {name: "", description: "", permissions: [], adminGrants: {}})
  });

  const saveGroup = async () => {
    const draft = groupDrawer?.draft;
    if (!draft) {
      return;
    }
    const payloadBody = serializeGroupDraft(draft);
    setBusy("group");
    const result = await requestJson(groupDrawer.mode === "edit"
      ? `/api/moon/v3/admin/users/groups/${encodeURIComponent(draft.id)}`
      : "/api/moon/v3/admin/users/groups", {
      method: groupDrawer.mode === "edit" ? "PATCH" : "POST",
      json: payloadBody
    });
    setBusy("");
    setResult(result.ok, result.ok ? "Permission group saved." : result.payload?.error || "Moon could not save that permission group.");
    if (result.ok) {
      setGroupDrawer(null);
      await refresh();
    }
  };

  const deleteGroup = async (group) => {
    if (!group || !window.confirm(`Delete the ${group.name} permission group?`)) {
      return;
    }
    setBusy(`group-${group.id}`);
    const result = await requestJson(`/api/moon/v3/admin/users/groups/${encodeURIComponent(group.id)}`, {
      method: "DELETE"
    });
    setBusy("");
    setResult(result.ok, result.ok ? "Permission group deleted." : result.payload?.error || "Moon could not delete that group.");
    if (result.ok) {
      await refresh();
    }
  };

  if (loading) {
    return (
      <section className="admin-panel admin-state-panel">
        <div className="admin-kicker">Community</div>
        <h2>Loading Users</h2>
        <p>Moon is loading Discord-linked users, permission groups, and access events.</p>
      </section>
    );
  }

  return (
    <>
      {error ? <AdminActionBanner tone="bad">{error}</AdminActionBanner> : null}
      {flash ? <AdminActionBanner tone={flashTone}>{flash}</AdminActionBanner> : null}
      <section className="admin-panel">
        <div className="admin-section-heading">
          <div>
            <div className="admin-kicker">Community</div>
            <h2>Users</h2>
            <p className="admin-muted">Discord-linked members, reusable permission groups, assignments, and access events.</p>
          </div>
          <AdminStatusBadge tone={refreshing ? "warning" : "good"}>{refreshing ? "Refreshing" : "Live"}</AdminStatusBadge>
        </div>
        <div className="admin-metric-grid">
          <article className="admin-metric-card"><span>Total users</span><strong>{metrics.total}</strong></article>
          <article className="admin-metric-card"><span>Admins</span><strong>{metrics.admins}</strong></article>
          <article className="admin-metric-card"><span>Readers</span><strong>{metrics.readers}</strong></article>
          <article className="admin-metric-card"><span>Noona chat</span><strong>{metrics.noonaChat}</strong></article>
          <article className="admin-metric-card"><span>Groups</span><strong>{metrics.groups}</strong></article>
        </div>
        <AdminFilterBar>
          <label className="admin-filter-grow">
            <span>Search</span>
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="User, Discord id, group..." />
          </label>
          <label>
            <span>Filter</span>
            <select value={filter} onChange={(event) => setFilter(event.target.value)}>
              <option value="all">All</option>
              {["Linked","Website only","Discord only","Departed","Sync stale"].map(label=><option key={label} value={"sync:"+label}>{label}</option>)}<option value="owners">Owners</option>
              <option value="admins">Admins</option>
              <option value="readers">Readers</option>
              <option value="noona-chat">Noona Chat</option>
              <option value="noona-muted">No AI</option>
            </select>
          </label>
        </AdminFilterBar>
      </section>

      <nav className="ops-tabs">{["Members","Groups","Permissions","Audit log"].map(label=><button key={label} aria-current={tab===label?"page":undefined} onClick={()=>{openTab(label);setSelectedUserId("")}}>{label}</button>)}</nav>
      {tab==="Permissions"&&<section className="ops-panel ops-scroll"><table className="ops-table"><thead><tr><th>Group</th><th>Capabilities</th><th>Admin grants</th></tr></thead><tbody>{groups.map(g=><tr key={g.id}><td>{g.name}</td><td>{g.permissions?.join(", ")}</td><td>{Object.entries(g.adminGrants||{}).map(([k,v])=>k+" ("+v+")").join(", ")}</td></tr>)}</tbody></table></section>}
      <section className="ops-stack">
        <article hidden={tab!=="Members"} className="admin-panel">
          <div className="admin-section-heading">
            <div>
              <div className="admin-kicker">Directory</div>
              <h2>{visibleUsers.length} visible</h2>
            </div>
          </div>
          <AdminDenseTable
            rows={visibleUsers}
            getKey={(row) => userRowKey(row)}
            selectedKey={selectedUserId}
            onRowClick={(row) => setSelectedUserId(userRowKey(row))}
            columns={[
              {key:"sync",label:"Discord",render:row=>row.membership?.status||"Unknown"},{key:"site",label:"Website",render:row=>row.membership?.access||"Unknown"},{key: "username", label: "User", render: (row) => <strong>{formatDisplayValue(row.username, "Unknown")}</strong>},
              {key: "role", label: "Access", render: (row) => <AdminStatusBadge tone={accessTone(row)}>{formatDisplayValue(row.accessSummary?.label, row.role)}</AdminStatusBadge>},
              {key: "noona", label: "Noona", render: noonaChatBadge},
              {key: "groups", label: "Groups", render: groupNames},
              {key: "updatedAt", label: "Updated", render: (row) => formatDate(row.updatedAt)}
            ]}
            empty="No users match this filter."
          />
        </article>

        <article hidden={tab!=="Groups"} className="admin-panel">
          <div className="admin-section-heading">
            <div>
              <div className="admin-kicker">Groups</div>
              <h2>Permission groups</h2>
            </div>
            <button className="admin-button solid" type="button" disabled={!canRoot} onClick={() => openGroupDrawer()}>Create group</button>
          </div>
          <AdminDenseTable
            rows={groups}
            getKey={(row) => row.id}
            columns={[
              {key: "name", label: "Name", render: (row) => <strong>{row.name}</strong>},
              {key: "default", label: "Default", render: (row) => row.isDefault ? <AdminStatusBadge tone="good">default</AdminStatusBadge> : ""},
              {key: "grants", label: "Admin grants", render: (row) => Object.entries(row.adminGrants || {}).map(([domain, level]) => `${domain}:${level}`).join(", ") || "Reader only"},
              {key: "actions", label: "", render: (row) => (
                <div className="admin-table-actions">
                  <button className="admin-button ghost small" type="button" disabled={!canRoot} onClick={() => openGroupDrawer(row)}>Edit</button>
                  <button className="admin-button ghost danger small" type="button" disabled={!canRoot || row.isDefault || busy === `group-${row.id}`} onClick={() => void deleteGroup(row)}>Delete</button>
                </div>
              )}
            ]}
            empty="No permission groups exist yet."
          />
        </article>
      </section>

      <section hidden={tab!=="Audit log"} className="admin-panel">
        <div className="admin-section-heading">
          <div>
            <div className="admin-kicker">Audit</div>
            <h2>Recent access events</h2>
          </div>
        </div>
        <AdminDenseTable
          rows={normalizeArray(payload.events).slice(0, 20)}
          getKey={(row, index) => normalizeString(row.eventId, `event-${index}`)}
          columns={[
            {key: "createdAt", label: "Time", render: (row) => formatDate(row.createdAt)},
            {key: "eventType", label: "Event", render: (row) => <strong>{row.eventType}</strong>},
            {key: "actor", label: "Actor", render: (row) => formatDisplayValue(row.actorLabel, row.actorId || row.actorType)},
            {key: "message", label: "Message", render: (row) => <span className="admin-table-message">{row.message}</span>}
          ]}
          empty="No recent access events."
        />
      </section>

      <AdminDrawer
        open={Boolean(selectedUser)}
        title={normalizeString(selectedUser?.username, "User detail")}
        kicker="User"
        onClose={() => setSelectedUserId("")}
      >
        {selectedUser ? (
          <div className="admin-drawer-stack">
            <div className="admin-detail-grid">
              <span><strong>Discord id</strong>{selectedUser.discordUserId}</span>
              <span><strong>Role</strong>{selectedUser.role}</span>
              <span><strong>Access</strong>{formatDisplayValue(selectedUser.accessSummary?.label, "Reader access")}</span>
              <span><strong>Noona Chat</strong>{hasNoonaChatAccess(selectedUser) ? "Allowed" : "Not allowed"}</span>
              <span><strong>Updated</strong>{formatDate(selectedUser.updatedAt)}</span>
            </div>
            <MemberSecurity key={selectedUserId} account={selectedUser} user={user} groups={groups} selection={selectedGroupIds}/>
            {selectedUser.membership?.hasAccount!==false&&<>
            <div className="admin-checkbox-grid">
              {groups.map((group) => (
                <label key={group.id}>
                  <input
                    type="checkbox"
                    checked={selectedGroupIds.includes(group.id)}
                    disabled={!canRoot || selectedUser.isOwner || selectedUser.role === "owner"}
                    onChange={() => toggleSelectedGroup(group.id)}
                  />
                  <span>{group.name}</span>
                </label>
              ))}
            </div>
            <div className="admin-action-row">
              <button className="admin-button solid" type="button" disabled={!canRoot || selectedUser.isOwner || selectedUser.role === "owner" || busy === "user-groups"} onClick={() => void saveUserGroups()}>Save groups</button>
              <button className="admin-button ghost danger" type="button" disabled={!canRoot || selectedUser.isOwner || selectedUser.role === "owner" || busy === "delete-user"} onClick={() => void deleteSelectedUser()}>Remove local access</button>
            </div>
            </>}
            {(selectedUser.isOwner || selectedUser.role === "owner") ? <AdminActionBanner tone="warning">The bootstrap owner is protected from reassignment and removal.</AdminActionBanner> : null}
          </div>
        ) : null}
      </AdminDrawer>

      <AdminDrawer
        open={Boolean(groupDrawer)}
        title={groupDrawer?.mode === "edit" ? "Edit permission group" : "Create permission group"}
        kicker="Access"
        onClose={() => setGroupDrawer(null)}
      >
        {groupDrawer ? (
          <div className="admin-drawer-stack">
            <div className="admin-task-form">
              <label>
                <span>Name</span>
                <input value={groupDrawer.draft.name} onChange={(event) => setGroupDrawer((current) => ({...current, draft: {...current.draft, name: event.target.value}}))} />
              </label>
              <label>
                <span>Default group</span>
                <select value={groupDrawer.draft.isDefault ? "true" : "false"} onChange={(event) => setGroupDrawer((current) => ({...current, draft: {...current.draft, isDefault: event.target.value === "true"}}))}>
                  <option value="false">No</option>
                  <option value="true">Yes</option>
                </select>
              </label>
              <label>
                <span>Capabilities</span>
                <input value={groupDrawer.draft.permissionsText} onChange={(event) => setGroupDrawer((current) => ({...current, draft: {...current.draft, permissionsText: event.target.value}}))} placeholder="read_library, create_requests" />
              </label>
            </div>
            <div className="admin-checkbox-grid">
              <label>
                <input
                  disabled={!canRoot}
                  type="checkbox"
                  checked={groupDrawer.draft.noonaChatEnabled === true}
                  onChange={(event) => setGroupDrawer((current) => ({...current, draft: patchGroupCapability(current.draft, undefined, event.target.checked)}))}
                />
                <span>Noona Chat</span>
              </label>
            </div>
            <label className="admin-full-field">
              <span>Description</span>
              <textarea rows={3} value={groupDrawer.draft.description} onChange={(event) => setGroupDrawer((current) => ({...current, draft: {...current.draft, description: event.target.value}}))} />
            </label>
            <GrantMatrix
              domains={domains}
              draft={groupDrawer.draft}
              disabled={!canRoot}
              onChange={(draft) => setGroupDrawer((current) => ({...current, draft}))}
            />
            <button className="admin-button solid" type="button" disabled={!canRoot || busy === "group"} onClick={() => void saveGroup()}>Save group</button>
          </div>
        ) : null}
      </AdminDrawer>
    </>
  );
};

export default UsersPage;

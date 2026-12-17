"use client";
import {useState} from "react";
import {requestJson, useAdminJson} from "../lib/api.js";
import {hasAdminGrant} from "../lib/access.js";

export default function MemberSecurity({account, user, groups, selection}) {
  const m = account.membership || {},
    id = account.discordUserId;
  const endpoint = "/api/moon/v3/admin/users/" + encodeURIComponent(id) + "/security";
  const allowed =
    m.hasAccount &&
    hasAdminGrant(user, "users", "root") &&
    id !== user.discordUserId &&
    !account.isOwner &&
    account.role !== "owner" &&
    (user.isOwner || user.role === "owner" || !Object.keys(account.adminGrants || {}).length);
  const {data, refresh, error} = useAdminJson(endpoint, {enabled: !!allowed});
  const [notice, tell] = useState(""),
    [busy, set] = useState(false);
  const act = async (action, key) => {
    if (!window.confirm((key ? "Revoke " + key.name : "Sign out every session") + " for " + account.username + "?"))
      return;
    set(true);
    try {
      const r = await requestJson(endpoint, {method: "POST", json: {action, keyId: key?.id}});
      tell(r.ok ? "Updated." : r.payload?.error || "Action not confirmed.");
      await refresh();
    } finally {
      set(false);
    }
  };
  const selected = groups.filter((g) => selection.includes(g.id));
  return (
    <div className="ops-stack">
      <section className="ops-panel">
        <h3>Website access · {m.access}</h3>
        <p>{m.explanation}</p>
        <p>
          {m.status} · {m.role}
        </p>
        <p>
          Reader role {m.reader ? "present" : "absent"} · Rules {m.rules ? "accepted" : "unconfirmed"}
        </p>
        <small>
          {m.syncedAt ? "Last sync " + new Date(m.syncedAt).toLocaleString() : "No verified membership snapshot"}
        </small>
        <p>Current permissions · {(account.permissions || []).join(", ") || "None"}</p>
        <p>
          Current admin grants ·{" "}
          {Object.entries(account.adminGrants || {})
            .map(([k, v]) => k + " (" + v + ")")
            .join(", ") || "None"}
        </p>
        {hasAdminGrant(user, "discord") && (
          <a href={"/admin/discord?tab=Moderation&member=" + encodeURIComponent(id)}>Review moderation →</a>
        )}
      </section>
      {m.hasAccount && (
        <details>
          <summary>Preview selected groups</summary>
          {selected.map((g) => (
            <p key={g.id}>
              {g.name} · {g.permissions?.join(", ")}{" "}
              {Object.entries(g.adminGrants || {})
                .map(([k, v]) => k + " (" + v + ")")
                .join(", ")}
            </p>
          ))}
        </details>
      )}
      {allowed && (
        <section className="ops-panel">
          <h3>Sessions and personal keys</h3>
          <p role="status">{notice || error}</p>
          {data && (
            <button className="admin-button" disabled={busy} onClick={() => act("sign-out")}>
              Sign out all sessions
            </button>
          )}
          {data?.keys?.map((k) => (
            <p className="ops-row" key={k.id}>
              {k.name}
              <button disabled={busy} className="admin-button" onClick={() => act("revoke", k)}>
                Revoke
              </button>
            </p>
          ))}
        </section>
      )}
    </div>
  );
}

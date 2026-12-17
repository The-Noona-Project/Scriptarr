"use client";
import {useEffect, useState} from "react";
import {requestJson} from "../lib/api.js";

const actions = {
  rename: "Rename channel or category",
  move: "Move channel",
  access: "Channel permissions",
  category: "Create category",
  text: "Create text channel",
  voice: "Create voice channel",
  role: "Create role",
  renameRole: "Rename role",
  moveRole: "Change role order",
  rolePermission: "Role permissions",
};
export default function ServerEditor({owner}) {
  const [server, setServer] = useState(null),
    [draft, set] = useState({op: "rename", field: "ViewChannel", value: false}),
    [preview, show] = useState(null);
  const [busy, lock] = useState(false),
    [message, tell] = useState("");
  const update = (patch) => {
    set({...draft, ...patch});
    show(null);
    tell("");
  };
  async function call(phase) {
    lock(true);
    tell("");
    try {
      const json =
        phase === "apply"
          ? {...preview.body, phase, token: preview.token}
          : {...draft, phase, revision: server?.revision, requestId: crypto.randomUUID()};
      const r = await requestJson("/api/moon/v3/admin/discord/editor", {method: "POST", json});
      show(null);
      if (!r.ok) {
        if (phase !== "preview") setServer(null);
        tell(r.payload?.error || "Could not confirm. Reload the server before retrying.");
        return false;
      }
      if (phase === "read") {
        setServer(r.payload);
        set({
          ...draft,
          id: r.payload.channels[0]?.id,
          roleId: r.payload.roles[0]?.id,
          parent: r.payload.channels.find((x) => x.type === 4)?.id,
        });
      } else if (phase === "preview") show({...r.payload, body: json});
      else {
        const ok = await call("read");
        tell(
          ok
            ? "Change accepted. Verify the refreshed server state."
            : "Accepted, but refresh failed. Reload before further changes.",
        );
      }
      return true;
    } finally {
      lock(false);
    }
  }
  useEffect(() => {
    void call("read");
  }, []);
  const {op, roleId, id, field} = draft;
  const options = (items) =>
    items.map((x) => (
      <option key={x.id} value={x.id}>
        {x.name}
      </option>
    ));
  const channel = server?.channels.find((x) => x.id === id);
  const access = op === "access" || op === "rolePermission";
  return (
    <section className="ops-panel ops-stack">
      <div className="ops-row">
        <h2>Server editor</h2>
        <button disabled={busy} className="admin-button" onClick={() => call("read")}>
          Reload server
        </button>
      </div>
      {message && <p role="status">{message}</p>}
      {server && (
        <div className="ops-grid">
          <div>
            <h3>Channels</h3>
            {[
              ...server.channels.filter((x) => x.type === 4).sort((a, b) => a.position - b.position),
              {id: null, name: "Uncategorized"},
            ].map((group) => (
              <div key={group.id || "other"}>
                <button
                  className="admin-button ghost"
                  disabled={!group.id || busy}
                  onClick={() => update({id: group.id})}
                >
                  {group.name}
                </button>
                {server.channels
                  .filter((x) => x.type !== 4 && x.parent === group.id)
                  .sort((a, b) => a.position - b.position)
                  .map((x) => (
                    <div key={x.id}>
                      <button
                        disabled={busy}
                        className={"admin-button " + (id === x.id ? "solid" : "ghost")}
                        onClick={() => update({id: x.id})}
                      >
                        # {x.name}
                      </button>
                    </div>
                  ))}
              </div>
            ))}
          </div>
          <fieldset className="ops-stack" disabled={busy} style={{alignContent: "start", border: 0}}>
            <legend>{channel?.name}</legend>
            <label>
              Action{" "}
              <select value={op} onChange={(e) => update({op: e.target.value, value: false})}>
                {Object.entries(actions).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            {["rename", "role", "text", "category", "voice", "renameRole"].includes(op) && (
              <input
                aria-label="New name"
                placeholder="New name"
                value={draft.name || ""}
                onChange={(e) => update({name: e.target.value})}
              />
            )}
            {["text", "voice", "move"].includes(op) && (
              <label>
                Category{" "}
                <select value={draft.parent} onChange={(e) => update({parent: e.target.value})}>
                  {options(server.channels.filter((x) => x.type === 4))}
                </select>
              </label>
            )}
            {(access || op === "renameRole" || op === "moveRole") && (
              <label>
                Role{" "}
                <select value={roleId} onChange={(e) => update({roleId: e.target.value})}>
                  {options(server.roles)}
                </select>
              </label>
            )}
            {op === "moveRole" && (
              <input
                type="number"
                aria-label="New role position"
                min={1}
                value={draft.position || ""}
                onChange={(e) => update({position: e.target.value})}
              />
            )}
            {access && (
              <>
                <select aria-label="Permission" value={field} onChange={(e) => update({field: e.target.value})}>
                  {["ViewChannel", "SendMessages", "ReadMessageHistory", "Connect", "Speak"].map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
                <select
                  aria-label="Decision"
                  value={JSON.stringify(draft.value)}
                  onChange={(e) => update({value: JSON.parse(e.target.value)})}
                >
                  <option value="false">Deny</option>
                  <option value="true">Allow</option>
                  {op === "access" && <option value="null">Inherit</option>}
                </select>
              </>
            )}
            <button className="admin-button" onClick={() => call("preview")}>
              Preview changes
            </button>
            {preview && (
              <div>
                <p>{preview.summary}</p>
                {owner ? (
                  <button className="admin-button solid" onClick={() => call("apply")}>
                    Apply changes
                  </button>
                ) : (
                  <p>Only the owner can apply changes.</p>
                )}
              </div>
            )}
          </fieldset>
          <div className="ops-scroll">
            <h3>Current channel access</h3>
            <table className="ops-table">
              <thead>
                <tr>
                  <th>Role</th>
                  <th>View</th>
                  <th>Post</th>
                </tr>
              </thead>
              <tbody>
                {server.roles.map((role) => (
                  <tr key={role.id}>
                    <td>{role.name}</td>
                    <td>{channel?.access[role.id]?.ViewChannel ? "Yes" : "No"}</td>
                    <td>{channel?.access[role.id]?.SendMessages ? "Yes" : "No"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}

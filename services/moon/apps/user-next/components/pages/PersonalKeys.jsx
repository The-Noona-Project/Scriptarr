"use client";
import {useState, useEffect, useRef} from "react";
import {requestJson, useMoonJson} from "../../lib/api.js";

const endpoint = "/api/moon-v3/user/api-keys";
const capabilities = {
  read_library: "Read library",
  create_requests: "Submit requests",
  read_requests: "Read requests",
  read_ai_status: "Read assistant status",
};
const date = (t) => (t ? new Date(t).toLocaleString() : "Never");

export default function PersonalKeys() {
  const {data, loading, error, refresh} = useMoonJson(endpoint, {liveMode: "manual"});
  const [busy, setBusy] = useState(false),
    [notice, tell] = useState(""),
    [secret, reveal] = useState(""),
    [old, replace] = useState(null),
    [step, next] = useState(1);
  const epoch = useRef(0);
  useEffect(() => {
    const discard = () => {
      epoch.current++;
      reveal("");
    };
    window.addEventListener("pagehide", discard);
    return () => {
      epoch.current++;
      window.removeEventListener("pagehide", discard);
    };
  }, []);
  const mutate = async (method, key, json) => {
    if (busy) return;
    if (
      method === "DELETE" &&
      !window.confirm("Revoke " + key.name + "? Apps using it will lose access immediately.")
    )
      return;
    setBusy(true);
    tell("");
    const version = epoch.current;
    try {
      const r = await requestJson(endpoint + (key ? "/" + encodeURIComponent(key.id) : ""), {method, json});
      if (!r.ok) {
        tell(r.payload?.error || "Could not confirm the change. Check the refreshed list before retrying.");
        return;
      }
      if (method === "POST" && epoch.current === version) {
        reveal(r.payload.secret);
        if (old) next(2);
      }
      if (method === "DELETE" && old?.id === key.id) {
        replace(null);
        next(1);
      }
      tell(method === "POST" ? "Save your new key now. You cannot reveal it again." : "Key updated.");
    } finally {
      await refresh();
      setBusy(false);
    }
  };
  const create = (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    mutate("POST", null, {name: form.elements.keyName.value.trim()});
    form.reset();
  };
  if (loading && !data) return <p>Loading keys…</p>;
  if (error || !data)
    return (
      <p role="alert">
        {error || "Keys unavailable."} <button onClick={refresh}>Retry</button>
      </p>
    );
  const manage = data.canManageApiKeys;
  return (
    <div className="pk-split">
      <section className="pk-section">
        <h2>Personal API keys</h2>
        {manage && !old && !secret && (
          <form className="pk-line" onSubmit={create}>
            <input
              aria-label="Key name"
              name="keyName"
              required
              maxLength={80}
              pattern=".*\S.*"
              placeholder="Name this key"
            />
            <button className="accent" disabled={busy}>
              ＋ Create key
            </button>
          </form>
        )}
        <p role="status">{notice}</p>
        {secret && (
          <div className="pk-section">
            <input
              aria-label="New API key"
              className="pk-secret"
              readOnly
              value={secret}
              onFocus={(e) => e.target.select()}
            />
            <div className="pk-line">
              <button
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(secret);
                    tell("Copied. Store the key securely.");
                  } catch {
                    tell("Select the key and copy it manually.");
                  }
                }}
              >
                Copy key
              </button>
              <button
                onClick={() => {
                  reveal("");
                  tell("");
                }}
              >
                I saved it
              </button>
            </div>
          </div>
        )}
        {data.apiKeys
          .filter((k) => !k.revokedAt)
          .map((k) => (
            <div key={k.id} className="pk-line pk-key">
              <svg
                width="28"
                height="28"
                aria-hidden="true"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
              >
                <path d="M14 13a5 5 0 1 0-3-3L3 18v4h4v-3h3v-3z" />
                <circle cx="16.5" cy="7.5" r="1" />
              </svg>
              <div style={{flex: 1, minWidth: 100}}>
                <strong>{k.name}</strong>
                <small title={"Created " + date(k.createdAt)}>{k.keyPrefix}••••••••••••</small>
              </div>
              <span className={k.enabled ? "pk-on" : "pk-off"}>{k.enabled ? "Enabled" : "Disabled"}</span>
              <small>Last used {date(k.lastUsedAt)}</small>
              <details>
                <summary>Manage</summary>
                <div className="pk-line">
                  {manage && (
                    <button
                      disabled={busy || !!secret || !!old}
                      onClick={() => {
                        replace(k);
                        next(1);
                      }}
                    >
                      Replace
                    </button>
                  )}
                  {manage && (
                    <button
                      disabled={busy}
                      onClick={() => {
                        const name = window.prompt("Key name", k.name)?.trim();
                        if (name) mutate("PATCH", k, {name});
                      }}
                    >
                      Rename
                    </button>
                  )}
                  {(manage || k.enabled) && (
                    <button disabled={busy} onClick={() => mutate("PATCH", k, {enabled: !k.enabled})}>
                      {k.enabled ? "Disable" : "Enable"}
                    </button>
                  )}
                  <button disabled={busy || old?.id === k.id} onClick={() => mutate("DELETE", k)}>
                    Revoke
                  </button>
                </div>
              </details>
            </div>
          ))}
        {!data.apiKeys.some((k) => !k.revokedAt) && <p>No personal keys.</p>}
        <h3>Current permissions</h3>
        <p>Keys inherit these permissions from your account.</p>
        {(data.capabilities || []).map((k) => (
          <p key={k}>✓ {capabilities[k] || k}</p>
        ))}
        {!manage && <p>Creating or enabling keys requires permission from an administrator.</p>}
      </section>
      <aside className="pk-section">
        <h2>{old ? "Replace " + old.name : "Replacing a key"}</h2>
        <ol className="pk-steps">
          {[
            ["Create replacement", "Uses your current account permissions."],
            ["Update your app", "Save the new key in your app and test it."],
            ["Revoke old key", "Only revoke it once the replacement works."],
          ].map(([label, hint], i) => (
            <li key={label} aria-current={step === i + 1 ? "step" : undefined}>
              <strong>{label}</strong>
              <small>{hint}</small>
            </li>
          ))}
        </ol>
        <p>Replacement leaves the old key unchanged until you revoke it.</p>
        {old && (
          <div className="pk-line">
            <button
              className="accent"
              style={{flex: 1}}
              disabled={busy || !!secret}
              onClick={() =>
                step === 1
                  ? mutate("POST", null, {name: old.name + " (replacement)"})
                  : step === 2
                    ? next(3)
                    : mutate("DELETE", old)
              }
            >
              {["", "Create replacement", "My app works", "Revoke old key"][step]}
            </button>
            <button disabled={busy || !!secret} onClick={() => replace(null)}>
              Close
            </button>
          </div>
        )}
      </aside>
    </div>
  );
}

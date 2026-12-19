"use client";
import {useEffect, useState} from "react";
import {requestJson} from "../lib/api.js";

const url = "/api/moon/v3/admin/system/ai/companion";
const labels = {
  agent: "LocalAGI conversations",
  reading: "Read library pages on PAXTOPIA",
  club: "Weekly book club with staff approval",
  monitor: "Private staff dashboard",
  presence: "Public Discord activity",
};
const tools = [
  "search",
  "help",
  "recommend",
  "compare",
  "follow",
  "save",
  "request",
  "journal",
  "read",
  "discuss",
  "recap",
];
const tabs = ["Overview", "Personality", "Tools", "Memory", "Reading", "Book club", "Discord", "Diagnostics"];
const rooms = {
  staffId: "Private pilot room",
  statusId: "Staff review and dashboard",
  chatId: "Reader chat",
  clubId: "Book club",
  clubRoleId: "Optional book club role",
};
const grid = {display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,240px),1fr))", gap: "1rem"};
const input = {
  width: "100%",
  padding: ".65rem",
  borderRadius: 8,
  color: "inherit",
  background: "#121922",
  border: "1px solid #545762",
};

/** Owner controls for the independent Noona pilot, kept inside the AI settings page. */
export function NoonaPanel() {
  const [data, setData] = useState(null),
    [form, setForm] = useState(null),
    [tab, setTab] = useState("Overview");
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState(""),
    [question, setQuestion] = useState("");
  const load = async (reset = false) => {
    const res = await requestJson(url);
    if (res.ok) {
      setData(res.payload);
      setForm((old) => (reset ? res.payload.settings : old || res.payload.settings));
    } else setData(null);
  };
  useEffect(() => {
    void load();
  }, []);
  if (!data || !form) return null;
  const change = (key, value) => setForm({...form, [key]: value});
  const run = async (action, extra = {}) => {
    setBusy(true);
    setMessage("");
    try {
      const res = await requestJson(url, {method: "POST", json: {action, ...extra}});
      setMessage(
        res.ok
          ? res.payload.reply || "Saved. Discord checks for changes every minute."
          : res.payload?.error || "Could not save.",
      );
      if (res.ok && action !== "preview") await load(action === "configure");
    } finally {
      setBusy(false);
    }
  };
  const check = (key, label, value, fn) => (
    <label key={key} style={{display: "flex", gap: 10, alignItems: "center", minHeight: 40}}>
      <input type="checkbox" checked={value} onChange={(e) => fn(e.target.checked)} />
      {label}
    </label>
  );
  return (
    <section className="admin-panel">
      <div className="admin-section-heading">
        <h2>
          Noona ·{" "}
          {data.settings.mode === "off" ? "Off" : data.settings.mode === "staff" ? "Staff pilot" : "Readers"}
        </h2>
        <button type="button" className="admin-button ghost" onClick={() => load()}>
          Refresh
        </button>
      </div>
      <div className="admin-action-row">
        {tabs.map((t) => (
          <button
            type="button"
            key={t}
            aria-pressed={tab === t}
            className={"admin-button " + (tab === t ? "solid" : "ghost")}
            onClick={() => {
              setTab(t);
              setMessage("");
            }}
          >
            {t}
          </button>
        ))}
      </div>
      {tab === "Overview" && (
        <>
          <div className="admin-metric-grid">
            {[
              ["Chapters in line", data.total],
              ["Needs review", data.held.length],
              ["Latest chapter", data.finished[0]?.title || "None yet"],
            ].map(([k, v]) => (
              <article key={k} className="admin-metric-card">
                <span>{k}</span>
                <strong>{v}</strong>
              </article>
            ))}
          </div>
          <label>
            Audience{" "}
            <select style={input} value={form.mode} onChange={(e) => change("mode", e.target.value)}>
              <option value="off">Off · keep existing chat</option>
              <option value="staff">Staff pilot</option>
              <option value="readers">Readers and staff</option>
            </select>
          </label>
          <div style={grid}>
            {Object.entries(labels).map(([k, v]) => check(k, v, form[k], (x) => change(k, x)))}
          </div>
        </>
      )}
      {tab === "Personality" && (
        <>
          <label>
            Voice and tone
            <textarea
              style={input}
              maxLength={150}
              value={form.style}
              onChange={(e) => change("style", e.target.value)}
            />
          </label>
          <label>
            Test a message privately
            <input style={input} value={question} maxLength={150} onChange={(e) => setQuestion(e.target.value)} />
          </label>
          <button
            type="button"
            className="admin-button ghost"
            disabled={busy || !question.trim()}
            onClick={() => run("preview", {message: question, style: form.style})}
          >
            Preview reply
          </button>
        </>
      )}
      {tab === "Tools" && (
        <>
          <p>Follow, save, request and reading actions need confirmation. Staff reports stay read-only.</p>
          <div style={grid}>
            {tools.map((t) =>
              check(t, t, form.tools.includes(t), (x) =>
                change("tools", x ? [...form.tools, t] : form.tools.filter((v) => v !== t)),
              ),
            )}
          </div>
        </>
      )}
      {tab === "Memory" && (
        <p>
          Conversation context expires after 30 minutes. Members can DM “what do you remember about me?”, “forget
          that” or “forget me”. Manage saved notes in Discord settings. Personal notes stay out of the shared
          index.
        </p>
      )}
      {tab === "Reading" && (
        <>
          {[
            ["In line", data.queue],
            ["Needs review", data.held],
            ["Recently finished", data.finished],
          ].map(([title, rows]) => (
            <div key={title}>
              <h3>{title}</h3>
              {!rows.length && <p className="admin-muted">No chapters here.</p>}
              {rows.map((r) => (
                <div key={r.key} className="admin-action-row">
                  <strong>{r.title}</strong>
                  <span>
                    Ch. {r.number} ·{" "}
                    {r.problem ||
                      (r.at ? r.pages + " pages" : (r.checked || 0) + " / " + (r.total || "—") + " segments")}
                  </span>
                  {r.problem && (
                    <button
                      type="button"
                      className="admin-button ghost"
                      disabled={busy}
                      onClick={() => run("retry", {key: r.key})}
                    >
                      Retry
                    </button>
                  )}
                </div>
              ))}
            </div>
          ))}
        </>
      )}
      {tab === "Book club" && (
        <>
          <p>{data.draft?.message || "No draft yet."}</p>
          <p>{data.draft?.sent ? "Published" : data.draft?.decision || "Review in the staff channel"}</p>
          {data.choices.map((t) => (
            <p key={t.id}>
              {t.title} · {t.votes} votes
            </p>
          ))}
        </>
      )}
      {tab === "Discord" && (
        <>
          <p>Use Discord IDs. Verify channel permissions and chat access in Discord settings first.</p>
          <div style={grid}>
            {Object.entries(rooms).map(([k, v]) => (
              <label key={k}>
                {v}
                <input
                  style={input}
                  inputMode="numeric"
                  value={form[k]}
                  onChange={(e) => change(k, e.target.value.trim())}
                />
              </label>
            ))}
          </div>
        </>
      )}
      {tab === "Diagnostics" && (
        <>
          <p>Recent agent calls since startup. Message text is excluded.</p>
          {data.events.map((e, i) => (
            <p key={i}>
              {new Date(e.at).toLocaleTimeString()} · {e.tool} · {e.elapsed} ms
            </p>
          ))}
        </>
      )}
      <p role="status">{message}</p>
      {JSON.stringify(form) !== JSON.stringify(data.settings) && (
        <div className="admin-action-row">
          <button
            type="button"
            className="admin-button solid"
            disabled={busy}
            onClick={() => run("configure", {settings: form})}
          >
            Save Noona settings
          </button>
          <button
            type="button"
            className="admin-button ghost"
            disabled={busy}
            onClick={() => setForm(data.settings)}
          >
            Discard changes
          </button>
        </div>
      )}
    </section>
  );
}

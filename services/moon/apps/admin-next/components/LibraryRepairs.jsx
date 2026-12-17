"use client";
import {useState} from "react";
import {requestJson} from "../lib/api.js";
import {hasAdminGrant} from "../lib/access.js";

const path = (id) => "/api/moon/v3/admin/wanted/metadata/" + encodeURIComponent(id);
const fingerprint = (t) => JSON.stringify([t.id, t.title, t.updatedAt, t.ingestStatus, t.chapterCount]);
const canRetry = (t) => ["failed", "missing", "pending"].includes(t.ingestStatus);
export default function LibraryRepairs({titles, user, clear, refresh}) {
  const [rows, setRows] = useState([]),
    [operation, setOperation] = useState(""),
    [busy, setBusy] = useState(false);
  const current = (row) => titles.some((t) => fingerprint(t) === fingerprint(row.title));
  const enabled = (row) =>
    current(row) && !row.status && (operation === "retry" ? canRetry(row.title) : Boolean(row.options[row.index]));
  async function preview(action) {
    setBusy(true);
    setOperation(action);
    const plan = [];
    try {
      for (const title of titles) {
        const item = {title, options: [], index: ""};
        if (action === "metadata") {
          const r = await requestJson(path(title.id) + "/search?query=" + encodeURIComponent(title.title));
          item.options = (r.payload?.results || []).filter((x) => x.provider && x.providerSeriesId);
          if (!r.ok || !item.options.length) item.status = r.ok ? "No matches" : "Search unavailable";
        } else if (!canRetry(title)) item.status = "Skipped · " + title.ingestStatus;
        plan.push(item);
      }
      setRows(plan);
    } finally {
      setBusy(false);
    }
  }
  const count = rows.filter(enabled).length;
  async function apply() {
    if (!count || !window.confirm("Apply the reviewed changes to " + count + " titles?")) return;
    setBusy(true);
    try {
      for (const row of rows.filter(enabled)) {
        const title = row.title;
        const r =
          operation === "retry"
            ? await requestJson("/api/moon/v3/admin/ingest/" + encodeURIComponent(title.id) + "/retry", {
                method: "POST",
              })
            : await requestJson(path(title.id) + "/identify", {
                method: "POST",
                json: {selectedMetadata: row.options[row.index], expectedUpdatedAt: title.updatedAt},
              });
        setRows((old) =>
          old.map((x) =>
            x === row ? {...x, status: r.ok ? "Accepted" : r.payload?.error || "Unconfirmed · refresh to verify"} : x,
          ),
        );
        if (!r.ok && (!r.status || r.status >= 500 || [401, 403, 429].includes(r.status))) break;
      }
      await refresh();
    } finally {
      setBusy(false);
    }
  }
  const writable = hasAdminGrant(user, "wanted", "write");
  return (
    <section className="ops-panel ops-stack">
      <div className="ops-row">
        <strong>{titles.length} selected · up to 10 per review</strong>
        {writable && (
          <button className="admin-button" disabled={busy} onClick={() => preview("metadata")}>
            Preview metadata &amp; covers
          </button>
        )}
        {hasAdminGrant(user, "import", "write") && (
          <button className="admin-button" disabled={busy} onClick={() => preview("retry")}>
            Preview WebP repairs
          </button>
        )}
        <button className="admin-button ghost" disabled={busy} onClick={clear}>
          Clear
        </button>
      </div>
      {busy && <span role="status">Processing one title at a time…</span>}
      {operation === "metadata" && (
        <p>
          Choose each edition individually. Matching updates the provider, description, tags and available artwork.
          Leave uncertain editions unselected.
        </p>
      )}
      {operation === "retry" && (
        <p>Retry incomplete WebP publication from existing archives. Ready and running titles are skipped.</p>
      )}
      {rows.map((row, i) => {
        const candidate = row.options[row.index];
        return (
          <div key={row.title.id} className="ops-row">
            <strong>{row.title.title}</strong>
            <span>
              {row.title.ingestedChapterCount} / {row.title.chapterCount} chapters ready
            </span>
            {row.status ||
              (!current(row) ? (
                "Changed · preview again"
              ) : operation === "retry" ? (
                "Retry"
              ) : (
                <>
                  {!!row.title.coverUrl && <img width={52} height={72} alt="Current" src={row.title.coverUrl} />}
                  <select
                    aria-label={"Match for " + row.title.title}
                    disabled={busy}
                    value={row.index}
                    onChange={(e) => setRows(rows.map((r, j) => (j === i ? {...r, index: e.target.value} : r)))}
                  >
                    <option value="">Skip this title</option>
                    {row.options.map((opt, j) => (
                      <option key={j} value={j}>
                        {opt.title || opt.name} · {opt.releaseLabel || opt.year} · {opt.provider} ·{" "}
                        {opt.providerSeriesId}
                      </option>
                    ))}
                  </select>
                  {candidate?.coverUrl && (
                    <img
                      width={52}
                      height={72}
                      referrerPolicy="no-referrer"
                      alt="Proposed"
                      src={candidate.coverUrl}
                    />
                  )}
                </>
              ))}
          </div>
        );
      })}
      {count > 0 && (
        <button className="admin-button solid" disabled={busy} onClick={apply}>
          Apply to {count} selected
        </button>
      )}
    </section>
  );
}

"use client";
import {useState, useEffect, useRef} from "react";
import {requestJson, useAdminJson} from "../lib/api.js";
import {hasAdminGrant} from "../lib/access.js";
import {machine} from "./CapacityEditor.jsx";

const base = "/api/moon/v3/admin/downloads/bulk-runs";
const ratio = (v) => (v?.total > 0 && v.done != null ? v.done + " / " + v.total : "—");
function RunControls({run, refresh, canPause}) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    pending = useRef(null);
  const submit = async (action, form) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const path = run ? base + "/" + encodeURIComponent(run.runId) : base;
      let json = form;
      if (run) {
        const current = await requestJson(path);
        if (!current.ok || current.payload.status !== run.status || !current.payload.approvalId)
          throw Error("The run changed. Refresh before deciding.");
        json = {approvalId: current.payload.approvalId};
      }
      const identity = JSON.stringify([path, action, json]);
      if (pending.current && pending.current.identity !== identity)
        throw Error("Refresh to reconcile the previous decision first.");
      if (
        !window.confirm(
          run
            ? action +
                " bulk " +
                run.group +
                "? " +
                (action === "pause" ? "Existing work will finish." : "Downloaded files are retained.")
            : "Queue all eligible non-adult " + json.type + " titles starting with " + json.titlegroup + "?",
        )
      )
        return;
      pending.current ??= {identity, requestId: "web_" + crypto.randomUUID()};
      const response = await requestJson(path + (run ? "/" + action : ""), {
        method: "POST",
        json: {...json, requestId: pending.current.requestId},
      });
      if (response.ok || response.status === 409) pending.current = null;
      if (!response.ok)
        throw Error(response.payload?.error || "The decision was not acknowledged. Retry the same action.");
      setError("Accepted. Updating live status…");
      setTimeout(refresh, 5500);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="ops-row">
      {run ? (
        <>
          {(run.status === "paused" || (run.status === "running" && canPause)) && (
            <button
              className="admin-button"
              disabled={busy}
              onClick={() => submit(run.status === "paused" ? "continue" : "pause")}
            >
              {run.status === "paused" ? "Continue" : "Pause admissions"}
            </button>
          )}
          <button className="admin-button ghost danger" disabled={busy} onClick={() => submit("cancel")}>
            Cancel run
          </button>
        </>
      ) : (
        <details>
          <summary>New bulk run</summary>
          <form
            className="ops-row"
            onSubmit={(e) => {
              e.preventDefault();
              submit("create", Object.fromEntries(new FormData(e.currentTarget)));
            }}
          >
            <label>
              Library{" "}
              <select name="type">
                {["all", "Manga", "Manhwa", "Manhua", "OEL"].map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </select>
            </label>
            <label>
              Starts with <input name="titlegroup" size="3" pattern="[A-Za-z]" required maxLength={1} />
            </label>
            <button className="admin-button solid" disabled={busy}>
              Review run
            </button>
          </form>
        </details>
      )}
      {error && <small role="status">{error}</small>}
    </div>
  );
}

export function Operations({user, mode}) {
  const allowed = hasAdminGrant(user, "activity");
  const {
    data: d,
    error,
    refresh,
    lastRefreshError,
  } = useAdminJson("/api/moon/v3/admin/operations", {enabled: allowed});
  useEffect(() => {
    if (!allowed) return;
    const timer = setInterval(() => {
      if (!document.hidden) refresh();
    }, 15000);
    return () => clearInterval(timer);
  }, [allowed, refresh]);
  if (!allowed) return null;
  if (!d) return <p role="status">{error || "Checking live work…"}</p>;
  const stale = lastRefreshError || Object.values(d.sources).some((x) => x.state !== "live");
  const owner = !stale && mode === "queue" && (user?.isOwner || user?.role === "owner");
  const n = d.counts,
    rows = d.rows.filter((x) => mode !== "ingest" || x.phase !== "downloading");
  return (
    <section className="ops-panel ops-stack">
      <div className="ops-row">
        <h2>{mode === "ingest" ? "Conversion queue" : "Current work"}</h2>
        <span className={"admin-badge " + (stale ? "warning" : "good")}>
          {stale ? "Delayed" : "Live"} · {new Date(d.checkedAt).toLocaleTimeString()}
        </span>
        {owner && <RunControls refresh={refresh} />}
      </div>
      {d.bulkRuns.map((run) => (
        <div key={run.runId} className="ops-row">
          <strong>
            Bulk {run.group} · {run.status}
          </strong>
          <span>
            {run.completed} / {run.total} complete
          </span>
          <progress max={run.total || 1} value={run.completed || 0} />
          <span>
            {run.failed} failed · {run.missing} missing · {run.policySkips} policy skips
          </span>
          {run.reason && <small>{run.reason}</small>}
          {owner && <RunControls key={run.status} canPause={d.canPause} run={run} refresh={refresh} />}
        </div>
      ))}
      {n ? (
        <div className="ops-row">
          {[
            ["Downloading", n.downloading],
            ["Waiting", n.waiting],
            ["Converting", n.converting],
            ["Queued", n.queued],
            ["Unresolved across all runs", n.unresolvedFailures],
          ].map(([label, value]) => (
            <span key={label}>
              {label} <strong>{value}</strong>
            </span>
          ))}
        </div>
      ) : (
        <span>Queue data unavailable</span>
      )}
      {d.waitingLimit > 0 && n?.waiting >= d.waitingLimit && (
        <small>Waiting buffer full. New downloads need a free spot.</small>
      )}
      {d.capacity.guard && <small>Reduced capacity · {d.capacity.guard}</small>}
      {rows.length > 0 && (
        <div className="ops-scroll">
          <table className="ops-table">
            <thead>
              <tr>
                {["Title", "Stage", "Computer", "Chapters", "Current pages", "ETA"].map((x) => (
                  <th key={x}>{x}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.taskId}>
                  <td>
                    <strong>{row.title}</strong>
                    <small>{row.type}</small>
                  </td>
                  <td>{row.stage}</td>
                  <td>{machine(row.computer)}</td>
                  <td>{ratio(row.chapters)}</td>
                  <td>{ratio(row.pages)}</td>
                  <td>{!stale && row.etaMinutes != null ? Math.ceil(row.etaMinutes) + " min" : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="ops-grid">
        {d.workers.map((w) => (
          <div key={w.id}>
            <strong>{machine(w.id)}</strong> · {w.ready ? "Ready" : "Unavailable"}
            <small>
              {w.activeChapters} active · {w.effective} admitted · {w.configured} configured
            </small>
          </div>
        ))}
      </div>
      {d.health && (
        <div className="ops-row ops-health">
          {Object.entries({
            readerP95Ms: "Reader p95",
            readerTimeouts: "Reader timeouts",
            arrayReadAwaitMs: "Read wait",
            arrayWriteAwaitMs: "Write wait",
            arrayBusyPercent: "Array busy",
            arrayDeviceErrors: "Device errors",
          }).map(([key, label]) => (
            <div key={key}>
              <small>{label}</small>
              {d.health[key] == null
                ? "—"
                : d.health[key] + (key.endsWith("Ms") ? " ms" : key.endsWith("Percent") ? "%" : "")}
            </div>
          ))}
        </div>
      )}
      {d.failures?.length > 0 && (
        <details>
          <summary>Recent unresolved tasks</summary>
          {d.failures.map((f, i) => (
            <p key={i}>
              {f.title} · {f.reason}
            </p>
          ))}
          <a href="/admin/activity/queue">Open queue →</a>
        </details>
      )}
      {d.rate != null && <span>{Number(d.rate).toFixed(1)} pages/min over the measured window</span>}
    </section>
  );
}
export default function Overview({user}) {
  const {data, error} = useAdminJson("/api/moon/v3/admin/overview");
  return (
    <div className="ops-stack">
      <Operations user={user} mode="overview" />
      <div className="ops-grid">
        {error && <p>{error}</p>}
        {data &&
          [
            ["Library", "titles", "library", "library"],
            ["Pending requests", "pendingRequests", "requests", "requests"],
            ["Active tasks", "activeTasks", "activity/queue", "activity"],
          ].map(
            ([label, key, path, grant]) =>
              hasAdminGrant(user, grant) && (
                <a className="ops-panel ops-row" key={key} href={"/admin/" + path}>
                  {label}{" "}
                  <strong>
                    {data.degraded?.[grant === "activity" ? "queue" : grant]
                      ? "Unavailable"
                      : (data.counts?.[key] ?? "—")}{" "}
                    →
                  </strong>
                </a>
              ),
          )}
      </div>
    </div>
  );
}

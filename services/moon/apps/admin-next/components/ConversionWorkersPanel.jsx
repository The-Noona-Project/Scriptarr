"use client";
/** @file Operational conversion capacity, privacy-safe host metrics and owner controls. */
import CapacityEditor from "./CapacityEditor.jsx";
import {useRef, useState} from "react";
import {requestJson} from "../lib/api.js";
import {formatDate} from "../lib/format.js";
import {AdminActionBanner, AdminDenseTable, AdminStatusBadge} from "./AdminUi.jsx";
import {useAdminToast} from "./AdminToasts.jsx";

const number = value => Number.isFinite(value) ? value : null;
const percent = value => number(value) == null ? "Unavailable" : `${value.toFixed(1)}%`;
const GiB = value => number(value) == null ? "Unavailable" : `${(value / 1024 ** 3).toFixed(1)} GiB`;
const cpuTrend = row => {
  const points = (row.history || []).map(p => p.metrics?.cpuPercent).filter(Number.isFinite);
  return points.length ? `${(points.reduce((n, p) => n + p, 0) / points.length).toFixed(1)}% avg · ${points.at(-1) > points[0] + 2 ? "rising" : points.at(-1) < points[0] - 2 ? "falling" : "steady"}` : "Waiting for samples";
};

/** Render brokered status; all mutations stay behind the same-origin owner gate. */
export const ConversionWorkersPanel = ({pool, user, onRefresh}) => {
  const {notify} = useAdminToast(), [busy, setBusy] = useState(""), pending = useRef({});
  const owner = user?.isOwner === true || user?.role === "owner", control = pool?.control;
  const action = async (kind, worker, limits) => {
    const key = `${kind}:${worker?.workerId || "pool"}:${control.revision}:${JSON.stringify(limits)}`;
    const body = pending.current[key] || {action: kind, expectedRevision: control.revision, requestId: `ui_${kind}_${crypto.randomUUID()}`,
      ...(worker ? {workerId: worker.workerId, ...(kind === "resume" ? {drainId: worker.drain?.id} : {})} : {}),
      ...(kind === "admit" ? limits : {})};
    pending.current[key] = body; setBusy(key);
    try {
      const result = await requestJson("/api/moon/v3/admin/ingest/control", {method: "POST", json: body});
      if (result.ok || result.status === 409) delete pending.current[key];
      const refreshPending = result.ok && result.payload?.runtimeRefreshPending;
      notify({severity: result.ok ? refreshPending ? "warning" : "success" : "error", title: "Conversion control", message: result.ok ? refreshPending ? "Conversion control saved. Download runtime refresh is pending; background retries are active." : "Conversion control saved." : result.payload?.error || "Control was not acknowledged. Refresh or retry."});
      await onRefresh();
    } finally { setBusy(""); }
  };
  if (!pool) return <section className="admin-panel"><h2>Conversion pool</h2><p>Status unavailable.</p></section>;
  const workers = pool.workers || [], telemetry = Object.entries(pool.telemetry || {});
  return <section className="admin-panel" aria-label="Ingest workers">
    <div className="admin-section-heading"><div><div className="admin-kicker">Conversion pool</div><h2>Workers and capacity</h2></div>
      <AdminStatusBadge tone={workers.some(w => w.ready) ? "good" : "warning"}>{workers.filter(w => w.ready).length} ready</AdminStatusBadge></div>
    <p>{pool.activeJobs ?? 0}/{pool.capacity ?? 0} admitted slots busy · {pool.configuredCapacity ?? pool.capacity ?? 0} configured · {pool.queuedJobs ?? 0} chapters queued · {(pool.resultReadyJobs ?? 0) + (pool.publishingJobs ?? 0)} awaiting publication</p>
    <p className="admin-muted">Download safety ceiling: {control?.downloadCapacity ?? 2}. Worker slots process different titles, one chapter at a time per title. A title stays on its assigned worker.</p>
    {pool.titleThroughput ? <p className="admin-muted">Completed titles: {pool.titleThroughput.windows.map(w => `${w.titles} in ${w.hours}h (${w.titlesPerDay.toFixed(1)}/day)`).join(" · ")}.{pool.titleThroughput.unknownCompletionTimes ? ` ${pool.titleThroughput.unknownCompletionTimes} historical records lack a completion timestamp and are excluded.` : ""}</p> : null}
    {control?.guard?.active ? <AdminActionBanner tone="warning">Capacity was reduced: {control.guard.reason}. Active chapters finish normally. {control.guard.healthySince ? `Healthy since ${formatDate(control.guard.healthySince)}; acknowledgement requires ten healthy minutes.` : "Waiting for healthy telemetry."}</AdminActionBanner> : null}
    {pool.throughput ? <p className="admin-muted">Published {pool.throughput.coverageComplete ? "in the last 30 minutes" : `since monitoring started (${(pool.throughput.windowMinutes || 0).toFixed(1)} minutes)`}: {pool.throughput.chapters} chapters · {pool.throughput.pages} logical pages{number(pool.throughput.pagesPerMinute) != null ? ` (${pool.throughput.pagesPerMinute.toFixed(1)}/min)` : " · measuring rate"}. Encoded pages count only after publication.</p> : null}
    <AdminDenseTable rows={workers} getKey={w => w.workerId} columns={[
      {key: "worker", label: "Worker", render: w => w.workerId},
      {key: "slots", label: "Busy / admitted / configured", render: w => `${w.activeJobs} / ${w.capacity} / ${w.configuredCapacity ?? w.capacity}`},
      {key: "state", label: "State", render: w => w.state === "drained" || w.state === "draining" ? w.state : !w.ready ? "Unavailable" : w.state || "Ready"},
      {key: "reason", label: "Work", render: w => w.drain ? "New claims blocked; retained work is safe." : w.activeJobs ? (w.progress || []).map(p => p.phase || "Converting").join(" · ") : w.idleReason || (pool.queuedJobs ? "Waiting for eligible assigned work" : "Waiting for ready titles or the next chapter")},
      {key: "seen", label: "Last seen", render: w => formatDate(w.lastSeenAt)},
      {key: "rate", label: "Published pages / min", render: w => number(pool.throughput?.workers?.[w.workerId]?.pagesPerMinute) == null ? "Measuring" : pool.throughput.workers[w.workerId].pagesPerMinute.toFixed(1)},
      ...(owner && control?.configured && control.managed ? [{key: "control", label: "Control", render: w => <button className="admin-button ghost" disabled={Boolean(busy) || w.drain?.reason === "maintenance"} onClick={() => void action(w.drain ? "resume" : "drain", w)}>{w.drain?.reason === "maintenance" ? "Update in progress" : w.drain ? "Resume admissions" : "Drain"}</button>}] : [])
    ]} />
    {telemetry.length ? <AdminDenseTable rows={telemetry.map(([hostId, row]) => ({hostId, ...row}))} getKey={row => row.hostId} columns={[
      {key: "host", label: "Computer", render: row => row.hostId},
      {key: "cpu", label: "Host CPU", render: row => percent(row.metrics?.cpuPercent)},
      {key: "trend", label: "Recent CPU trend", render: cpuTrend},
      {key: "memory", label: "Available RAM", render: row => GiB(row.metrics?.availableMemoryBytes)},
      {key: "io", label: "I/O wait / disk activity", render: row => percent(row.metrics?.ioWaitPercent ?? row.metrics?.diskBusyPercent)},
      {key:"array",label:"Array read / write",render:row=>row.metrics?.arrayDeviceCount ? [row.metrics.arrayReadAwaitMs,row.metrics.arrayWriteAwaitMs].map(n=>Number.isFinite(n)?n.toFixed(1)+" ms":"—").join(" / "):"—"},
      {key:"latency",label:"Reader p95",render:row=>Number.isFinite(row.metrics?.readerP95Ms)?row.metrics.readerP95Ms+" ms":"—"},
      {key: "fresh", label: "Telemetry", render: row => Date.now() - Date.parse(row.receivedAt) > 90000 ? "Stale — additional capacity withheld" : formatDate(row.receivedAt)}
    ]} /> : <p className="admin-muted">Host telemetry is not available yet. Extra capacity is not proof of available resources.</p>}
    {owner && control?.configured && control.managed ? <div className="admin-action-row">
      <CapacityEditor key={control.revision} control={control} busy={busy} apply={limits=>action("admit",null,limits)} />
      <button className="admin-button ghost" disabled={Boolean(busy) || control.guard?.active || workers.some(w => w.drain)} onClick={() => void action("validate")}>Mark current limits healthy</button>
      {control.guard?.active ? <button className="admin-button ghost" disabled={Boolean(busy)} onClick={() => void action("acknowledge")}>Acknowledge safety reduction</button> : null}
    </div> : null}
  </section>;
};

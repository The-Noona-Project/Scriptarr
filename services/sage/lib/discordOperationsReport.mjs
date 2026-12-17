/** @file Allowlisted projections and deterministic Discord operational copy. */
import {describeTaskFailures} from "./discordTaskFailures.mjs";
const array = value => Array.isArray(value) ? value : [];
const text = value => typeof value === "string" ? value.trim() : "";
const number = value => Number.isFinite(Number(value)) && value != null ? Math.max(0, Number(value)) : null;
const safe = value => text(value).replace(/https?:\/\/\S+|(?:[A-Z]:\\|\/mnt\/|\/data\/)\S+|<[^>]*>|@(?:everyone|here)/gi, "[redacted]")
  .replace(/\b(token|secret|password|api[_ -]?key)\b\s*[:=]\s*\S+/gi, "$1=[redacted]").replace(/[\r\n`*_]/g, " ").slice(0, 110);
const stages = {downloading: "Downloading", "awaiting-conversion": "Waiting for conversion", converting: "Converting", verifying: "Verifying", publishing: "Publishing", "legacy-processing": "Processing"};
const eta = value => number(value) > 0 ? `~${Math.ceil(value)} min` : "measuring";

/** Project only report-safe fields; never return leases, paths, source URLs or manifests.
 * @param {{tasks: object, pool: object, runs: object, runtime: object, at: string, failedJobs?: object[]}} input Timestamped reads.
 * @returns {object} Compact report independent of model output.
 */
export const projectDiscordOperations = ({tasks, pool, runs, runtime, at, failedJobs = []}) => {
  const sourceStates = Object.fromEntries(Object.entries({tasks, pool, runs, runtime}).map(([k, v]) => [k, {state: v.state, at: v.at}]));
  const all = array(tasks.value).filter(t => t.titleName && t.taskKey !== "bulk-batch" && t.jobKind !== "raven-bulk-downloadall");
  const active = all.filter(t => ["running", "queued"].includes(t.status));
  const running = active.filter(t => t.status === "running");
  const failures = all.filter(t => t.status === "failed" && !all.some(n => n.taskId !== t.taskId && n.titleId && n.titleId === t.titleId
    && Date.parse(n.updatedAt || n.queuedAt) > Date.parse(t.updatedAt || t.queuedAt)));
  const workers = array(pool.value?.workers).map(w => ({id: safe(w.workerId), name: safe(w.displayName || w.name || w.workerId), ready: w.ready === true,
    activeChapters: number(w.activeJobs), effective: number(w.capacity), configured: number(w.configuredCapacity), lastSeenAt: text(w.lastSeenAt)}));
  const rows = running.slice(0, 24).map(t => {
    const d = t.details || {}, p = t.pipeline || d.pipeline || {}, fresh = Date.parse(t.updatedAt) >= Date.parse(at) - 120000;
    const phase = text(p.phase) || "legacy-processing", downloading = phase === "downloading";
    const progress = downloading ? {done: number(d.downloadedChapters ?? d.completedChapters), total: number(d.totalChapters ?? d.selectedDownload?.expectedChapters?.length)}
      : {done: number(d.ingestCompletedChapters), total: number(d.ingestTotalChapters)};
    const owner = workers.find(w => w.id === p.workerId);
    return {taskId: text(t.taskId), title: safe(t.titleName), type: safe(t.libraryTypeLabel || d.libraryTypeLabel || t.requestType || d.selectedDownload?.type),
      phase, stage: stages[phase] || "Processing", computer: downloading ? "Download coordinator" : owner?.name || safe(p.workerId) || "Not assigned",
      chapters: progress, pages: {done: number(d.ingestCompletedPages), total: number(d.ingestTotalPages)},
      taskPercent: number(t.percent),
      etaMinutes: fresh && tasks.state === "live" && downloading ? number(t.etaMinutes ?? d.etaMinutes) : null};
  });
  const bulkRuns = array(runs.value).map(r => ({runId: text(r.runId), status: safe(r.status), group: safe(r.filters?.titlePrefix || r.filters?.titlegroup),
    completed: number(r.counts?.completedTitleTaskCount), queued: number(r.counts?.queuedTitleTaskCount),
    failed: number(r.counts?.failedTitleTaskCount), missing: number(r.counts?.missingTitleTaskCount),
    total: number(r.counts?.queuedCount), policySkips: number(r.counts?.skippedAdultContentCount),
    reason: ["paused", "failed"].includes(r.status) ? safe(r.message) : ""}));
  const control = pool.value?.control || {};
  return {checkedAt: at, sources: sourceStates, rows, workers, bulkRuns,
    unlinkedWorkerActivity: workers.reduce((sum, worker) => sum + (worker.activeChapters || 0), 0) > running.filter(t => (t.pipeline || t.details?.pipeline)?.phase === "converting").length,
    counts: tasks.value ? {downloading: running.filter(t => (t.pipeline || t.details?.pipeline)?.phase === "downloading").length,
      converting: running.filter(t => (t.pipeline || t.details?.pipeline)?.phase === "converting").length, waiting: running.filter(t => (t.pipeline || t.details?.pipeline)?.phase === "awaiting-conversion").length,
      queued: active.filter(t => t.status === "queued").length, unresolvedFailures: failures.length} : null,
    additionalActiveTitles: Math.max(0, running.length - rows.length),
    ...describeTaskFailures(failures, active, failedJobs, safe),
    capacity: {downloadsRequested: number(runtime.value?.activeTitleDownloads), downloadsEffective: number(control.downloadCapacity),
      guard: control.guard?.active === true ? safe(control.guard.reason) : ""}};
};

/** Render authoritative facts without asking the model to restate or invent them.
 * @param {object} report Safe operational snapshot.
 * @param {string} persona Display persona.
 * @returns {string} Discord-sized paragraphs, split by Portal when needed.
 */
export const formatDiscordOperations = (report, persona) => {
  const c = report.counts, lines = [`**${persona === "Appa" ? "Live operations" : "Here’s the current work"}** · <t:${Math.floor(Date.parse(report.checkedAt) / 1000)}:T>`];
  for (const [name, source] of Object.entries(report.sources)) if (source.state !== "live") lines.push(`${name}: ${source.state}${source.at ? ` (as of ${source.at})` : ""}.`);
  if (c) lines.push(`${c.downloading} downloading · ${c.converting} converting · ${c.waiting} waiting for conversion · ${c.queued} queued · ${c.unresolvedFailures} unresolved task failures.`);
  else lines.push("Download activity is unavailable; I can’t confirm whether the queue is empty.");
  for (const row of report.rows) {
    const chapters = row.chapters.total != null ? ` · ${row.chapters.done ?? "?"}/${row.chapters.total} chapters` : "";
    const pages = row.pages.total != null ? ` · ${row.pages.done ?? "?"}/${row.pages.total} pages` : "";
    lines.push(`**${row.title}**${row.type ? ` (${row.type})` : ""}\n${row.stage} · ${row.computer}${chapters}${pages} · ETA ${row.phase === "awaiting-conversion" ? "waiting" : eta(row.etaMinutes)}`);
  }
  if (report.additionalActiveTitles) lines.push(`${report.additionalActiveTitles} additional active titles; use the staff queue for the complete list.`);
  if (report.unlinkedWorkerActivity) lines.push("Workers report additional active chapters not linked to this title snapshot; activity needs reconciliation.");
  if (c && !report.rows.length && !report.unlinkedWorkerActivity) lines.push("No active title work in this snapshot.");
  for (const run of report.bulkRuns) lines.push(`**Bulk ${run.group || "run"}** · ${run.status} · ${run.completed ?? "?"}/${run.total ?? "?"} completed · ${run.failed ?? "?"} failed · ${run.missing ?? "?"} missing · ${run.policySkips ?? "?"} adult-policy skips.${run.reason ? ` ${run.reason}` : ""}`);
  for (const w of report.workers) lines.push(`**${w.name}** · ${w.ready ? "ready" : "unavailable"} · ${w.activeChapters ?? "?"} active chapters · ${w.effective ?? "?"}/${w.configured ?? "?"} effective/configured slots.`);
  if (report.capacity.downloadsRequested != null || report.capacity.downloadsEffective != null) lines.push(`Download slots: ${report.capacity.downloadsEffective ?? "unknown"} effective / ${report.capacity.downloadsRequested ?? "unknown"} requested.`);
  if (report.capacity.guard) lines.push(`Safeguard: ${report.capacity.guard}. Existing work continues under its current limits.`);
  for (const group of report.failureGroups) lines.push(`**${group.count} · ${group.reason}** — ${group.check}`);
  for (const f of report.failures.slice(0, 5)) lines.push(`Needs attention: **${f.title}** · ${f.reason}.`);
  lines.push("Read-only report. Use the existing approved controls for pause, resume, or retry.");
  return lines.join("\n\n");
};

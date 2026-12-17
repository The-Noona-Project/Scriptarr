/** @file One mobile-friendly, read-only view of Sage's staff projection. */
const cut = (value, max) => value.length <= max ? value : value.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
const clean = (value, max = 88) => cut(String(value || "").replace(/[`*_~|<>@\[\]\\]/g, " ").replace(/\s+/g, " ").trim(), max);
const labels = (() => {
  try { return JSON.parse(process.env.SCRIPTARR_MACHINE_LABELS || "{}") || {}; }
  catch { return {}; }
})();
const machine = id => clean(Object.hasOwn(labels, id) && typeof labels[id] === "string" ? labels[id] : id, 40) || "Unassigned";
const count = n => Number.isFinite(n) ? n : "?";
const ratio = (done, total) => count(done) + "/" + count(total);
const button = (view, label, page = 0, style = 2) => ({type: 2, style, label, custom_id: "ops:" + view + ":" + page});
const titles = {overview: "Download dashboard", waiting: "Waiting for conversion", details: "Worker details", failures: "Task failures"};
const sourceNames = {tasks: "Tasks", pool: "Workers", runs: "Bulk runs", runtime: "Settings"};
function guardName(reason) {
  const [code, host] = String(reason).split(":");
  if (code === "telemetry-unavailable" && host) return (host === "core" ? "Download host" : machine(host)) + " metrics unavailable";
  if (reason === "storage-pressure:core") return "Storage pressure on the download host";
  return clean(reason);
}

function progress(row, live, detailed) {
  const parts = [];
  if (row.phase === "downloading") {
    if (row.chapters?.done != null && row.chapters.total) parts.push(ratio(row.chapters.done, row.chapters.total) + " ch");
    else if (row.taskPercent != null) parts.push(count(row.taskPercent) + "%");
    if (live && Number.isFinite(row.etaMinutes) && row.etaMinutes > 0) parts.push("ETA ~" + Math.ceil(row.etaMinutes) + " min");
  } else if (row.phase === "converting") {
    if (row.chapters?.done != null && row.chapters.total) parts.push(ratio(row.chapters.done, row.chapters.total) + " ch");
    if (detailed && row.pages?.total) parts.push(ratio(row.pages.done, row.pages.total) + " pages");
  } else if (row.phase !== "awaiting-conversion") parts.push(clean(row.stage, 22));
  return parts.length ? " · " + parts.join(" · ") : "";
}

function runSummary(run) {
  const total = run.total, done = run.completed;
  const label = "**Bulk " + (clean(run.group, 14) || "run") + " · " + clean(run.status, 20) + "**";
  if (!(total > 0 && done != null)) return label + " · " + ratio(done, total) + " completed";
  const p = Math.min(1, done / total), n = Math.floor(p * 14);
  return label + " · " + ratio(done, total) + " completed\n" +
    "▰".repeat(n) + "▱".repeat(14 - n) + "  **" + (p * 100).toFixed(1) + "%**";
}

/** Render one bounded page. Only Discord view names and page numbers go into component IDs. */
export function operationsDashboard(report, {view = "overview", page = 0, plain = false} = {}) {
  const {counts, sources, rows, workers, bulkRuns, capacity, failures} = report;
  const warnings = [], issues = [], fields = [];
  const field = (name, value) => fields.push({name, value: cut(value, 1024), inline: false});
  for (const [key, src] of Object.entries(sources)) {
    if (src.state === "live") continue;
    const time = Date.parse(src.at);
    warnings.push(sourceNames[key] + (src.state === "stale" && Number.isFinite(time)
      ? " last seen <t:" + Math.floor(time / 1000) + ":R>" : " unavailable"));
  }
  if (report.unlinkedWorkerActivity) warnings.push("Some active chapters have no matching title.");
  if (report.additionalActiveTitles) warnings.push("+" + count(report.additionalActiveTitles) + " titles in the staff queue.");
  if (capacity.guard) warnings.push("Reduced capacity · " + guardName(capacity.guard));
  if (workers.some(w => !w.ready)) warnings.push("Worker unavailable · see Details");
  if (counts?.unresolvedFailures) issues.push(count(counts.unresolvedFailures) + " unresolved task failure" + (counts.unresolvedFailures === 1 ? "" : "s"));
  for (const run of bulkRuns) {
    if (run.failed || run.missing || ["paused", "failed"].includes(run.status)) {
      issues.push("Bulk " + clean(run.group, 14) + " · " + clean(run.status, 20) + " · " +
        count(run.failed) + " failed · " + count(run.missing) + " missing");
    }
  }
  const summary = [];
  if (bulkRuns.length) summary.push(runSummary(bulkRuns[0]));
  if (bulkRuns.length > 1) summary.push("+" + (bulkRuns.length - 1) + " more runs in Details");
  if (counts) {
    summary.push(count(counts.downloading) + " downloading · " + count(counts.converting) + " converting\n" +
      count(counts.waiting) + " waiting for conversion · " + count(counts.queued) + " queued");
  } else warnings.push("Current activity unknown.");
  if (issues.length) summary.push("🔴 " + issues.join("\n"));
  if (warnings.length) summary.push("⚠️ " + warnings.join("\n"));
  const waiting = view === "waiting", detailed = view === "details";
  const selected = rows.filter(row => (row.phase === "awaiting-conversion") === waiting)
    .sort((a, b) => Number(b.phase === "downloading") - Number(a.phase === "downloading")
      || a.computer.localeCompare(b.computer) || a.title.localeCompare(b.title));
  const size = waiting ? 8 : 6;
  const pages = view === "failures" ? Math.max(1, Math.ceil(failures.length / size)) :
    Math.max(1, Math.ceil(selected.length / size), detailed ? Math.ceil(workers.length / size) : 1);
  page = Math.max(0, Math.min(page, pages - 1));
  const slice = list => list.slice(page * size, (page + 1) * size);
  if (view === "failures") {
    summary.length = 0;
    const live = sources.tasks?.state === "live", n = counts?.unresolvedFailures;
    if (sources.tasks?.state !== "live" || !Number.isFinite(n)) {
      summary.push("I can’t verify current failures. Refresh before acting on this report.");
    }
    if (Number.isFinite(n)) {
      summary.push((live ? "" : "Last snapshot · ") + (n ? "**" + issues[0] + "**" : "No unresolved task failures in this snapshot."));
      const groups = report.failureGroups || [];
      if (groups.length) summary.push(groups.map(g => "**" + count(g.count) + " · " + clean(g.reason, 64) + "**").join("\n"));
      if (live && groups.length <= 2) {
        for (const group of groups) field("Next check · " + clean(group.reason, 64), clean(group.check, 150));
      }
      const affected = new Map();
      for (const f of slice(failures)) {
        const reason = clean(f.reason, 64) || "Needs review";
        if (!affected.has(reason)) affected.set(reason, []);
        affected.get(reason).push(clean(f.title) || "Untitled");
      }
      for (const [reason, names] of affected) {
        const group = groups.find(g => clean(g.reason, 64) === reason);
        field("Affected titles · " + reason, names.map(name => "• " + name).join("\n") +
          (live && groups.length > 2 && group?.check ? "\n**Next check** · " + clean(group.check, 150) : ""));
      }
      if (n > failures.length) field("More failures", "See the staff queue for the full list.");
      const retries = report.retries;
      if (retries?.queued || retries?.running) field("Retries across all bulk runs and requests",
        count(retries.running) + " running · " + count(retries.queued) + " queued\nThese are pending attempts and don’t count as unresolved failures.");
    }
    for (const run of bulkRuns) {
      const label = "Bulk " + (clean(run.group, 14) || "run") + " · " + clean(run.status, 20);
      field(label, count(run.failed) + " failed · " + count(run.missing) + " missing" +
        (run.reason ? "\n" + clean(run.reason, 120) : ""));
    }
    if (warnings.length) field("Other conditions", "⚠️ " + warnings.join("\n"));
  } else {
    const groups = new Map();
    for (const row of slice(selected)) {
      const stage = waiting ? "" : " · " + (row.phase === "downloading" ? "Downloading" :
        row.phase === "converting" ? "Converting" : "Processing");
      const group = machine(row.computer) + stage;
      if (!groups.has(group)) groups.set(group, []);
      const type = detailed && row.type ? " (" + clean(row.type, 18) + ")" : "";
      groups.get(group).push("**" + (clean(row.title, detailed ? 66 : 88) || "Untitled") + "**" + type + progress(row, sources.tasks?.state === "live", detailed));
    }
    for (const [name, lines] of groups) field(name, lines.join("\n"));
    if (waiting && !selected.length) field("Waiting", counts?.waiting === 0 ? "No titles waiting." : "Waiting titles unavailable.");
    if (!waiting && !selected.length && counts && !report.unlinkedWorkerActivity && !report.additionalActiveTitles) {
      field("Activity", counts.waiting ? "Waiting for conversion capacity." : "No titles in progress.");
    }
    if (detailed) {
      const lines = ["Downloads · " + ratio(capacity.downloadsEffective, capacity.downloadsRequested)];
      for (const w of (workers.length <= size ? workers : slice(workers))) lines.push(machine(w.name) + " · " + (w.ready ? "ready" : "unavailable") +
        " · " + ratio(w.effective, w.configured) + " · " + count(w.activeChapters) + " active ch");
      field("Slots · effective / configured", lines.join("\n"));
      for (const run of bulkRuns) field("Bulk " + (clean(run.group, 14) || "run") + " · " + clean(run.status, 20),
        ratio(run.completed, run.total) + " done · " + count(run.failed) + " failed · " + count(run.missing) +
        " missing · " + count(run.policySkips) + " policy skips");
    }
  }
  const controls = [button(view, "Refresh", page, 1)];
  if (view !== "overview") controls.push(button("overview", "Overview"));
  if (!waiting) controls.push(button("waiting", "Waiting"));
  if (!detailed) controls.push(button("details", "Details"));
  if (issues.length && view !== "failures") controls.push(button("failures", "Failures", 0, 4));
  const components = [{type: 1, components: controls}];
  if (pages > 1) {
    const nav = [];
    if (page) nav.push(button(view, "Previous", page - 1));
    if (page + 1 < pages) nav.push(button(view, "Next", page + 1));
    components.push({type: 1, components: nav});
  }
  const embed = {title: titles[view] + (pages > 1 ? " · " + (page + 1) + "/" + pages : ""),
    color: issues.length ? 0xda4149 : warnings.length ? 0xe2a33c : 0x22aa77,
    description: summary.join("\n\n"), fields, timestamp: report.checkedAt, footer: {text: "Read-only · Checked"}};
  const payload = {content: "", embeds: [embed], components, allowedMentions: {parse: [], repliedUser: false}};
  if (plain) {
    const time = "<t:" + Math.floor(Date.parse(report.checkedAt) / 1000) + ":T>";
    payload.content = cut(["**" + embed.title + "** · " + time, embed.description,
      ...fields.map(f => f.name + "\n" + f.value)].join("\n\n"), 1950);
    payload.embeds = [];
  }
  return payload;
}

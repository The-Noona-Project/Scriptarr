/** @file Translate task evidence to fixed staff copy. Never echo provider or worker messages. */
const explanations = {
  vpn: ["VPN check timed out", "Verify the protected connection before retrying the affected tasks."],
  dns: ["Host lookup failed", "Check DNS on the download host before retrying."],
  network: ["Connection failed or timed out", "Check connectivity to the source before retrying."],
  missing: ["Source returned HTTP 404", "Check whether the requested edition or chapter still exists."],
  throttle: ["Source rate limit", "Allow the source to cool down before retrying."],
  upload502: ["Conversion upload returned HTTP 502", "Check the upload service and worker connection. Verify existing archives before retrying conversion."],
  upload: ["Conversion upload failed", "Check the worker connection and upload service before retrying conversion."],
  encoding: ["Page conversion failed", "Check the worker and chapter archive before retrying conversion."],
  ingest: ["Reader processing failed", "Inspect the conversion record and existing archives in the staff queue."],
  lookup: ["Source lookup failed", "Check the task details and source availability. The exact cause is unconfirmed."],
  unknown: ["Cause unconfirmed", "Inspect the task in the staff queue before retrying."]
};

const attempt = t => t.bulkRetryAttempt || t.details?.bulkRetryAttempt || {};
const code = t => t.failureCode || t.details?.failureCode;
const phase = t => (t.pipeline || t.details?.pipeline)?.phase;

function classify(t, jobs) {
  const message = String(t.message || "").slice(0, 512);
  if (/VPN binary probe timed out/i.test(message)) return "vpn";
  const job = jobs.find(j => {
    const owner = j.spec?.owner;
    if (j.status !== "failed" || !t.taskId || !t.titleId || owner?.downloadTaskId !== t.taskId || owner.titleId !== t.titleId) return false;
    if (owner.attemptId) return owner.attemptId === attempt(t).attemptId;
    // Older standalone jobs have no attempt id. Never attach an earlier execution's error.
    const end = Date.parse(j.finishedAt);
    return end >= Date.parse(t.startedAt || t.queuedAt) && end <= Date.parse(t.updatedAt);
  });
  if (job?.error?.code === "artifact_upload_failed" || code(t) === "artifact_upload_failed") {
    return /\bHTTP 502\b/i.test(job?.error?.message || message) ? "upload502" : "upload";
  }
  if (job?.error?.code === "encoding_failed" || code(t) === "encoding_failed") return "encoding";
  switch (code(t)) {
    case "network_dns": return "dns";
    case "network_connection":
    case "network_timeout": return "network";
    case "source_http_404": return "missing";
    case "source_http_429": return "throttle";
    case "remote_ingest_failed": return "ingest";
    default: return phase(t) === "converting" ? "ingest" : code(t) === "source_lookup_failed" ? "lookup" : "unknown";
  }
}

/** Build aggregate counts before bounding the paginated title list.
 * @param {object[]} failures Unresolved tasks.
 * @param {object[]} active Nonterminal tasks.
 * @param {object[]} jobs Optional failed worker records.
 * @param {Function} safe Title sanitizer.
 * @returns {object} Display-only evidence, without worker records or free-form errors.
 */
export function describeTaskFailures(failures, active, jobs, safe) {
  const groups = new Map();
  for (const task of failures) {
    const key = classify(task, jobs);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(safe(task.titleName));
  }
  const ordered = [...groups].sort((a, b) => b[1].length - a[1].length);
  const retries = active.filter(t => attempt(t).cumulativeAttempt > 1 && code(t));
  return {
    failureGroups: ordered.map(([key, titles]) => ({reason: explanations[key][0], check: explanations[key][1], count: titles.length})),
    failures: ordered.flatMap(([key, titles]) => titles.sort().map(title => ({title, reason: explanations[key][0]}))).slice(0, 100),
    retries: {queued: retries.filter(t => t.status === "queued").length, running: retries.filter(t => t.status === "running").length}
  };
}

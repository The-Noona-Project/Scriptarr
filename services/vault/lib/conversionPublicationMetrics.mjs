/** @file Durable publication measurements; only committed reader chapters contribute throughput. */
export const PUBLICATION_WINDOW_MS = 30 * 60000;

/** Project a completed job without content, paths, credentials or reader manifests. */
export const publicationMetric = job => ({
  jobId: job.jobId, epoch: job.lease.epoch, workerId: job.lease.workerId,
  completedAt: job.finishedAt, pages: job.spec.input.sourcePageCount,
  segments: job.result.artifact.segmentCount ?? null,
  queueWaitMs: Math.max(0, Date.parse(job.progress.claimedAt) - Date.parse(job.createdAt)),
  publicationWaitMs: Math.max(0, Date.parse(job.finishedAt) - Date.parse(job.result.submittedAt)),
  timingsMs: {...job.progress.timingsMs}
});

/** Aggregate a bounded indexed time window, keeping absent timings distinct from zero. */
export const summarizePublications = (rows, time, observedSince = null) => {
  const started = Date.parse(observedSince);
  const since = Math.max(time - PUBLICATION_WINDOW_MS, Number.isFinite(started) ? started : time - PUBLICATION_WINDOW_MS);
  const minutes = Math.max(0, time - since) / 60000;
  const rate = pages => minutes >= 1 && rows.length >= 2 ? pages / minutes : null;
  const workers = {};
  for (const row of rows) {
    const w = workers[row.workerId] ||= {chapters: 0, pages: 0, segments: 0, queueWaitMs: 0, publicationWaitMs: 0, timingsMs: {}, timingSamples: {}};
    w.chapters++; w.pages += row.pages; w.segments += row.segments || 0;
    w.queueWaitMs += row.queueWaitMs; w.publicationWaitMs += row.publicationWaitMs;
    for (const [key, ms] of Object.entries(row.timingsMs)) { w.timingsMs[key] = (w.timingsMs[key] || 0) + ms; w.timingSamples[key] = (w.timingSamples[key] || 0) + 1; }
  }
  return {windowMinutes: minutes, coverageComplete: minutes >= 30, since: new Date(since).toISOString(),
    chapters: rows.length, pages: rows.reduce((n, r) => n + r.pages, 0),
    pagesPerMinute: rate(rows.reduce((n, r) => n + r.pages, 0)),
    workers: Object.fromEntries(Object.entries(workers).map(([id, w]) => [id, {...w, pagesPerMinute: rate(w.pages)}]))};
};

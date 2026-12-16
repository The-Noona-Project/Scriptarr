/** @file Read-only final-title throughput from durable task completion receipts. */

/** Summarize actual completions; chapter downloads and conversions are not completed titles.
 * @param {Array<object>} rows Durable completed task records with an authoritative timestamp.
 * @param {number} now Current time in milliseconds.
 * @returns {object} Fixed six-hour and twenty-four-hour rates, with missing evidence disclosed.
 */
export const summarizeDownloadTitles = (rows, now = Date.now()) => {
  const times = rows.map(row => Date.parse(row.completedAt)).filter(Number.isFinite);
  return {asOf: new Date(now).toISOString(), unknownCompletionTimes: rows.length - times.length,
    windows: [6, 24].map(hours => {
      const titles = times.filter(at => at <= now && at >= now - hours * 3600000).length;
      return {hours, titles, titlesPerDay: titles * 24 / hours};
    })};
};

/** Attach a bounded, coalesced read to either storage adapter; no task or counter is mutated.
 * @param {object} store Uncached store.
 * @param {{pool?:object,state?:object}} adapter Storage adapter.
 * @returns {object} Store with a durable throughput read.
 */
export const withDownloadTitleThroughput = (store, {pool, state}) => {
  let cached, until = 0, pending;
  return {...store, async downloadTitleThroughput() {
    if (cached && Date.now() < until) return structuredClone(cached);
    pending ||= (async () => {
      let rows;
      if (pool) {
        const now = Date.now(), stamp = age => new Date(now - age * 3600000).toISOString();
        const [records] = await pool.query(`SELECT SUM(completed_at IS NULL) AS unknown_times,
          SUM(completed_at >= ? AND completed_at <= ?) AS six,
          SUM(completed_at >= ? AND completed_at <= ?) AS day FROM (
          SELECT COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(d.details_json,'$.completedAt')),'null'),
            DATE_FORMAT(j.finished_at,'%Y-%m-%dT%H:%i:%s.000Z')) AS completed_at
          FROM raven_download_tasks d LEFT JOIN vault_jobs j ON j.job_id=d.task_id
          WHERE d.status_name='completed' AND COALESCE(d.provider_id,'') <> 'raven-ingest'
            AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(d.details_json,'$.kind')),'') <> 'library-ingest'
            AND COALESCE(JSON_TYPE(JSON_EXTRACT(d.details_json,'$.chapterRepair')),'NULL')='NULL') completions`, [stamp(6), stamp(0), stamp(24), stamp(0)]);
        cached = {asOf: stamp(0), unknownCompletionTimes: Number(records[0]?.unknown_times || 0),
          windows: [6, 24].map(hours => {const titles = Number(records[0]?.[hours === 6 ? "six" : "day"] || 0); return {hours, titles, titlesPerDay: titles * 24 / hours};})};
        until = now + 30000; return cached;
      } else rows = Array.from(state.ravenDownloadTasks.values()).filter(row => row.status === "completed"
        && row.providerId !== "raven-ingest" && row.details?.kind !== "library-ingest" && row.details?.chapterRepair == null)
        .map(row => ({completedAt: row.details?.completedAt || state.jobs.get(row.jobId || row.taskId)?.finishedAt}));
      cached = summarizeDownloadTitles(rows); until = Date.now() + 30000; return cached;
    })().finally(() => {pending = null;});
    return structuredClone(await pending);
  }};
};

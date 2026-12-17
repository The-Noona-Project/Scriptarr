/** Download checkpoints already write one durable parent per title. Never fetch
 * children for each historical job on interactive routes. Keep concurrent views
 * on the same broker read and drop the shared promise after settlement.
 */
export function activityJobSummaries(vault) {
  let pending;
  async function load() {
    const rows = [];
    for (const ownerService of ["scriptarr-raven", "scriptarr-warden"]) {
      const filters = ownerService === "scriptarr-raven" ? {ownerService, kind:"download"} : {ownerService};
      for (const job of await vault.listJobs(filters)) {
        if (job.ownerService !== ownerService || (filters.kind && job.kind !== filters.kind)) continue;
        rows.push(job);
      }
    }
    return rows;
  }
  return () => pending ??= load().finally(() => {pending = null;});
}

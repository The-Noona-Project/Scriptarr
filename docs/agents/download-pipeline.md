# Independent download and conversion admission

Interactive history and request checks share two scoped job reads. Never fan out to listJobTasks for every job. The production queue can have thousands of parents.

`DownloadPipeline` checkpoints `details.pipeline` (version, task/attempt, phase, canonical title association,
downloadCompletedAt and worker) through the atomic owned-checkpoint route before releasing a source permit.
Normal title tasks use that route too; bulk ownership, frozen selection, attempt, cancellation and sequence fences
remain authoritative. A failed acknowledgement cannot advance conversion. An explicit ordinary retry gets a new
attempt receipt. Same-attempt restored handoffs use verified canonical archives and never fetch source content while
bypassing source admission. Missing handoff archives fail recoverably; completed media and partial WebP output stay.
Post-swap replacements also retain their acknowledged archive root. Recovery requires the same canonical target,
source, type and planned chapter paths; it cannot reuse the pre-replacement catalogue merely by chapter number.

`TitleTaskScheduler` holds bounded execution threads across both stages, retaining source-owner and maintenance
claims until actual cleanup. Source permits and per-type counters end at the acknowledged handoff. Waiting plus
in-flight source reservations are capped at twelve; active conversions do not consume that buffer. Existing restored
overflow is retained and blocks new source work until it drains. Conversion admissions use current effective pool
limits, permit different canonical titles per worker, and refresh outside the scheduler lock. Parent window closure
holds new conversion admissions; cancellation remains checked while waiting. Legacy repairs retain their conservative
source reservation through their repair path.

Sage brokers coordinator-only `PUT /api/internal/raven-ingest/titles/:titleId/reservation`. Vault serializes it on the
conversion pool transaction. `title-admissions` records unfinished execution load; terminal tasks prune load reservations
without deleting sticky assignments. A release matches the exact owner fingerprint, so an older attempt cannot remove
a newer reservation. Existing or legacy chapter history always wins. New assignments minimize normalized unfinished
title load, then use retained fair tie-breaking among live, self-tested workers with effective capacity. Worker polling
order does not decide new title placement. Conversion claims fence a second live/result-ready/publishing chapter of
the same title until publication settles, using all active publication states inside the MySQL transaction. Existing
lease replays remain valid after limit reductions. Without explicit worker quotas, registered ready workers use the
effective global limit and their reported process capacity; durable reservations still bind whole-title ownership.
Waiting executions reread that binding at bounded intervals so an explicitly approved handoff can recover an offline
assignment, without automatically moving work on heartbeat expiry.
New claim-time placement also uses effective, drain-aware quotas. Reservation load resolves the current assignment
after an explicit handoff. Successful conversion admission records its own active-work baseline once; waiting polls
never fabricate page progress or consume the subsequent active-work timeout.

Control `downloadCapacity` is an effective safety ceiling, projected as two for legacy records without a GET mutation.
Sage caps the owner's saved total/per-type preference; settings remain unchanged by pressure reduction. Owner `admit`
may set four source slots and four per type so one remaining type can fill the total. Existing healthy-window,
telemetry, guard, process-readiness and thirty-minute validation requirements apply. Never clear a production guard
as a deployment convenience and never change parity schedule or tuning as part of this workflow.

Bulk observations expose additive `pipelineCounts` while retaining legacy status names and counts. Unknown old task
stages are labeled `legacy-processing`, not guessed. Vault's coalesced read-only completed-title throughput uses new
immutable `details.completedAt`, falling back to the existing durable job finish time. Unknown timestamps are excluded
and disclosed. No rates depend on local terminal-history retention. Stage waiting alone is never a stall or an ETA.

Roll out compatible Vault/Sage endpoints before the coordinator, preserve worker pins and accepted artifacts, verify
exact production reader paths and the existing bulk run, and keep source/worker safeguard reductions in place.

## Manual admission pause

Only a running bulk window can accept an owner pause. Persist the approval receipt and ownerPaused flag before closing dispatch. Preserve in-flight title tasks. A duplicate decision returns its receipt. Reject a continuation until the closing dispatcher exits. The UI gates pause on supportsAdmissionPause during staged deployment.

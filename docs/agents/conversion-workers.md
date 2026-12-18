# Multiple WebP workers

Warden computes admission read latency in `arrayMetricsSampler.mjs`. On Unraid slots 0 and 29, only sparse
post-check reads can be excluded. Unknown resync state keeps both parity disks in the maximum. All devices
always contribute error, write, queue, busy and throughput measurements.

Worker-only stewards may also run a public embedding worker. Keep its token separate from conversion credentials.
GPU measurements are consumed by Sage after host verification and stripped from the Vault conversion sample.
Admit a new game-server host at one WebP lane within the pool limit. Require a healthy trial and explicit owner
approval before adding another. An AI pause must never pause conversion jobs.

Raven on the canonical-storage host owns downloads, deterministic chapter specs, archive reuse, validation and atomic
publication. Sage brokers all worker traffic; Vault owns transactional leases and epoch fences. Workers convert only
leased chapter input in disposable scratch. Warden owns placement and resource limits. No worker mounts canonical
storage, receives provider/coordinator credentials, publishes a catalogue, or falls back to local storage-host encoding.

Keep the legacy `scriptarr-raven-worker` identity stable. Additional topology services use
`scriptarr-raven-worker-<name>` on separate remote hosts, with host id as durable worker id. All Wardens that build the
full plan require the corresponding private `SCRIPTARR_RAVEN_WORKERS` entries. A worker-only steward receives only its
own entry and control/TLS configuration. Global capacity is 1–8, per-worker capacity is 1–4, and assigned total cannot
exceed eight. Preserve exact claim replay when limits shrink; outstanding leases survive a restart or reduced capacity.

Managed capacity (`SCRIPTARR_RAVEN_WEBP_MANAGED_CAPACITY=true`) separates Warden's configured resource ceiling
from Vault's durable admission policy. The primary publishes its full plan through Sage under revision/request-id
fences. A managed broker with no plan admits nothing; existing leases remain renewable. Heartbeats report actual
process lanes and never clear drains, guards or owner intent. Status GETs do not initialize or reconcile policy.

Warden acquires a durable maintenance drain before replacing a worker. Claims stop transactionally, while existing
leases, uploads and publication finish. Replacement waits for no live running/result-ready/publishing work. A
20-minute timeout retains the worker and drain. Restart recovers only the same target fingerprint, then clears that
drain after the new instance passes its real self-test and reports the intended lane count. Owner drains are never
automatically cleared. Preserve canonical hashes, ready revisions, title affinity and the existing bulk execution.

When multiple workers are configured, `raven_conversion_title_workers` keeps every title on one worker. Existing
chapter records seed the original assignment; new titles choose the next worker able to claim within its lane limit.
Workers may own several titles, but chapter gaps, sleep and lease expiry never move a title automatically. An explicit
coordinator/Warden handoff uses expected-worker and request-id fences and rejects live leases or publishing chapters.
The handoff retains history and affects only remaining work. There is no reader-facing mutation route.

Sage maps each named credential to the worker role and a fixed worker id, rejecting mismatched body/query identities
before reaching storage or binary transport. Vault rechecks assignment and both limits inside the existing global
pool transaction. Pool status includes per-worker capacity, active counts, readiness and content-free live progress.
An optional desktop being unavailable must not fail core platform health when another healthy worker is available.
The dedicated verified-TLS listener permits worker protocol routes plus Warden-only generic update-job storage routes.
Worker tokens cannot access the latter. Do not expose settings or weaken TLS to make the desktop connect.

Scratch may use a dedicated Docker named volume; reconciliation compares volume name/type as well as bind mounts and
read-only CA flags. Restrict Windows Warden control to the primary host using mTLS and a host firewall rule. Persist
exact worker-IP allowances in the core boot policy. Never grant a worker the Docker socket or GPU/provider/VPN flags.

Measure queue wait, preparation, encoding, decode validation, packaging, transfers and publication separately. Worker
stage durations are monotonic per-lease diagnostics outside immutable job/profile hashes. Timings alone must never
advance meaningful-progress clocks or hide a stalled page. Keep q85/m4, exact segmentation, thumbnails and decode
checks unchanged. Benchmark using read-only CBZ inputs in isolation, then a bounded live canary. Test PC sleep,
duplicate/concurrent claims, quota rollback, stale epochs, cancellation, partial uploads and lost responses. Preserve
source archives and valid reader revisions; do not reset the bulk run to deploy worker capacity.


Admission controls, drain ownership, request receipts and telemetry live in dedicated conversion control records under
the same pool transaction lock as claims. Publication metrics are inserted in the chapter completion transaction,
keyed by job and epoch; retries cannot inflate counts. A time-indexed 30-minute projection avoids scanning terminal
history. Best-effort post-accept timings retain exact worker/epoch/token proof and cannot change leases, meaningful
progress, completion times or chapter state. Absent timing measurements remain absent. Transient transfer retries
reuse immutable inputs/artifacts within the existing lease; permanent TLS and filesystem errors do not retry.

Managed safety caps are applied to brokered runtime reads without overwriting owner settings. Sage's lifecycle
loop evaluates pressure and retries live Raven refreshes independently of status GETs. UI actions pass only an
allowlisted owner payload. Maintenance resumes require the replacement instance; browser actions cannot fabricate
maintenance targets. Never clear a guard or owner drain from a worker heartbeat or settings reconciliation.

Start Warden host telemetry before foreground maintenance waits so draining a long chapter does not itself create
a missing-host incident. The first Linux CPU snapshot establishes a baseline and must not be reported as zero load.
Default metric roles cover the storage host and actual conversion placements only. Honor the configured Sage port
when no explicit broker origin is supplied. Keep the previous validated admission limits when certifying a higher
setting so later pressure at that setting can still reduce admissions. Each new guard incident has its own timestamp.
Retain the initial bounded baseline too. Host-specific pressure must choose a validated fallback that lowers the
affected worker, rather than only undoing another worker's increase.

`arrayMetricsSampler` reads Unraid physical-device deltas without issuing I/O benchmarks or changing parity.
Counter resets, missing devices, unsupported layouts and gaps over 90 seconds omit actual-array metrics rather than
manufacturing zeros. Only the storage host may submit the complete numeric array field set. A complete five-minute
array window supersedes CPU I/O wait for storage pressure; absent coverage retains the old fallback. Worst-device
interval-average read/write waits and weighted queue depth govern pressure, not physical throughput or busy percentage
alone. Existing CPU, memory, reader, acknowledgement, rollback and validation fences remain unchanged.

Control request receipts have a dedicated durable table and no lifetime count cap; retained legacy receipts still replay.
Storage and every assigned worker must have telemetry responsibility, including when deployment overrides are empty.
Global-only admission increases recheck every required process. Per-worker reconciliation and forced updates share one
serialized inspection/replacement/publication window. Maintenance records the old Docker ID so same-tag pre-delete
crashes recreate the old container while post-create recovery retains the replacement. Reader deadlines include 502
and interrupted streams with explicit upstream timeout evidence; ordinary client disconnects do not count. Failed
authoritative download settings reads retain the applied limits and return a retryable refresh failure.

Bulk retry verification reads the exact durable title task through the broker. It does not reload the full task
history for each retry; ownership, execution receipts, cancellation and checkpoint fences remain authoritative.

Worker-only stewards have restricted service descriptors. Scope their role overrides to the local desktop rather
than copying another worker's override into that restricted plan. Only the primary publishes the complete cluster
role map; reducing a local override never removes a host from the durable cluster safety policy.

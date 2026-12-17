# Vault

Vault is Scriptarr's shared auth, cache, and state broker over MySQL.

Distributed conversion enforces a global limit of one through eight active chapters and independent per-worker limits.
Reducing capacity does not cancel accepted leases or remove finished reader pages. Worker readiness, active jobs and
content-free conversion timings are available through the existing authenticated administration path.
Storage safety uses sustained array latency and queue depth when complete physical-device measurements are available.
Missing measurements retain the CPU I/O-wait fallback. A reduction remains latched until the existing healthy-window
and owner-acknowledgement requirements pass; active chapters and completed files are preserved.
Each title stays assigned to one worker across chapter gaps, restarts and worker sleep. Workers can handle several
titles within their lane limit. Existing conversions retain their worker; an unavailable assigned worker makes that
title wait, while other workers can continue. Reassignment requires an explicit, fenced administration operation.

Vault is the only first-party service allowed to touch the shared MySQL database directly. It keeps a cache-first
shared read layer in front of hot state and now stores durable generic jobs and job tasks for long-running work such
as managed-service updates and Raven pipeline activity.
For retained databases with the legacy required `raven_titles.cataloged_at` column, startup supplies a missing
precision-matched timestamp default. Existing timestamps, custom defaults, column constraints and indexes remain
intact. Fresh databases keep the current schema without adding that legacy column.
Vault now also persists reusable permission groups, user-group assignments, and the shared durable event log that
powers `/admin/users`, `/admin/requests`, and `/admin/system/events`. The bootstrap owner stays protected, while every
other user's admin access is derived from one or more permission groups plus a required default onboarding group for
new or returning Discord sign-ins. The seeded default is `Member-AI`, which includes `use_noona_chat`; `Member` stays
available as the no-AI opt-out group, and Vault performs a one-time repair that moves old default-only `Member` users
to `Member-AI` without reapplying that move after an admin later removes chat access.
Session reads stay on the fast path: Vault looks up the requested token, checks its TTL, and leaves expired-row cleanup
to startup and periodic pruning. MySQL stores keep session and role indexes for auth/bootstrap lookups.
For external MySQL deployments, Vault keeps the shared pool warm with a guarded low-frequency health probe and logs
slow `health` or service settings reads without exposing setting values. The keepalive never overlaps itself, so a
stalled cold connection cannot pile up duplicate probes.
Vault now also persists title-level and chapter-level read state for Moon's bookshelf and completion logic. Progress
rows still track the current reading position, while the read-state model determines whether a title is active on the
bookshelf or fully completed.
Vault also carries Raven ingest state in the catalog: title aggregate status and counts, plus chapter `ingestStatus`,
`ingestRevision`, `ingestedPageCount`, `ingestedAt`, redacted `ingestError`, and manifest path. Compact reader targets
only consider chapters whose ingest status is ready. Raven's AVIF hot path uses Vault's service-only single-chapter
upsert route for per-chapter progress, so a large title no longer rewrites all sibling chapter rows on each checkpoint.
Title summaries retain reader-ready chapter counts and preparation status using the same chapter state as full title
reads. A summary request does not change downloaded content or chapter checkpoints and does not return full manifests.
Raven download-task heartbeats keep the caller-provided UTC `updatedAt` timestamp so Moon's live queue can distinguish
fresh active work from genuinely stale tasks even when the MySQL server timezone differs from UTC.
When Sage resets a title unread, Vault deletes that user's `media_title_state`, `media_chapter_reads`, and
`media_progress` rows for the title instead of leaving a started unread title on the bookshelf.
Vault now also persists first-class API key records for Moon and Sage. It stores hashed key material plus metadata for
system keys, user-owned keys, permission-group assignment, last-used timestamps, and revocation state; plaintext API
keys are never stored.
Vault also exposes a service-only database explorer contract for Sage. It reports overview and table data through an
allowlisted, paginated, redacted path and never accepts arbitrary SQL from browser flows. The first write path is
limited to validated JSON rows in `settings`; users, sessions, secrets, permission groups, API keys, and durable
events remain read-only through the explorer.
Its content reset path is content-only, not a factory reset: requests, work locks, progress, read state, follows,
reader bookmarks, Raven catalog rows, Raven tasks, and Raven-owned jobs are cleared, while users, permission groups,
API keys, sessions, settings, secrets, and durable events remain intact.
Vault also exposes the service-only `GET /api/service/raven/title-cards` projection for Moon shelves. It reads from
`raven_titles` only, supports query, type, letter, cursor, page-size, sort, and exact `ids` filters, preserves exact-id
ordering for activity hydration, and keeps chapter arrays plus Raven filesystem roots out of card payloads. The
projection deduplicates by library type plus normalized title before counts, sorting, letters, and pagination so Moon
does not show stale duplicate catalog rows while cleanup is rolling out.
Vault stores `catalog_key` on Raven titles and a `raven_title_aliases` map for retired duplicate ids. Exact-id card
lookups, title summaries, chapter pages, reader targets, and metadata-match reads resolve aliases to the canonical title.
An existing title ID takes precedence over a retained alias or another title's matching display name. Distinct catalogued
source editions retain their IDs; retired aliases whose original title row is absent continue to redirect.
The service-only duplicate preview and merge endpoints are intended for Sage/Warden maintenance only; merges write an
audit setting after moving chapters, metadata, read/progress state, follows, and bookmarks to the canonical title.
Large catalog cleanups can pass a `limit` so Vault previews title rows cheaply and hydrates chapter rows only for the
duplicate groups being merged in that batch.

It also stores the Raven VPN settings, Raven metadata provider configuration, Oracle provider state, Portal Discord
workflow settings including release notification channel id, and Oracle secrets used by the rest of the stack. Moon
branding, uploaded WebP logo variants, release/downloadall notification acknowledgments, downloadall reaction prompt
state, and admin toast preferences are normal Vault settings and survive content reset with other settings.

Chapter conversion has a separate transactional store under the Sage-only `/api/service/raven-ingest` routes.
Deterministic `raven_webp_<sha256>` identities bind the title, chapter, source archive SHA256, and fixed WebP profile.
New conversions also bind the exact source-page order, so a corrected ordering creates distinct output while existing
conversion jobs and history retain their original identities.
MySQL serializes claims through one InnoDB pool-row lock. Warden owns the global capacity of one (default) or two
encoding leases, each lasting 120 seconds with 20-second renewals. Capacity changes preserve existing leases and
completed conversion identities. Claims retain durable replay receipts and hashed lease secrets; reassignment increments
the epoch and rejects stale uploads, heartbeats, failures, and publication. Fresh interactive work precedes bulk work,
which precedes migration. Joining fresh work can promote a queued migration without changing its content identity.
Validated results release the encoding slot and remain recoverable until the coordinator atomically commits the final
chapter and job completion. Generic job upserts are not substitutes for these fenced operations.
Each create also receives a server-issued `spec.coordinatorGeneration`, separate from the immutable content identity.
It survives worker claims and lease reassignments, and rotates on queued priority/ownership promotion or explicit retry.
Coordinators cancel with the generation captured for their own execution, so a queued-to-claimed race can stop its
worker while a delayed old cancellation cannot stop a newer approved retry. Exact create/retry replays retain the token;
legacy explicit epoch cancellation remains supported.

Existing AVIF chapters remain readable. WebP chapter checkpoints additionally retain `sourcePageCount`,
`expectedSegmentCount`, `ingestedSegmentCount`, and `segmentsReady`; logical page counts never count physical tiles.
Partial or legacy WebP output without a complete segment checkpoint is not reader-ready. Metadata-only updates preserve
omitted segment fields in both memory and MySQL, and publication invalidates cached catalogue and reader projections.
The fixed WebP profiles retain distinct identities for segmentation versions 1 and 2, so newer area-bounded tiles do
not overwrite earlier output. A completed artifact can repair a failed chapter through the same fenced completion
operation. Repair compares the exact current chapter snapshot, restores only readiness, preserves current metadata and
quality evidence, and retains the original completion receipt. Repeated replies are safe; superseded content is rejected.
Repair also retains the original catalog ingestion time when the database stores it with whole-second precision.

Selected-run cleanup uses the separate `content-reset/preview`, `begin`, `apply`, and `finish` conversion routes.
Preview records exactly the selected durable plans and owned tasks, deduplicates canonical IDs, and retains the original
filesystem inventory for crash recovery. A canonical title requires a persisted task/append reference or an exact
selected source URL and library type; metadata aliases or similar names cannot expand deletion scope. Ambiguous source
ownership fails closed. Begin requires the original run to be cancelled and fences canonical IDs and retired aliases.
Apply requires Raven's exact quiescent filesystem-removal proof. It clears only scoped chapters, roots and content
readiness/counters, retaining title/alias identities, metadata, covers, publication status, all user reading state,
requests, jobs, download-task history, settings and credentials. Finish releases the fence. Replaying a finished apply
never clears fresh content again. This scoped workflow does not call the older global content-reset operation.

The full content reset also clears retired title aliases, conversion jobs and claims, scoped content fences and
Discord bulk-download delivery/approval records. It preserves accounts, permissions, sessions, API keys, settings,
secrets, worker registrations and unrelated AI, trivia and update jobs. Stop content writers and remove reviewed
reader pages and conversion artifacts during full storage cleanup; the database reset alone does not remove files.

Database acquisition and operations have bounded deadlines. Uncertain timed-out writes retire their connection and return a recoverable availability error. Health returns 503 when the database cannot respond. Conversion rebuilds preserve previous publication receipts and require the exact owning epoch, generation and artifact identity.
Recoverable database conflicts keep their transaction available for conflict resolution. User-list hydration is bounded to avoid exhausting the connection queue. Rebuilt conversions may retain a previously accepted immutable reader publication; completion stores its verified identity separately from the new execution.
Accepted publication evidence also survives cancellation and retry for interrupted older jobs. Reconstruction of changed saved metadata requires the completed publication's fenced receipt; unknown artifacts remain rejected.

## Discord state recovery

Reader onboarding and trivia keep durable revisioned state. Concurrent game decisions use transactional revision checks, preserving one winner and score per round. Lifetime and current-period scores survive recent-history retention. Deploy Vault before enabling updated Discord workflows in Sage and Portal.

## Library availability

Library pages use compact title projections and calculate chapter readiness only for the requested page and duplicate candidates. Concurrent identical reads share one lookup, while successful writes invalidate affected cached reads. Existing chapter and reader-readiness checks remain authoritative.

### Session and workload reliability

Concurrent session checks share pending reads while retaining session expiry, logout, and permission-change invalidation. Slow database operations and failed HTTP requests produce redacted timing diagnostics so administrators can distinguish database delays from connection failures.

Download checkpoint comparisons use exact task lookups. Full history remains available for recovery; task writes invalidate both scoped reads and history caches.

Reading activity can be reset independently of library content. The dedicated owner workflow retains follows,
saved titles, notification delivery, accounts, catalogue data and download history. Old browser writes are rejected
after the reset instead of restoring previous progress. Owned download checkpoints commit their task and job
projections together; interrupted acknowledgements can be retried without duplicating accepted work.

## Reader updates

Vault preserves reader request participation and independent seen-update checkpoints. Only complete, readable chapter publications enter the update ledger; rebuilding pages does not create another update. Initial installation baselines existing chapters without replaying historical notifications. Request tracking and update acknowledgements preserve reading history, follows, saved titles, notification receipts, and downloaded content.


### Conversion capacity safeguards

Admin **Ingest** shows configured and admitted lanes, current workers, host resource counters, drain state and the
last 30 minutes of published reader pages. The owner can drain/resume admissions without cancelling active chapters.
Workers support 1–4 lanes each, with a shared ceiling of eight. Increasing limits requires a ready worker process
and fresh host telemetry. A safety reduction retains work and lowers new admissions to the last validated limits;
acknowledging it requires ten healthy minutes and does not automatically raise capacity. Higher capacity cannot be
marked healthy until thirty observed minutes have passed. Download limits remain independent (eight total, up to
four per type), and existing archives, reader pages, title assignments and quality settings are preserved.

Bulk source downloads and whole-title WebP conversion use separate queues. Downloads release their slot only after the full title’s archives and catalogue are verified. Types share source slots fairly; conversion keeps each title on one worker, one chapter at a time. A twelve-title waiting buffer bounds new downloads. Pressure safeguards reduce new admissions while accepted work and completed media remain intact. The queue shows each stage separately, and admin ingest reports durable six-hour and daily completed-title rates. Higher limits require owner approval after the healthy window.

Discord announcement checkpoints, staff decisions and message receipts use revision checks so simultaneous workers cannot overwrite each other.

### Community records

Rule receipts, grace eligibility, moderation decisions, appeal locks and delivery receipts survive restarts. Preserve them alongside accounts and request history.

## Reading activity

Activity counts chapters currently marked read. Marking a chapter unread removes it from those counts. The history shows up to 20 entries per page. Changing the time range leaves progress, bookmarks and follows untouched.

## Request progress

The request gallery reads chapter progress and milestone dates from saved tasks. Existing histories and reader preferences are preserved.

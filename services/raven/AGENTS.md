# Raven Agent Guide

Read this before editing `services/raven`.

## Role

Raven is Scriptarr's Java download, library, metadata, and VPN-aware download engine.

## Hard Rules

- Keep Raven Java-first.
- Keep Raven on the Spring Boot and Java 24 path.
- Organize downloader, library, metadata, and provider responsibilities into clear modules.
- Raven replaces Komf; do not add Komf or Kavita coupling back in.
- Keep Raven's durable catalog, download task state, and generic async jobs behind Sage-brokered Vault storage instead
  of reintroducing local-only or Komf-owned storage.
- Keep Raven on Sage's internal broker routes for first-party shared state. Raven should not call Vault directly.
- Keep Raven's dynamic library type labels and managed storage lifecycle intact: active work belongs under
  `downloading/<type>/...`, canonical CBZ archives under `downloaded/<type>/...`, and derived reader pages under
  `ingested/<type>/<titleId>/<chapterId>/...`.
- Keep download intake metadata-first and provider-based. Metadata providers should resolve first, then enabled
  download-provider implementations should match aliases and produce the concrete queue target.
- New download sources should land as discrete provider implementations under Raven's provider registry instead of
  bloating one generic scraper.
- Keep chapter/page naming configurable only through the Sage-backed `raven.naming` setting. Title-folder naming stays
  Raven-owned and compatible with rescans unless product requirements explicitly expand that contract.
- Keep VPN-backed downloads fail-closed when Raven VPN is enabled and Raven cannot safely confirm or establish the tunnel.
- Raven download tasks must not hit `100%` until file promotion, brokered catalog persistence, and reader ingest all
  succeed. If persistence or ingest fails, fail the task with the real error instead of leaving it hanging at `90%`.
- `/downloadall` must skip only verified complete local chapter sets, append missing/new chapters regardless of source
  publication status, reject invalid provider URLs, and persist discovery/title plans before owned enqueue. Incomplete browse
  results and unresolved owned work must pause with durable task/plan identities; never silently mark them completed
  or remove failed work to advance a run. Each explicit approval gives unresolved titles three attempts, while
  cumulative attempts and completed outcomes survive restarts and local terminal-history pruning.
- Owned retries must persist their attempt identity and cumulative/current-approval counters before dispatch. Reconcile
  those durable child counters before allocating another retry; replays must not execute a terminal attempt again,
  and an accepted queued attempt must reattach a missing local executor without spending another allowance.
- Bulk status reads must be pure. Lifecycle recovery runs after the complete downloader restore barrier and every
  30 seconds; only running runs or queued runs with persisted `startRequested: true` may recover automatically.
  Deliberately unstarted, legacy queued, paused, and cancelled runs must not start from monitoring.
- The same restore-gated lifecycle pass may persist quiescent failed bulk tasks left dirty by broker outages, even
  when their parent is paused or cancelled. Preserve ownership, frozen request, execution identity, attempt receipts
  and files; never enqueue work, override newer durable attempts/terminal state, or discard unpersisted failures
  through local history pruning. Clear persistence errors only after every strict checkpoint write acknowledges.
- Bulk creation `requestId` is optional for legacy callers and bounded to 200 printable characters. Keyed creation
  uses a deterministic run identity and canonical owner/filter fingerprint; conflicting reuse returns HTTP 409.
  Repair absent deterministic batch rows without overwriting existing progress.
- Bulk `approvalId` is a state-window token. Tokened continue/cancel consumes it durably before scheduling, rotates
  the current state token, and retains a compact accepted receipt. Same-action retries return that original receipt;
  unknown stale or opposite decisions return HTTP 409. GET retains full batches; tokened action POSTs return compact
  stable status receipts. Keep legacy explicit internal action overloads compatible.
- Never expire a queued title merely because it has waited a long time. Active-stall detection uses actual work
  progress and respects encoder wait. Keep title downloads below 100% until their planned chapter set, canonical
  archives, catalog state, and complete reader manifests have been verified; an existing title row is not completion evidence.
- Page-level source damage should become catalog quality data, not a whole-title dead end: refresh page lists after
  image 404s, generate Scriptarr missing-page placeholders when needed, and mark partial, missing-content, or
  bad-source quality states deterministically.
- Reader serving supports existing AVIF and new WebP manifests. Do not extract CBZ pages on demand. New WebP revisions
  are content-addressed and immutable; preserve logical source-page counts while serving every exact two-dimensional
  segment. Full-first-page thumbnails are separate variants, never a cropped first segment.
- `ingest-worker` branches before Spring bootstrap and cannot instantiate providers, VPN, downloader, recovery, or
  catalog writers. It uses verified Sage TLS, scratch only, real WebP encode/decode readiness, q85/m4, two threads,
  one page per chapter and one or two durable pool leases matching Warden's bounded chapter concurrency. Independent
  lanes must not interrupt one another. The coordinator waits without local encode fallback.
- Conversion claims and progress use Sage/Vault leases and epochs; publication checkpoints the chapter atomically
  with completion. Cancel uses the captured server coordinatorGeneration, so an older waiter cannot cancel a newer
  retry. Accept exact immutable artifact replay, reject changed hashes, bound actual streamed/extracted bytes, and
  never mark complete until all source pages, segments and whole-page thumbnail validate.
- Whole-library migration defaults disabled, persists explicit start/pause/resume/retry intent, and yields its title
  lock after each chapter. Fresh interactive/bulk work outranks migration. Preserve valid old-format reader state on
  migration failure and reconcile uncertain completion responses before writing older snapshots.
- Remote WebP migration must enumerate the complete raw canonical catalog, independently of compact-card deduplication
  and paging. Failed or malformed census/reload data must fail preparation rather than silently complete partial work.
- Scoped cleanup requires durable plan scope plus an immutable reviewed filesystem inventory, a restart-restored
  maintenance fence and actual thread/process quiescence. Replay permits only missing reviewed entries, never new or
  changed files. Retain title/alias identities, metadata, covers, follows, progress and all run/task/job history.
- Bulk metadata must match full original/provider-declared source labels and edition evidence, never matchedQuery
  alone. Retained empty placeholders must revalidate. Distinct source identities cannot concurrently write a shared
  metadata/canonical/folder scope; conflicts stay durable and need operator resolution.
- AVIF encoder policy is `auto`, strict `nvenc`, or `cpu`. CPU mode must work without NVIDIA devices; automatic
  selection tests real encoding and stays fixed until restart. Preserve usable ready chapters when changing backends.
- Manual CBZ import is separate from AVIF ingest. `/v1/imports` should copy approved Raven-visible CBZs into the
  canonical downloaded tree and queue ingest; `/v1/ingest` owns backlog, retry, hardware state, and manifest generation.
- Startup recovery should reconcile finished `downloaded/<type>/...` archives back into the catalog and collapse
  duplicate restorable tasks for the same logical request or title, but it must run after Raven exposes health so a
  large catalog or slow broker write cannot keep the container unhealthy.
- Old Noona Raven and Komf code are reference material only. Port behavior intentionally, but do not restore Selenium
  or browser-driven scraping.
- Manual metadata overrides are admin-visible contracts and should stay documented. Source-backed fallback requires an exact complete source identity and explicit non-adult classification. Reuse only source-bound verified metadata; never fabricate edition aliases or use finder queries as evidence. Metadata rechecks preserve prior decisions and accepted work, remain paused, and must reconcile durable intents without enqueueing from GET.
- Preserve saved cover URLs through both canonical-ingest and already-ready completion recovery, independently of
  metadata-provider availability. Fill only missing catalog artwork with title-summary writes; never replace chapter
  rows or ready pages for a cover repair. Append plans retain browsed art only after existing selected cover sources.
- A blank-cover title checkpoint must check the exact compact catalog identity under `upsertTitle`'s class lock and
  preserve newly retained art. Treat successful empty pages as genuine absence; transport or malformed lookup results
  must suppress the write. Validate the returned card against Vault's canonical `filters.ids` alias scope. Explicit
  nonblank artwork updates keep their existing behavior.
- Keep full JavaDoc on Raven main and test Java sources. `gradlew check` is the expected enforcement path.

## Coding Map

- Public Raven endpoints live in `src/main/java/com/scriptarr/raven/api/RavenController.java`; keep controllers thin
  and move behavior into downloader, library, settings, metadata, or VPN services.
- Download queue, active title concurrency, retry behavior, and `/downloadall` orchestration live under
  `downloader`. Durable task and bulk-run state must stay Sage/Vault-backed through `settings/RavenBrokerClient`.
- Catalog projection, file promotion, archive naming, AVIF ingest, quality markers, and startup recovery live under
  `library`. Keep in-progress files under `downloading/<type>/...`, canonical CBZs under `downloaded/<type>/...`, and
  derived AVIF pages under `ingested/<type>/<titleId>/<chapterId>/...`.
- Runtime settings are read through `settings/RavenSettingsService`; apply live reloads where possible without
  cancelling active titles, and let Moon/Sage surface saved-but-not-live warnings when reload fails.
- VPN behavior lives under `vpn` and should fail closed whenever VPN is enabled but tunnel setup or verification is
  unsafe.
- Prove Raven changes with `npm run test:raven`; add focused Java tests near the changed package.

- Owner-approved source-failure holds may let other approved same-letter titles continue. Preserve failed records, exact execution fences and files; never treat holds as completion or policy skips. Pause after healthy work drains and do not advance later letters. Infrastructure failures cannot be deferred.

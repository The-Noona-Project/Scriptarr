# Sage AI Notes

## Reader display text

Reader source privacy applies readerChapterLabel and readerSynopsis helpers only at the reader/public JSON boundary.
Chapter display names use the saved number and real subtitle; timestamp removal is anchored to a recognizable ISO
Last Read trailer. Preserve zero, fractional chapters, specials, volume labels, and conflicting source-number evidence.
Do not rewrite Vault records, chapter IDs, archive names, or actual readAt/progress fields. Admin/internal payloads
retain their original metadata. Synopsis cleanup removes explicit link-directory appendices, preserves prose wording,
and remains plain text rather than trusting source HTML. Public response shapes stay unchanged.

- Authentication middleware must return the result of its continuation. Moon wrappers pass async callbacks;
  dropping that promise turns a recoverable downstream timeout into an unhandled rejection and interrupts downloads.

- `readerSourcePrivacy.mjs` filters outbound reader/public/compatibility JSON only. Internal and admin responses retain
  source evidence behind their existing auth. Do not mutate stored targets or filter inbound intake selections.
  Nested external navigation URLs and URL-bearing work identities are omitted; artwork and first-party links remain.
  `hasDownloadSelection` preserves request status semantics without exposing `selectedDownload.titleUrl`.
  `metadataSourceLinks.mjs` retains the latest 5,000 exact provider/edition search URLs in a Sage-owned Vault setting;
  restore these before intake so a later provider-detail outage does not depend on a browser-held source URL.
  Reader synopsis projections also strip embedded external link destinations; never rewrite stored summaries or user notes.

- `readerEngagement.mjs` owns follows, Saved for later, reaction inputs and canonical chapter-ready follow outboxes.
  Share its per-Vault instance across route registrars. `reader-follow` jobs are authoritative; `moon.following.<uid>`
  remains the compatibility projection. Baseline ready IDs on subscribe/migration; freeze a pending chapter set before
  materializing `reader-follow-delivery` jobs. Retain every terminal receipt, independent of task history and feeds.
  Unfollow changes the generation. Never reopen ambiguous/accepted sends on follow; only a definite DM rejection can
  be rearmed by explicit follow. These generic job gates assume the supported single Sage runtime, not distributed CAS.
- Durable follow mutations remain authoritative when reader controls are disabled. The permanent engagement-control
  marker prevents reverting to legacy task DMs after activation. Bind subscriptions to the account's creation time,
  recheck account existence at delivery, and reserve capacity for sendable work while rotating ambiguous reconciliation.
- Reader mutation lock order is user then delivery. Use that order for explicit rearm and acknowledgement; claim and
  receipt operations need only the delivery lock. Every mutation advances intent, including web actions without IDs.
  DM Unfollow resolves its durable notification ID server-side and binds actor plus subscription generation.
- `reader-action` receipts bind request IDs to user/title/action; stale incomplete requests cannot overwrite later
  intent. Release-message reverse indexes bind reactions to accepted messages. Removing a reaction never reverses a
  reader decision. `moon.savedTitles.<uid>` is separate from progress, bookmarks and subscriptions.
- `notificationRoleRoutes.mjs` journals managed panel/role setup before its settings projection and records stable
  self-role decisions. Repair only managed setup fields; preserve current command gates and reader-actions settings.
  Admin reconciliation requires `discord.write` and stays Moon -> Sage -> Portal -> Discord.

- Preserve optional `titleLimit` through Portal creation, Raven filters, and notification snapshots. Retain selected
  and deferred-by-limit counters without folding them into policy skips or failure counts. Vault generic jobs hold the durable selection.

- Cover cards and title summaries always advertise the lazy Moon cover-cache URL. Only an authenticated artwork
  request hydrates the title's chapters. `libraryCoverSource.mjs` selects page zero of the numerically earliest ready
  AVIF chapter with complete pages and emits a same-title Sage reader path; Moon must proxy that path with the current
  user's credentials. Missing covers and failed upstream artwork may use it without mutating catalog or read state.

- Sage is the Moon-facing broker for auth, first-admin bootstrap, request moderation, status aggregation, and browser-safe
  orchestration.
- Keep Moon -> Sage -> internal services intact.
- Keep first-party service-to-service HTTP behind Sage's internal broker routes instead of allowing Portal, Oracle,
  Raven, or Warden to reach across the stack directly.
- Keep request intake centralized in Sage. Search should broker to Raven's intake search, requester flows should
  persist the selected metadata first, and moderation should queue the exact saved Raven target instead of rerunning a
  fuzzy search at approval time.
- Keep duplicate enforcement aligned with Vault's durable request work key so Moon, Discord, admin add-title, and the
  public API all reject the same concrete target even under concurrent submits.
- Moon and Portal now need explicit request-flow steps from Sage: metadata search, final requester creation, note
  edits, cancellation, admin-only download-option lookup, and admin overrides. Do not collapse that back into one
  opaque fuzzy endpoint.
- Keep duplicate blockers hidden-row only. Sage should attach duplicate users to the request waitlist in request
  details instead of creating a second visible record, and Portal should notify those users when the title is ready.
- `unavailable` requests are first-class Sage records. Keep the background 4-hour recheck loop, `sourceFoundAt` plus
  `sourceFoundOptions` detail fields, and the automatic 90-day expiry flow in sync with Portal's request DMs.
- Sage now brokers group-based admin access too. Keep canonical route-family grants in session payloads, preserve the
  temporary derived legacy permission array for compatibility, and use reusable permission groups instead of reviving
  direct role or flat-permission mutation flows for non-owner users.
- The admin access model includes a `database` domain. Owners may bypass it, but non-owner admins need explicit
  database grants before Sage should serve DB explorer payloads or settings-table edits.
- Sage now also brokers Moon's durable title/chapter read-state, reader preference, and tag-preference actions. Keep
  the user-facing Moon routes browser-safe, write durable read/progress state through Vault, and rebuild
  home/title/reader payloads from explicit tag preferences plus inferred taste from read history, follows, and the
  active bookshelf.
- Sage also brokers reader telemetry from Moon. `/api/moon-v3/user/reader/telemetry` should persist only redacted slow,
  retry, or caught-buffer summaries as `reader` events; do not store raw image URLs, query strings, tokens, paths, page
  payloads, or full browser traces.
- User title pages now have a split broker contract. Keep the legacy full
  `/api/moon-v3/user/title/:titleId` route for compatibility, but new Moon UI should call
  `/summary` for hero/action data, `/chapters?cursor=&pageSize=&sort=&filter=&q=` for paged chapter rows with read
  state, and `/requests` only after the Requests tab opens. Summary and chapter routes should be Vault-backed instead
  of loading Raven's full title payload, and compact mutation responses (`view=compact` or `response=compact`) must
  return refreshed summary fields without `title.chapters`.
- `POST /api/moon-v3/user/title/:titleId/unread` is a reset-off-shelf action. It must clear title read state, chapter
  reads, title progress, and title bookmarks while preserving follows.
- `POST /api/moon-v3/user/title/:titleId/chapters/bulk-read-state` supports `read`, `unread`, and `reset`. Keep
  individual unread non-destructive; selected reset is the bookmark/progress-clearing action.
- Keep `/api/moon-v3/user/profile` as the dedicated aggregate payload for Moon's tabbed `/profile` route. That
  response should stay focused on trusted identity, bookshelf/completion stats, request counts, and recent activity
  instead of forcing the browser to stitch several unrelated APIs together.
- Home and profile activity cards should use Raven's compact exact-id card projection through Sage rather than
  fanning out into full title reads. Preserve the order requested by Moon when brokering `view=card&ids=...`.
- For browse/library/home cards, Sage should merge the bounded Vault reader-target projection into each compact title.
  The target should expose only the chapter id/type metadata Moon needs to build reader URLs, and should prefer saved
  progress, then next unread, then first readable chapter.
- Broker Moon's sanitized Discord auth `returnTo` path through OAuth `state`, and let Moon's callback relay enforce
  the final fallback to `/` when the remembered route is invalid or the signed-in user cannot access it.
- Keep the Discord callback phases explicit and bounded: `discord-token`, `discord-user`, `vault-user`,
  `vault-session`, `vault-profile-update`, and `auth-event`. Use the Sage Vault client timeout options for auth
  reads/writes, keep one bootstrap-status read in the callback path, log per-phase timing plus redacted `vault-user`
  substeps, retry transient Vault auth reads, return user-safe phase errors, and never let auth-event or profile-refresh
  persistence failure reject a session that Vault already created. Existing users should create sessions from the
  already-loaded Vault user and refresh Discord username/avatar through Vault's profile-only route in fail-soft
  background work; first-owner claim and brand-new auto-provision still block until durable user state exists. Store
  `session:<hash>` event target ids, not raw session tokens.
- Moon's root-only content reset is Sage-owned orchestration. Keep the preview plus execute flow brokered, require the
  explicit confirmation string, append `content-reset-started` and `content-reset-completed` events, clear Vault's
  content-side state first, then trigger Raven's managed storage reset.
- `/api/moon-v3/admin/activity/queue` now feeds Moon's live queue board. Keep that payload grouped into `running`,
  `queued`, and `needsAttention` sections, and keep the cancel, retry, remove, priority, and move routes as Moon-safe
  wrappers around Raven task-control operations.
- Sage owns the Moon-safe split between manual import and AVIF ingest: `/api/moon-v3/admin/import` forwards CBZ import
  payloads to Raven `/v1/imports`, while `/api/moon-v3/admin/ingest` reads the ingest backlog and retries
  `/v1/ingest/:titleId/retry`. The admin ingest `retry-all` action should proxy Raven's clean-restart flow and create
  or reuse `/v1/ingest/runs` jobs per affected library type instead of issuing one retry request per title from the
  browser. Clean restart is ingest-only and must not delete catalog rows, CBZ archives, requests, or user state.
- Keep durable `raven-library-ingest` run summaries bounded. Admin ingest and queue payloads may expose active or
  recent run summaries, but must not hydrate all child job tasks or pass completed/failed title id arrays to Moon page
  refreshes. Safe fields include scheduler state, current-title text, queue position, progress, timing, and allowed
  resume/cancel/restart actions; strip raw paths, exception text, and oversized nested data. Use the lightweight ingest
  overview route for active polling so admin pages do not reload the full backlog table every few seconds.
- Sage owns Appa's Portal ingest broker too. Keep `/api/internal/portal/library/ingest/preview` read-only and
  service-token protected, and make the preview use Raven's compact title-card counts plus hardware status instead of
  full `/v1/ingest` backlog payloads. Keep `/api/internal/portal/library/ingest/runs` as the only Portal path to
  Raven's `/v1/ingest/runs` durable AVIF rebuild API. Portal should disable empty previews and acknowledge confirm
  interactions before calling this route. Expose `/api/internal/portal/notifications/ingest-runs` and ack routes from
  durable `scriptarr-raven` `raven-library-ingest` jobs, using stable milestone ids and the bounded
  `portal.ingestRunNotifications` setting. When an ingest run has no real Discord requester, only a service
  placeholder such as `scriptarr-admin`, or any non-snowflake automation id, resolve notification delivery to the
  configured owner/superuser DM instead of dropping the update.
- Queue retry code must treat `raven-ingest` tasks as ingest retries from the existing CBZ. Do not send those through
  normal download retry or delete canonical CBZ files from queue cleanup.
- Raven chapter checkpoint writes are brokered through
  `/api/internal/vault/raven/titles/:titleId/chapters/:chapterId`. Keep it Raven-only, bounded to one chapter payload,
  and routed through Vault so AVIF ingest progress never bypasses Sage or rewrites a title's full chapter list.
- Keep section bulk queue actions brokered here too: cancel all queued work for `activity.write`, cancel all running
  work for `activity.root`, and remove all removable recovery items without touching promoted library content.
- Keep `needsAttention` limited to retriable or stale Raven title-task recovery work, not generic admin events. The
  queue payload should surface removable flags for failed or stale queued tasks, never put ETA on queued cards, and
  only put speed or ETA on running cards when Raven provides credible data. Keep the brokered `retry-all` action for
  the retriable recovery set.
- Keep `sage.requests.autoApproveAndDownload` high-confidence only. Auto-pick one source only when Raven's confidence
  signals and warnings make that safe; otherwise leave the request in manual admin review.
- Persist Raven and Oracle admin settings through Vault instead of service-local files.
- Persist Moon branding and admin toast preferences through Vault settings too. Logo uploads should arrive from Moon
  already normalized into WebP variants, and Sage should expose public branding metadata without leaking stored image
  payloads except through the explicit public logo variant routes.
- Broker Portal's Discord workflow settings through the shared `portal.discord` setting, and keep Portal-facing broker
  routes for intake search, request creation, library search, follow updates, onboarding tests, release channel tests,
  update channel tests, and Raven durable downloadall runs.
- Broker public Noona mention chat through `/api/internal/portal/noona-chat`. Sage should own the capped
  `portal.noonaChat.memory` settings payload, the `use_noona_chat` capability check, denied-user visibility in
  `/admin/users`, natural memory commands, secret rejection, conservative read-context loading, latest posted GitHub
  update digest context, public proposal filtering, Oracle fallback, and admin-safe memory review/clear payloads.
  Portal must not call Oracle or Vault directly for this flow.
- Keep pure Noona presence/status prompts on the fast path: check `use_noona_chat`, then skip Discord user upsert and Vault-backed Noona memory,
  gather only bounded live service and Portal runtime context, and return deterministic copy without calling Oracle.
- The next Noona tone pass should use a repeatable fixture set instead of one-off prompt tweaks: casual greeting,
  "are you alive", update/how-to question, admin-ish status question, requester help, lore/catchphrase, and a degraded
  provider case. Keep public copy warm and direct while preserving secret rejection, internal-codename boundaries, and
  conservative proposal limits.
- Broker Appa admin mentions through `/api/internal/portal/appa-chat` with Appa persona context, compact admin read
  context, and conservative proposal drafting only. Include status, Discord, trivia, or visual-identity context only
  when the admin prompt asks for it so LocalAI's context window is not exhausted by unrelated state. Appa must never
  execute mutations directly from Discord.
- Broker public Noona reply review through `/api/internal/portal/noona-review`. Store a redacted review event first,
  then let Portal record correction delivery success/failure through Sage only after Discord accepts or rejects the
  Appa message. Do not store full prompts, replies, transcripts, tokens, or secrets.
- Broker Appa Discord diagnostics through `/api/internal/portal/appa-discord-diagnostic`. Store only action metadata,
  channel/user ids, counts, status, and short redacted snippets; never persist full Discord transcripts or unredacted
  message content.
- Keep Noona/Appa appearance facts in `lib/noonaVisualIdentity.mjs`. Those descriptions are read-only Oracle context
  and deterministic degraded-mode replies, not durable user memory or transcript storage.
- Public mention chat proposals are stricter than `/admin/system/ai`: allow only low-risk status-check and trivia
  start/stop proposals, even when broader LocalAI, root/system, or destructive tools are enabled for admins.
- `portal.discord.trivia` is the source of truth for Noona trivia channels, scoring, hints, schedules, and AI
  borderline matching. Sage owns trivia round, guess, score, leaderboard, and ack state through Vault-backed settings.
  Keep active round and `nextRoundAfter` state precise enough for Portal to reconcile one runtime clock after reloads
  or repeated manual starts.
- Portal's Raven downloadall broker route requires an explicit `providerId`. Keep `downloadall` locked to the
  WeebCentral provider on the Sage side too so Portal cannot accidentally fall through to MangaDex when that owner-only
  DM command is used. Preserve the `nsfw` flag exactly as Portal sends it so Raven can enforce explicit
  WeebCentral `Adult Content: No` verification for `nsfw:false`, and pass through Raven's skipped-completed,
  skipped-current, appended, invalid-source, and quality summary counts.
- Persist and expose `raven.download.providers` through the same brokered settings path as Raven metadata and VPN
  configuration.
- Persist and expose brokered `raven.naming` settings, including the fallback naming profile plus the per-type naming
  profiles Moon now edits from `/admin/mediamanagement`.
- Sage also brokers Moon's trusted API-key auth. Keep system keys resolved through assigned permission groups, user keys
  resolved only to their owner with admin grants stripped, API keys hashed at rest, short-lived selection tokens for
  search results, and the lowest-priority queue stamp for accepted external requests.
- Keep Warden status aggregation split by endpoint contract instead of flattening bootstrap and runtime payloads
  together.
- Keep full JSDoc on exported Sage `.mjs` source and tests so the ESLint doc gate stays green.
- Legacy `/api/library` behavior must mirror Raven's real-or-empty library state instead of injecting scaffold titles.
- Moon admin calendar now depends on richer Raven chapter and title timestamps. Keep
  `/api/moon-v3/admin/calendar` focused on dated chapter releases plus one completed-title marker per finished title
  when fallback dates exist, and return an undated completed count when no safe date is available.
- `/api/moon-v3/admin/library/:titleId` is now the brokered admin drill-down payload for Moon's Sonarr-style title
  detail route. Keep it rich enough to combine title lifecycle status, related requests, active or recent Raven tasks,
  and chapter-level release or archive fields without forcing Moon to fan out into multiple browser calls.
- Sage now also brokers admin title repair APIs. Keep `/api/moon-v3/admin/library/:titleId/repair-options` and
  `/api/moon-v3/admin/library/:titleId/replace-source` as thin Moon-safe wrappers around Raven's concrete provider
  repair flow instead of leaking Raven directly into the browser.
- Sage now owns the shared admin event read path too. Keep `/api/moon-v3/admin/events` and
  `/api/moon-v3/admin/events/stream` same-origin and Moon-safe, authorize them by the requested event domains, and use
  internal broker routes plus Vault's durable event log instead of ad hoc page-specific aggregations. Blank event-domain
  requests must expand only to the signed-in user's readable domains, not all Vault events.
- Sage owns the internal Moon live WebSocket at `/api/internal/moon/live/ws`. Accept only Moon's service token, recheck
  the forwarded browser session and grants, sanitize the event DTO for WS/SSE/history, and publish from the shared live
  event hub instead of creating one Vault poller per client.
- Sage owns the Settings DB explorer broker at `/api/moon-v3/admin/settings/database`. Keep overview, table browsing,
  and settings-row edits behind database grants, route all data through Vault, redact sensitive values, and never add
  arbitrary SQL endpoints.
- Sage owns the admin toast settings broker. Global defaults require `settings.root`; personal overrides must be scoped
  to the signed-in admin's Discord user id. The toast-only read endpoint returns just `{global, personal, effective,
  canEditGlobal}` so Moon admin does not need the full Settings aggregate on startup.
- Sage owns the explicit v3 Settings save routes for Raven metadata providers, Raven download providers, Raven
  download runtime, and Portal Discord basics. Preserve legacy routes during migration, but keep new Moon Settings
  forms on the v3 save surface.
- `raven.download.runtime` stores Raven's active title-download limit. Validate `activeTitleDownloads` as an integer
  from `1` through `6`, persist through Vault, append a settings event, then call Raven's runtime reload route. A reload
  failure should not roll back the saved value; return a warning so Moon can show that it applies after restart.
- Keep the main Settings aggregate fast and saved-state focused. Raven VPN runtime fields (`runtimeCapable`,
  `settingsFresh`, `state`, `protected`, and `lastError`), database overview, and Portal Discord runtime belong in
  `/api/moon-v3/admin/settings/runtime`, with database overview returning `null` when the admin lacks database read
  access. Broker the admin VPN test through the v3 Settings surface and never expose PIA secrets in the response.
- Sage owns admin request summary counts and the request deny mutation. Deny requires `requests.write`, rejects blank
  comments, stores the moderator comment and timeline entry, appends a durable request event, and leaves notification
  delivery to the existing requester-notification flow.
- Admin request summaries must expose `revision`, and approve, deny, override, resolve, and refresh-source mutations
  should accept `expectedRevision`. Surface Vault's `REQUEST_REVISION_CONFLICT` and `REQUEST_WORK_KEY_CONFLICT` as
  stable 409 payloads for Moon.
- Sage owns the Wanted metadata and Missing Content broker routes. Keep `/api/moon-v3/admin/wanted/metadata`
  canonical, keep `/metadata-gaps` as a legacy alias, pass library ids into Raven metadata search, apply chosen
  matches through Raven identify, keep `/api/moon-v3/admin/wanted/missing-content` canonical, and keep
  `/missing-chapters` as an alias. Missing Content should include chapter gaps plus Raven quality counts and damaged
  page details while still repairing through the existing library repair/replace-source flow.
- Sage also owns the browser-safe System-page broker contracts. `/api/moon-v3/admin/system/logs` should enforce
  `system.read` and proxy only Warden's redacted log-tail API; `/api/moon-v3/admin/system/events` should forward
  durable event filters to Vault; `/api/moon-v3/admin/system/updates/check` and `/install` should stay `system.root`.
- Sage owns the admin maintenance scheduler behind `/api/moon-v3/admin/system/tasks`. Keep the job catalog
  allowlisted, store cron schedules in Vault under Sage-owned settings, prevent overlapping runs per task, and append
  durable job snapshots plus events for manual or scheduled runs.
- Sage owns the System Status endpoint registry. Keep `/api/moon-v3/admin/system/status` grouped by service and
  lightweight, keep Warden bootstrap/runtime details in `/api/moon-v3/admin/system/status/runtime`, probe GET/read
  endpoints only from `/api/moon-v3/admin/system/status/check`, classify auth-gated reads as `protected`, keep mutation
  routes visible as `not_probed`, and avoid adding browser-direct status calls around Moon.
- Sage owns the dedicated AI admin broker at `/api/moon-v3/admin/system/ai` and the `ai` admin domain. Oracle settings
  saves require `ai.write`; LocalAI lifecycle actions require `ai.root`; install/start/remove requests should pass the
  Moon admin requester context to Oracle. Admin test prompts and structured assist calls should degrade safely when
  Oracle or LocalAI is unavailable. Keep the admin test timeout long enough for CPU-only LocalAI prompts instead of
  assuming readiness means fast generation. Keep the base AI payload saved-state focused, put Oracle health and LocalAI
  runtime probes in `/api/moon-v3/admin/system/ai/runtime`, and keep model discovery brokered through Oracle; Moon
  should never call OpenAI or LocalAI directly from the browser.
- Sage owns the AI tool registry. Read tools can execute immediately when enabled and permitted; operational tools
  create expiring proposals and require an authorized admin confirmation before Sage executes the allowlisted action.
- Sage should expose acked system-notification queues for Portal so Warden LocalAI lifecycle jobs can DM the admin who
  requested them without making Portal poll Warden directly.
- Catalog release feeds live in `releaseFeedBroker.mjs`. Per-title `portal-release-title` Vault jobs retain all seen
  chapter identities and one immutable pending event. Per-event `portal-release-receipt` tombstones retain every accepted
  message before its title checkpoint advances. A persisted cutover time baselines
  older readable chapters, including after interrupted initialization. Prepare paginates compact cards and hydrates only
  changed exact titles; pending events freeze until acknowledged. Introduced titles undergoing ingest retain a durable
  ten-minute `chapterWindowOpenedAt`; completion flushes sooner. Held fresh chapters leave `observedVersion` empty so
  quiet windows flush without another catalog write. Acknowledgement clears the window, never the chapter history.
  POST prepare/begin/delivery/ack routes mutate under
  the supported single Sage runtime lock; GET list/art routes are observational and Portal-authenticated. Artwork is
  fetched from Raven by canonical title identity with bounded binary transport. Legacy digests remain for old callers
  until the new feed is initialized; they do not govern the catalog feed's checkpoints.
- Sage should expose acked update-channel notification queues for Portal from GitHub update digests. The `update-check`
  system task must call Warden's image check first, then compare `The-Noona-Project/Scriptarr` commits against the
  last posted update baseline, ask Oracle for the Noona summary, store pending retry state when Oracle is unavailable
  or returns degraded/disabled fallback copy, and use stable `update:<latestSha>` ids that are acknowledged only after
  Portal confirms the Discord channel send. If an operator skips a stuck pending range for future-only posting, preserve
  that latest SHA as `lastBaselineSha`, record `latestSkipped`, and clear `pending` without faking a Discord post.
- Keep the GitHub update digest guard strict while tuning tone. A summary with disabled/degraded/fallback text, raw
  commit rows, SHAs, timestamps, compare URLs, character-count notes, generic how-to steps, sign-off memes, or
  support-bot closers should stay pending and retry later instead of reaching Portal. Return reason-coded validation
  failures so operators can tell degraded providers, missing sections, raw metadata, internal codenames, generic
  closers, and headline/emoji copy apart.
- Sage should expose acked ingest-run notification queues for Portal from Raven durable AVIF rebuild jobs. Emit active
  25/50/75 milestones when crossed, skip missed milestones once a run is terminal, always emit one terminal
  completion/failure notification, and only mark them acknowledged after Portal confirms the requester DM.
- Sage should expose acked downloadall notification queues for Portal from Raven durable run jobs. Use stable
  `downloadall:<runId>:<batchId-or-approvalId>:<status>` ids and forward completion and policy-skip counters separately.
  `lib/downloadAllBroker.mjs` stores delivery phases, accepted message/channel IDs, prompts, action claims, and
  acknowledgment tombstones in generic Vault jobs. Acknowledge only after the accepted DM and required prompt are
  durable; retain tombstones while the associated run remains eligible for notifications, without a 500-ID cap.
- Derive unresolved-plan attention from scoped title-plan results and unresolved batch plan IDs; derive visible failed
  title counts from unique batch observed/failed task IDs, separately preserving the exhausted count. No global
  download-task read is needed for notification projection. Recovery plan records do not count as completed batches.
  Keep the approval-window notification ID stable when the projection changes so acknowledged messages stay sent once.
- Preserve the Discord `requestId` on creation. For a slash action, capture the current Raven `approvalId` once into
  its durable action claim before calling Raven. Every retry uses that captured token. Reaction prompts bind the
  accepted message, owner, bot, run, and approval window; registration preserves handled decisions. Stale or opposite
  approvals return 409. Raven consumes approval tokens authoritatively; Sage's serialization is process-local and
  must not be represented as distributed compare-and-swap.
- A sending phase uses the same short Discord nonce for at most two minutes. Older unknown outcomes become
  `ambiguous` and require reconciliation against the existing Discord message before recording its receipt. Do not
  silently resend. Already-recorded deliveries can finish prompt registration and acknowledgment after restarts.
- Moon's user library card route should broker Raven's compact card view and paginate/filter in Sage so browsers never
  need full chapter arrays for `/browse`, `/library`, or shelf cards. Pass `q`, `type`, `letter`, `cursor`,
  `pageSize`, `sort`, and optional exact `ids` through Raven instead of sorting/slicing a full catalog in Sage.
- Sage exposes service-only duplicate preview/merge routes for Raven catalog maintenance. Keep them behind internal
  service tokens and let Vault own the transaction, aliases, and audit data.
- Service-originated async changes from Raven, Portal, or Warden should append immutable summary events through Sage's
  internal broker routes after the authoritative mutation succeeds so `/admin/users`, `/admin/requests`, and
  `/admin/system/events` all reflect the same truth.

- Conversion workers use a distinct `scriptarr-raven-worker` token over verified HTTPS 3444 only. Keep HTTP 3004 intact.
  `workerTlsServer.mjs` allowlists only worker routes; `registerRavenIngestBroker.mjs` enforces principal and current
  lease before binary streaming to main Raven. Forward Raven's coordinator token only upstream, never in worker JSON.
  Worker access excludes arbitrary jobs/settings, catalogue writes, migration and destructive maintenance operations.
- The broker's create/claim/heartbeat/submit/publish/complete/fail/cancel/retry transitions must use Vault's dedicated
  fenced store, not generic job upserts. A completed chapter and conversion receipt commit atomically. Keep global
  encoding capacity one, claim replay IDs, lease epochs, actual logical/physical progress, and worker codec self-test
  liveness visible in compact `summary.conversionPool` without hydrating catalogue titles.
- Warden's scoped reset wrapper proxies fixed preview/apply operations only. Preserve the original immutable inventory
  by operation ID, enforce begin/apply/finish maintenance fences, and never reset users, reading history, old jobs,
  approval/delivery receipts or unrelated content. Migration control is a separate explicit Warden-only operation.
- Reader byte and status routes must preserve exact revision/segment/thumbnail selectors and identity headers. Do not
  invent missing warm-probe identity. Reject malformed variants before upstream fetch. Keep logical pages distinct from
  ordered physical segments, and request a whole logical thumbnail for first-page WebP cover fallback.

### Metadata evidence and recovery

Focused metadata routes serve whitelisted evidence only after existing user/admin authorization. Bulk metadata rechecking additionally requires activity root, the configured Discord owner, and matching durable run ownership. Forward only approval/request IDs; browsers never choose internal services or overwrite generic job payloads. Queue and scheduled recovery exclude age-only queued work, encoder waits, explicit cancellations and exact-source superseded failures from actionable recovery while retaining history.

## Outbound transport and summary revisions

All Sage outbound HTTP uses `httpTransport.mjs` and the exact direct Undici dependency, including reader and worker
streams. Never fall back to Node's bundled fetch in production. Keep body consumption/cancellation, scoped credentials
and stream cleanup intact. The socket-close regression runs in a subprocess because the original assertion escapes
request-level catches. Inject Sage's transport in tests instead of replacing the process-global fetch.

Bulk summary revisions are independent of approval IDs. An acknowledged pause delivery with a newer summary is an
edit-only notification, bound to its original bot/channel/message identity. `/summary` acknowledges the edited revision
without resetting delivery/prompt decisions or their tombstones. Unknown sends and missing messages remain blocked;
never create a replacement DM merely to clear a refresh failure.

Selected repair routes live in `registerChapterRepairRoutes.mjs`: library read GET projects the latest ten repair tasks;
library root POST injects the authenticated actor and drops all caller fields except IDs/request key. Forward through
Sage to Raven only. Downloadall diagnostics are bounded projections from durable run results; preserve summary revision
and delivery identities when editing an existing prompt.

Missing Content pages exhaust compact card pagination with repeated-cursor rejection, hydrate only affected titles with title-scoped Vault reads in bounded batches, and return only damaged/unavailable chapter rows. Preserve title and chapter quality fields in Moon projections so selected repair keeps its source identity.

### Network recovery delivery

Downloadall `requiresApproval: false` suppresses prompt registration and prompt-before-ack requirements for automatic network waits and recovery notices. Stable outage-token recovery IDs use the existing durable delivery tombstones. Legacy paused notifications retain their approval requirements. Network recovery never consumes a Discord approval.


See [Discord AI ownership](../discord-ai.md) for conversation, recommendations, moderation and delivery invariants.

## Library unavailable contract

The authenticated card-library GET validates the compact envelope, emits a safe retryable 503 (`LIBRARY_UNAVAILABLE`, Retry-After 2) on downstream read failures, and keeps diagnostics in server logs. Reader target failure still degrades independently to usable title links. Do not expose raw Vault errors in public reader copy or retry unknown writes through this read-only recovery path.

## Announcement recovery

`githubUpdateDigest.mjs` serializes scheduled and manual summary work, translates implementation names in input hints,
and supplies rejection-specific feedback for one corrective AI attempt. Pending drafts retain their delivery id, comparison
baseline, cumulative retry count, and durable `nextRetryAt` (5–30 minute backoff). The system scheduler retries only due
pending summaries, under the existing Update check lock and enabled flag, without Warden/GitHub calls. Status GETs only
project the reason and deadline; they do not generate drafts. Ready drafts stay unchanged until Portal acknowledges delivery.

### Session and checkpoint read reliability

Session verification has one retry for transport/502/503/504 failures within a four-second total budget; invalid sessions are never retried. Preserve SESSION_UNAVAILABLE, retryable, requestId, and Retry-After on 503/504; never send raw exception details. Vault session reads carry the same safe request ID.

GET `/api/internal/jobs/:jobId/tasks/:taskId` resolves an exact job/task pair. Task lists accept optional taskKey alongside status. Checkpoint event comparison must use getJobTask rather than downloading every discovery plan. Unfiltered task arrays remain compatible.

Raven download-task PUT/DELETE comparisons pass exact `taskId` to Vault's download-task list. Never hydrate the complete download history for a single checkpoint; unfiltered restoration remains unchanged.

Owner-only bulk continuation uses the shared downloadall decision broker. Persist canonical held-task IDs, reason,
actor and captured approval with the stable request ID before forwarding. Unknown responses retry that same decision;
changed options or stale approvals conflict. Held failures remain failures and use durable notification tombstones.

Keep `bulkRunId` and `failureCode` in the compact admin queue projection, resolving both flattened live fields and durable `details` fields. The owner UI requires both to offer source-failure continuation.

## Reader tracking routes

Reader dashboards live in `readerTrackingRoutes.mjs`; compact cards and merged reader targets remain the list projection. `/user/requests/dashboard` includes owned and tracked requests without participant identities, source URLs, staff diagnostics, or other readers’ notes. Detail history is fetched separately. Explicit tracking uses replay-safe operation IDs, retaining compatibility waitlist delivery receipts. A 30-second bounded worker consumes new request follow intentions; it never changes reading state or retries downloads. Automatic follows baseline current readable chapters and respect prior unfollows.

Website seen snapshots, durable follow membership, DM preference generations, and Discord delivery phases are distinct. DM toggles rotate delivery generations and baseline current chapters without changing website seen state. Legacy waitlist normalization preserves participation preferences. GETs never advance these checkpoints.

## Console boundaries

Use adminDirectory for Discord ID joins and protected account actions. A stale membership sync cannot prove departure. Only an owner browser session may apply Discord server edits. Project queue fields through discordOperations. Keep secret key material out of list responses and preserve the personal capability allowlist. Private notes use independent request-review revisions and must never enter request timelines.

`discordTaskFailures.mjs` maps evidence to fixed staff explanations. Match conversion failures by task,
title and attempt (or a bounded execution interval for legacy records). Never return raw diagnostics.
Count all unresolved tasks before capping title details. A retained failure code on a retry is historical.

## Request progress

Project reader-safe phases from task pipeline state. Never expose raw imageRepair data or task errors. Only valid numeric chapter labels are public. Use the existing participant-only detail route for event history.

## Request review

Request catalogue checks page through compact cards. The Portal bridge authenticates role, website grant, receipt and revision before calling the same handlers as Moon. Never replay an ambiguous dispatch. Verify the linked durable task.

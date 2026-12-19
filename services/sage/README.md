# Sage

Optional semantic search augments recommendations with live availability and reading preferences.
The public indexing workers receive only catalogue descriptions. Reading history, moderation queries and personal
preferences stay off those workers. Keyword search remains available during worker outages.

Request review includes chapter coverage for the selected edition. An alternate source recommendation leaves
the normal moderation policy in effect. Library read access permits chapter comparisons. Applying a replacement
requires library root access. Testing a download provider requires settings write access.

Distributed conversion supports separately authenticated worker hosts. A worker can claim and transfer only jobs
leased to its assigned identity. The verified HTTPS worker listener also permits Warden's authenticated durable
update-job operations; conversion credentials cannot use those operations or access catalogue/settings routes.
Title assignments are durable. A worker cannot take another worker's title; coordinator-authorized handoff waits for
active chapter leases and publication to settle and retains an idempotent audit receipt.

Appa moderation decisions are shared by Discord and **Admin → Discord**. Staff preview penalties before Apply; stale previews and repeated requests cannot apply a second decision. Owner/configured staff messages require explicit approval. Check outages produce a grouped, recoverable health alert without member strikes. Case history preserves permission failures, closed DMs and uncertain sends.

Moderation staff roles, including configured Helpers, can review cases and approve penalties without gaining unrelated AI administrator access. Approval defaults to staff-only; limited automation needs a passing local-model benchmark, 100 assessed messages, 24 hours of observation and zero confirmed false positives. Automatic actions are restricted to removal and private warnings; timeouts remain staff-approved. **False positive** retains the audit history while dismissing the case and removing its active strike. Ordinary ambiguity creates no case and review-only input does not silence Noona or trivia.

Queued staff actions retain the reviewed penalties and timeout duration. A policy or member-role change before delivery pauses execution for a fresh preview.

Reader-facing chapter names show the saved number and genuine subtitle, without imported reading-history timestamps.
Title synopses retain source prose while hiding provider link directories and formatting debris. Original metadata,
chapter identities, and reading history remain intact for administration and recovery.

Download and metadata source links are available through permission-protected admin tools. Reader and automation
responses omit those links while retaining artwork, metadata facts, tags and first-party reading links.

Discord bulk runs can carry an optional per-type/letter title limit. Sage preserves that limit in creation and status
payloads and reports deferred candidates separately from failed downloads. Continued runs retain their saved selection.

Selected chapter repairs use the authenticated library root permission and the existing durable download queue.
Missing Content shows chapter-specific failures and read-only repair progress. Repeated submissions with the same
request identity reuse the accepted repair; changing its title or selection requires a new request.

Sage is Scriptarr's Moon-facing auth and orchestration broker.

Temporary failures while loading signed-in pages return a request error without restarting the broker or interrupting
unrelated downloads. Authentication and permission checks still apply before page data is loaded.

Library artwork prefers the title's cover art. When it is unavailable, Sage lets Moon use the first page of the
earliest readable chapter. Artwork requests require sign-in and leave reading progress unchanged.

For distributed installations, Sage authenticates Warden, Portal, and Oracle requests with the destination's service
token. Set the matching `SCRIPTARR_WARDEN_SERVICE_TOKEN`, `SCRIPTARR_PORTAL_SERVICE_TOKEN`, and
`SCRIPTARR_ORACLE_SERVICE_TOKEN`, or include those services in `SCRIPTARR_SERVICE_TOKENS`. Tokens are attached only
to the configured destination URL, and internal JSON requests do not follow redirects. Warden supplies this contract
when it plans services across hosts.

Sage is also the only supported first-party internal HTTP broker. Moon talks to Sage, and Portal, Oracle, Raven, or
Warden should use Sage's internal broker routes instead of reaching across the stack directly.

It persists Moon admin Raven and Oracle settings through Vault, brokers durable job and task state, mediates the
browser-safe handoff to Warden for manual LocalAI or managed-service update actions, and exposes system notification
queues for Portal-owned Discord DMs.
Sage now also owns the shared metadata-first request intake flow. Moon user requests, Discord `/request`, and Moon
admin add-title all search through Sage, which asks Raven for metadata and source availability, persists the chosen
metadata snapshot in Vault, and later queues the exact saved Raven target during moderation or admin immediate-add.
Sage now treats Raven's grouped intake result as the canonical request identity and defers final duplicate enforcement
to Vault's durable work-key guard so Moon, Discord, admin add-title, and the public API all reject the same duplicate
targets consistently under concurrency.
Moon web now creates requests only through `/myrequests`, and Discord `/request` now uses the same metadata-first
sequence. Sage exposes the browser-safe and Portal-safe orchestration steps separately: metadata search, admin-only
download-option lookup from the selected metadata result, and final moderated request creation.
Sage also brokers public Noona mention chat for Portal. Portal sends natural `@Noona` guild mentions to
`/api/internal/portal/noona-chat`; Sage checks the caller's Vault-backed `use_noona_chat` capability before memory,
read context, proposals, or Oracle are used. Denied callers are still recorded as no-AI `Member` users so they appear in
`/admin/users`. Allowed users can use capped Vault-backed memory summaries, conservative read context, optional
low-risk admin proposals, and then Oracle with optional context. Oracle remains non-mutating, and Portal never calls
Oracle directly for public chat.
For presence and health questions such as "are you online?", "are you connected?", or "are you there?", Sage answers
from a bounded live status path instead of waiting on the LLM or Vault-backed Noona memory. The public Noona reply uses
safe user-facing wording and can include whether Appa is connected, while the Appa admin reply may include the
service-level probe summary.
Sage also brokers Appa admin mention chat through `/api/internal/portal/appa-chat`. Appa uses the same Oracle provider
settings with an Appa persona prompt, admin-only read context, and the conservative proposal allowlist for Discord
admin surfaces. Portal never lets Appa execute actions directly.
Public Noona replies can be reviewed through `/api/internal/portal/noona-review`. Sage asks Oracle for a structured
Appa decision, stores a redacted durable review event, and lets Portal append a separate correction-delivery event only
after Discord accepts or rejects the Appa correction post.
Noona memory lives in the `portal.noonaChat.memory` Vault setting as per-user facts plus lightweight server lore such
as `LONG LIVE NOONA`. It is not raw transcript storage. Sage handles natural controls like `remember that`, `forget
that`, `forget me`, and `what do you remember about me?`, rejects obvious secrets, and exposes admin-safe counts plus
clear actions to Moon's `/admin/discord` page.
Public mention proposals are intentionally narrower than the admin AI page. The public chat allowlist is limited to
status checks and trivia start/stop proposals, and read context is limited to stack/service status, Discord runtime,
trivia status, and library search. LocalAI lifecycle, root/system, destructive, and arbitrary broadcast actions are
blocked even when enabled for admins.
Request search and submission check library editions, existing requests and active downloads. Users can opt into tracking an existing request. Discord and website moderators share the same approval and denial checks. When metadata exists but no
download target exists yet, Sage stores an `unavailable` request, re-checks it every 4 hours, and expires it after 90
days if no stable source appears.
Sage also owns the brokered `sage.requests.autoApproveAndDownload` setting. When that toggle is enabled, Sage may
queue a request automatically only if Raven resolves one high-confidence source with no conflicting warnings; anything
weaker stays in manual admin review.
Sage now also brokers durable user read-state, reader preference, and tag-preference routes for Moon. Moon home,
title, and reader payloads use brokered title or chapter reads plus explicit tag likes or dislikes to build the active
bookshelf and personalized tag shelves instead of relying only on progress rows. Title unread now means reset off
shelf: Sage asks Vault to clear title/chapter read state and progress, clears title bookmarks from Moon reader
settings, and preserves follows. Selected chapter bulk actions support read, unread, and reset; reset clears selected
bookmarks and clears current title progress only when it points into the selected chapters.
Sage now also exposes a dedicated `/api/moon-v3/user/profile` aggregate payload so Moon's `/profile` route can render
tabbed overview, stats, and preferences surfaces from one trusted response instead of fanning out across several
browser calls.
Sage now also carries a sanitized Moon `returnTo` path through Discord OAuth `state` so Moon can return the browser to
the page where login started instead of always landing in admin or one fixed callback destination.
On sites with Discord community access enabled, sign-in help distinguishes a missing membership, unaccepted rules,
a pending Reader role and delayed membership updates. Existing Readers can see their grace deadline.
Suspended accounts keep access to their appeal form only.
The Discord callback now records bounded phase timing for the Discord token exchange, Discord profile lookup, Vault
user upsert, Vault session creation, and best-effort auth-event persistence. If the durable auth event cannot be
stored after the session is created, Sage logs the failure and still returns the valid session token. Auth events store
a deterministic `session:<hash>` target id instead of the raw bearer token. The `vault-user`
phase also logs redacted substeps for bootstrap status, existing-user lookup, and owner/member upsert, and it retries
transient Vault auth reads or idempotent upserts. The Discord, Vault user/session, and auth-event phase timeouts
default to 12 seconds, Warden-managed 8 seconds in production, and 1.5 seconds. They can be tuned with
`SCRIPTARR_DISCORD_AUTH_TIMEOUT_MS`, `SCRIPTARR_VAULT_AUTH_TIMEOUT_MS`, and `SCRIPTARR_AUTH_EVENT_TIMEOUT_MS`.
For Moon admin, Sage now brokers `/api/moon-v3/admin/activity/queue` as a live queue-board payload plus task action
routes for cancel, retry, reprioritize, move up/down, cancel-all queued, cancel-all running, and remove-all removable.
Those routes stay Moon-safe, same-origin, and event-backed so the admin queue can re-fetch on SSE updates instead of
polling blindly.
That queue payload now stays recovery-focused: `needsAttention` only contains Raven recovery work with a remove
affordance when a task is safe to clear, queued cards do not carry ETA, and running cards carry live download speed
plus an active ETA when Raven gives Sage credible progress data. Sage also exposes `retry-all` and per-task remove
actions for the recovery set. Warden service update or restart jobs are excluded from this recovery payload and remain
under System/Updates/Events; Sage does not yet expose a Moon queue cleanup action for non-Raven broker jobs.
Sage also brokers Portal's owner-only DM-only WeebCentral `/downloadall` workflow. All requests now proxy to Raven's
durable bulk-run create path, while status, continue/resume, and cancel paths let each batch pause for owner approval.
Sage exposes a Portal notification queue for paused, completed, failed, or cancelled run batches and acknowledges those
notifications only after Portal confirms the requester DM. Paused downloadall DMs can persist reaction decision
prompts through Sage so the owner can continue with a check reaction or cancel with a cross reaction; duplicate or
expired prompt decisions are idempotent.
Retries of the same Discord command reuse its original run. Approval retries stay attached to the batch window the
owner approved, even when the run has since advanced. Delivery retries reuse the accepted Discord message; a delivery
whose outcome cannot be confirmed is held for administrator reconciliation instead of sending another message.
Run notifications retain separate completion and policy-skip counts, so a finished scan with no eligible titles does
not imply that a title was downloaded.
Paused notifications also report unresolved title plans and observed failed title tasks before retry exhaustion, using
the run's durable records. Updated summaries do not resend an already acknowledged approval-window notification.
Sage's allowlisted `stale-queue-cleanup` task now checks Raven title tasks and durable Raven bulk runs together. It
reads current bulk-run status without starting work, and persists exact recovery actions when a stale title task or
paused bulk run still needs admin follow-up. Raven recovers durable running work independently of status reads.
Sage also brokers compact paginated Moon library card reads from Vault's card projection, passing `q`, `type`,
`letter`, `cursor`, `pageSize`, `sort`, and optional exact `ids` through without looping through Raven and back into
Sage/Vault.
Browse, library, home, and profile shelf clients should use that route and reserve full title payloads for title
detail and reader routes. Continue-reading and recent-activity card hydration should use the exact-id card projection
instead of fanning out into individual full-title requests.
Sage also owns the root-only content reset preview plus execute flow for Moon admin. It previews Vault plus Raven reset
scope, requires an explicit confirmation string, appends durable reset events, clears Vault's content-side state, and
then tells Raven to wipe its managed catalog, tasks, and managed download folders.
Sage now also brokers group-based Moon admin access and the shared admin event backbone. It exposes reusable
permission-group CRUD plus user-group assignment flows for `/admin/users`, keeps canonical route-family grants in Moon
session payloads while temporarily deriving the old flat permission array for compatibility, and appends immutable
durable events into Vault after authoritative mutations or async service updates.
Moon now reads those shared events through same-origin `/api/moon-v3/admin/events` and
`/api/moon-v3/admin/events/stream` routes. Sage authorizes those reads by the requested event domains instead of
falling back to one blanket system permission.
Sage also brokers the Moon Settings hub. Branding site name, uploaded WebP logo variant metadata, toast defaults,
personal toast overrides, Raven VPN, provider settings, request workflow, and Discord essentials all stay Vault-backed
and browser-safe. The fast Settings payload stays saved-state focused. Raven VPN runtime, the database overview, and
Portal Discord runtime hydrate from `/api/moon-v3/admin/settings/runtime`; the database overview returns `null` when
the admin lacks the `database` read grant. The DB explorer routes under `/api/moon-v3/admin/settings/database` require
the `database` admin domain, read only through Vault's allowlisted explorer contract, and only write validated settings
JSON. Sage also brokers the admin VPN test action to Raven and returns only sanitized runtime state, never PIA
credentials.
The v3 Settings save surface includes explicit Raven metadata-provider, Raven download-provider, Raven download-runtime,
and Portal Discord basics routes so Moon no longer has to rely on generic legacy settings mutations for those sections.
`raven.download.runtime` stores the active title-download limit (`1` through `6`, default `2`); Sage saves it through
Vault, appends a durable settings event, and asks Raven to reload it live. If Raven cannot reload immediately, Sage
returns the saved setting plus a warning so the value can still apply after the next Raven restart. Sage also exposes
the dedicated Discord settings routes for the full `/admin/discord` page, including release notification channel tests.
Admin request moderation now returns summary counts with the request list and exposes `deny` as a first-class
`requests.write` mutation that requires a moderator comment, records durable request events, and lets the existing
notification flow tell the requester what happened.
Admin request summaries include a revision number, and approve, deny, override, resolve, and source-refresh actions
can pass that revision back as `expectedRevision`. Vault rejects stale actions with `REQUEST_REVISION_CONFLICT`, which
Sage forwards as a clean 409 so Moon can refresh before the moderator retries.
`/api/moon-v3/admin/calendar` now returns chapter release entries plus completed-title markers, preserving undated
completed counts so Moon can surface finished catalog titles that do not have reliable chapter dates.
Sage also brokers the separated Raven library import and ingest surfaces. `/api/moon-v3/admin/import` is for manual CBZ
intake and forwards accepted import payloads to Raven `/v1/imports`; `/api/moon-v3/admin/ingest` reports the AVIF
backlog, retries Raven `/v1/ingest/:titleId/retry`, and exposes `/api/moon-v3/admin/ingest/retry-all` to ask Raven for
a non-destructive clean restart of active type rebuilds. That restart supersedes only AVIF ingest runs, keeps catalog
and CBZ data intact, and starts fresh runs in OEL-first order for every library type with pending or failed titles.
Queue recovery routes detect
`raven-ingest` tasks and retry ingest from the existing CBZ instead of rerouting through download retry. Sage now passes
Raven's bounded durable ingest-run summaries through the ingest and queue payloads separately from live title tasks, so
Moon can show active type-wide AVIF rebuilds without hydrating thousands of child job tasks. Those summaries include
only safe scheduler state, current-title text, queue position, timing, progress, and allowed run actions; raw paths,
child task arrays, title-id lists, and exception text stay out of Moon payloads. Sage also proxies Moon-safe resume,
cancel, restart-active, and clean-restart run actions to Raven, and exposes a lightweight ingest overview route for
admin polling that does not reload the full backlog table every few seconds.
Sage also exposes Portal-only service-token routes for Appa's `/ingest` command:
`/api/internal/portal/library/ingest/preview` reads Raven's type-scoped compact card count and hardware state without mutation, and
`/api/internal/portal/library/ingest/runs` starts Raven's durable AVIF rebuild job through `/v1/ingest/runs`.
Portal disables the confirm button when preview reports zero eligible titles and acknowledges confirm interactions
before the run request so Discord does not expire slow Sage/Raven starts. Sage also exposes
`/api/internal/portal/notifications/ingest-runs` plus per-notification ack routes so Portal can DM the confirming
admin at 25%, 50%, 75%, and final completion/failure. Ack state lives in the bounded
`portal.ingestRunNotifications` Vault setting.

Sage also brokers the Next admin System pages. `/admin/system/logs` reads Warden's allowlisted redacted Docker log
tail through Sage, `/admin/system/events` forwards richer durable-event filters into Vault, and
`/admin/system/updates` keeps using Warden's managed-service check/install APIs with `system.root` required for
mutations.
`/admin/system/tasks` is Sage's allowlisted maintenance scheduler: definitions are Scriptarr-owned, schedules are
Vault-backed, overlapping runs are blocked per task, and every manual or scheduled run emits durable job and event
state. `/admin/system/status` is the lightweight endpoint registry; Warden bootstrap and runtime details hydrate from
`/api/moon-v3/admin/system/status/runtime`. It leaves GET/read checks pending until
`/api/moon-v3/admin/system/status/check` is called, then classifies auth-gated reads as protected and leaves mutation
routes unprobed. `/admin/system/ai` centralizes Oracle settings plus brokered Oracle-owned embedded LocalAI
install, start, and remove controls.

Sage also accepts redacted reader-performance telemetry from Moon at
`/api/moon-v3/user/reader/telemetry`. It records only slow, retry, or caught-buffer summaries as durable `reader`
events and drops fast local-only metrics so Vault does not become a raw browser telemetry store. Admins can inspect the
aggregated, URL-safe report at `/api/moon-v3/admin/system/reader-telemetry`, which groups caught-buffer waits, slow
chunk/image/decode events, and retry spikes by redacted target/page.

Moon's legacy and v3 library routes should mirror Raven's real-or-empty library state. Sage no longer seeds preview
titles on behalf of Moon.
Sage also brokers Moon's trusted API-key flow. It resolves hashed system keys into synthetic actors with
permission-group grants, resolves user keys into account-scoped reader actors with admin grants stripped, keeps legacy
public keys accepted during migration, issues short-lived selection tokens for public search results, enforces the
external NSFW and duplicate guards on request creation, and queues accepted external requests at the lowest priority.
Sage also owns the admin Wanted repair routes. `/api/moon-v3/admin/wanted/metadata` is canonical, the old
`metadata-gaps` route remains an alias, metadata search is scoped with the Raven library id, metadata apply calls
Raven identify, and missing-chapter repair stays on the existing staged replacement download broker.
Sage also owns Portal's release and update notification queues. Release feeds announce newly readable titles with
source-backed metadata and later chapter additions with direct reading links. Per-library channels are configured in
`/admin/discord`; a fallback channel remains supported. First activation records the current readable library without
posting it. Durable catalog checkpoints and accepted message receipts prevent task-history pruning, large backlogs,
or restarts from dropping posts or replaying the library. During an active ingest, chapter arrivals group for up to ten
minutes per title; finishing that title flushes the update immediately. New-title cards post once the title is fully
readable. Community announcements run independently of image checks. Only verified deployments with
reader or community highlights are eligible. Missing wording goes to private review. Maintenance stays silent.
A recorded Discord message lets acknowledgement resume after a restart. See the [operator guide](../../ServerAdmin.md#blocked-update-announcements).

Raven's remote WebP encoder uses the dedicated `scriptarr-raven-worker` identity and verified HTTPS broker on port
3444. Existing HTTP 3004 transport is unchanged. Enable the listener with `SCRIPTARR_SAGE_WORKER_TLS_PORT`,
`SCRIPTARR_SAGE_WORKER_TLS_HOST`, `SCRIPTARR_SAGE_WORKER_TLS_CERT_FILE`, and `SCRIPTARR_SAGE_WORKER_TLS_KEY_FILE`;
mount a dedicated leaf certificate/key read-only. Workers receive only their distinct service token and trusted CA,
never Raven's coordinator token, the full token registry, provider credentials or library mounts. Plaintext worker calls
are rejected. The worker listener exposes only health, authenticated worker status/liveness, claim, own-lease heartbeat,
input, binary artifact upload and failure routes; it excludes settings, catalogue writes and operator controls.

`/api/internal/raven-ingest` brokers Vault's atomic conversion jobs. Claims use stable `workerId`, `claimId` and a
random transient `leaseToken`; subsequent transfers use `X-Scriptarr-Lease-Token` plus the current epoch. Input and
artifacts stream as binary through Sage to protected Raven endpoints with bounded size/time and abort propagation.
The worker never calls Raven directly. Main Raven validates the output before submit, then uses publish and atomic
complete to commit the all-segment chapter checkpoint. `/admin/ingest` and `/admin/ingest/overview` expose the compact
`summary.conversionPool` with capacity, queued/encoding/result-ready counts and actual worker self-test/liveness.

Warden-only operator routes are `POST /api/internal/warden/raven/content-reset/{preview,apply}` and
`POST /api/internal/warden/raven/webp-migration/{start,pause,resume,retry,status}`. They forward only those fixed operations
with Raven's coordinator credential. Initial cleanup preview takes `{operationId,runId,planIds}`; reviewed apply takes
`{operationId,scopeDigest,filesystemScopeDigest}`. Existing-operation preview recovers its saved immutable inventory by
operation ID. Raven owns filesystem guards and proof; Vault owns the durable maintenance fence and content-only
checkpoint. Preserve user state and all old run/delivery/approval records; never substitute the global reset.

Reader routes preserve `rev`, `segment`, and `thumbnail` selectors on both byte streams and status probes, reject
malformed variants, and forward exact segment/thumbnail identity headers. Logical page metadata contains ordered
same-origin segment URLs without changing the source-page count. WebP cover fallback requests a whole logical-page
thumbnail (`thumbnail=true`), rather than showing the first cropped tile; AVIF fallback remains compatible.

### Metadata repair and long queues

Title metadata details and admin edition evidence are brokered through Sage. The configured Noona owner, with activity root access, can recheck metadata skips in a paused bulk run from the admin queue; Noona continuation remains a separate action. Historical cancellations and exact-source superseded failures remain in history without inviting duplicate retries. Waiting in a healthy queue or for a conversion worker is not a failure.

Bulk progress continues to update when a run pauses while accepted downloads finish. Noona refreshes its existing
pause message instead of posting another approval prompt. A temporary broker interruption retains downloaded
content for recovery; continue the existing run after an exhausted recovery window rather than starting over.

Local development requires Node.js 22.19.0 or newer for Sage's pinned HTTP transport.

Reader follows are shared between the website and Discord. Chapter DMs use durable catalogue-readiness checkpoints,
baseline existing chapters on subscribe, and group new readable chapters for ten minutes or until processing finishes.
Accepted message receipts survive retries and restarts. Unfollow invalidates pending deliveries. Saved for later is a
separate reader collection and does not change progress or notifications. Configure persistent reader controls and
provision or repair the permission-free notification roles from `/admin/discord`.
Disabling persistent controls pauses chapter DMs while preserving website unfollows. Deleted or replaced reader
accounts cannot receive pending subscription deliveries.

Missing Content preserves source chapter quality and exact repair identities. It reads compact catalogue pages and loads chapter details only for affected titles.

Bulk-run creation forwards optional Boolean `autoAdvance` while preserving legacy request identities. Conversion reconstruction retains fenced completion history. Download readiness stays behind the Moon-to-Sage service boundary.

### Bulk download connectivity notices

The Discord broker retains one network-wait notice and one recovery notice per outage in the existing durable delivery ledger. Automatic recovery notices need no approval prompt. Application health remains separate from protected source connectivity.

## Discord reader workflows

Admin → Discord controls automatic Reader access, welcome messages, trivia modes, game administrators and opt-in alerts. Automatic access starts at a server-recorded activation time and does not change existing members. Reader follows and notification roles are independent. Explicit DM retries requeue only definitively blocked notifications for current follows; uncertain sends remain available for reconciliation.

Trivia preserves score history while using atomic state revisions to award a single winner. Games use readable, non-adult catalog titles across every catalog page. Scheduled leaderboard windows use America/Los_Angeles.

Pending trivia leaderboards resume from their saved period snapshot and Discord receipt after a restart.


### Noona conversation and Appa moderation

Noona can chat in configured conversation channels, answer direct mentions or replies, and recommend reader-ready titles. Reader roles are configured in Discord settings. Recommendations use your own reading interests; public cards never include your reading history. Ask Noona to disable personalization, view remembered notes, or forget them.

Appa is the staff assistant and moderation bot. Configure staff roles, monitored channels, and a private report channel in **Admin → Discord**. Start with **Report only**, review cases, then enable enforcement. Confirmed violations receive a private warning and a brief public notice; three strikes within 24 hours produce a ten-minute timeout by default. Uncertain assessments require moderator review. All checks run locally; unsupported media is reported for review.

Announcement updates describe reader benefits without maintenance instructions or a forced “Try it” section. Technical commit links are labeled separately. Malformed AI formatting gets one bounded retry; unavailable or degraded summaries remain pending for the next update check. Edited moderation messages receive a new case revision, preserving old evidence and rejecting stale staff controls.

Each site news post has up to three bullets. Staff can approve a combined preview or schedule
multiple posts across successive windows. Only verified deployments qualify for announcements.

## Library recovery

Temporary library read failures return a retryable unavailable response with reader-friendly wording. Catalog cards retain type facets and bounded reading targets, so changing a type does not hide the other choices. Authentication and permissions continue to control access to saved results.

## Update announcements

Noona keeps update announcements pending until a real AI summary passes the public-copy checks. Rejected drafts get a
corrective rewrite attempt, then retry after 5–30 minutes independently of image checks. In admin **System → Tasks**,
Update check shows the blocked reason and next summary retry. Disabling Update check also disables automatic summary retries.

### Session availability

Temporary session-verification failures are reported separately from expired sessions. The website can recover without forcing a new Discord login. Administrators can correlate redacted request IDs, slow-request timings, and transport failure categories when investigating an interruption.

Download progress checkpoints read only the affected task, keeping large download histories off the shared authentication workload.

## Reading activity administration

The site owner can preview and reset reading activity independently of library content. Follows, saved titles,
notifications, downloads and account access survive this operation. Old tabs must refresh before saving progress.
Reader and cover loading use bounded catalogue reads so browsing does not require loading every title's chapters.


Bulk source concurrency is configurable from admin download settings: the shared total accepts 1–8 titles, and all-type bulk runs accept 1–4 downloads per library type. Legacy settings retain one per type until changed. Waiting and converting titles use independent admission limits.

For a failed source title, the site owner can choose **Continue other titles** in the admin queue. The title stays failed, its files and missing-chapter requirements stay intact, and other approved titles continue. When healthy work drains, the run pauses rather than declaring completion. A subsequent explicit Continue retries held work when only those failures remain. New infrastructure failures still require recovery. Status summaries count held failures within the failed total, separately from completed titles.

Queue recovery controls retain the title's bulk-run ownership and source-failure classification when displaying live or restored tasks.

## Reader request and follow controls

Request updates use the matching library edition and each reader’s own reading position. Only verified readable
chapters count toward availability. Finished requests skip late approval notices. A missing cover or reading
position still leaves a link to **My requests**.

Readers can track a shared request explicitly, inspect its progress, and opt out of following it after completion. A tracked request retains its original owner and moderation rules. Completion notifications remain separate from future chapter DMs. Following and saved titles are shared between the website and Discord; chapter DMs can be muted without removing a follow. Website updates are marked seen independently of reading progress or Discord delivery. Existing alert preferences and historical requests are preserved.


### Conversion capacity safeguards

Admin **Ingest** shows configured and admitted lanes, current workers, host resource counters, drain state and the
last 30 minutes of published reader pages. The owner can drain/resume admissions without cancelling active chapters.
Workers support 1–4 lanes each, with a shared ceiling of eight. Increasing limits requires a ready worker process
and fresh host telemetry. A safety reduction retains work and lowers new admissions to the last validated limits;
acknowledging it requires ten healthy minutes and does not automatically raise capacity. Higher capacity cannot be
marked healthy until thirty observed minutes have passed. Download limits remain independent (eight total, up to
four per type), and existing archives, reader pages, title assignments and quality settings are preserved.

If a saved conversion control cannot refresh the downloader immediately, the admin page reports a pending refresh.
Background retries retain the running limits until the authoritative settings can be read successfully.

Bulk retry verification reads the exact durable title task through the broker. It does not reload the full task
history for each retry; ownership, execution receipts, cancellation and checkpoint fences remain authoritative.

Bulk source downloads and whole-title WebP conversion use separate queues. Downloads release their slot only after the full title’s archives and catalogue are verified. Types share source slots fairly; conversion keeps each title on one worker, one chapter at a time. A twelve-title waiting buffer bounds new downloads. Pressure safeguards reduce new admissions while accepted work and completed media remain intact. The queue shows each stage separately, and admin ingest reports durable six-hour and daily completed-title rates. Higher limits require owner approval after the healthy window.

## Staff operational answers

Noona and Appa answer live download, conversion, worker, bulk-progress and failure questions for the configured owner,
Admins, Mods and Helpers in approved staff channels or verified DMs. Reports work without AI generation. Failed reads
are marked unavailable or explicitly stale; an outage never means an empty queue. Status access grants no additional
administration rights. Existing commands remain the controls for changing work.

Failure reports group confirmed symptoms, show suggested checks and separate active retries from failed tasks.
When a worker error cannot be tied to the same attempt, the report sticks to the available task evidence.

### Community decisions

Reader access applies to sessions and personal keys. Members can use the appeal page after losing library access. Staff review new requests and confirm strikes separately from message actions.

With community access enabled, new public API requests return HTTP 201 and wait for staff review. A title that becomes available later also waits for review, even if automatic approval was previously enabled. Use the staff queue to confirm the edition and source. Approved external requests retain low priority.

The four-hour request check also updates requests linked to existing bulk downloads. A linked request moves to Ready only after the matching task finishes and all its chapters are readable. Linking preserves the original queue position and worker assignment.

## Admin decisions

The admin dashboard shows when updates are delayed. Refresh before acting on an old snapshot. Bulk-run decisions and live Discord edits require an owner session. Reviewers can save a private note and approve an individual request without changing the next request.

Activity history shows live title tasks and durable job summaries. It shares work across simultaneous views.

## Request progress

Reader request cards distinguish queued downloads, waiting for conversion, conversion and verification. Repair cards show a safe chapter number when available.

## Optional Noona pilot

Ask “Read chapter 1 of Solo Leveling” or suggest a title and choose a chapter when prompted. You can spell out the chapter number or paste the library title link with your message. Staff can also ask for a whole series. If you see several editions, reply with the number or “the first one” within 90 seconds. Check the selection and tap **Add to Noona’s shelf**.

Add “and let me know when you are done” to a chapter request for a private completion alert. Confirm the chapter first. Ask “What are you reading?” to check progress if Discord blocks the DM. Individual chapters can read slowly during storage contention. Automatic picks and whole-series jobs wait for normal capacity.

Owners can start with a staff audience and separately enable Reader chat, page reading and book club. Requested chapters take priority over idle picks. Noona keeps a separate reading journal. Reading with Noona never advances your own progress. Use “what do you remember about me?”, “forget that” or “forget me” in a DM to manage explicitly saved notes.

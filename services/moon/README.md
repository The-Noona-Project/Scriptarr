# Moon

Under **System → AI**, check model and worker readiness, index progress and moderation observations.
Owners can rebuild the index, switch retrieval on or off and pause desktop AI independently of conversions.

In **Admin → Settings**, use **Test search** to try an optional download source before enabling it.
Request review shows chapter coverage and possible gaps. In **Wanted → Missing Content**, select a single
damaged chapter and choose **Compare sources** to review alternatives before approving a replacement.

**Admin → Discord** separates moderation staff roles from Appa administrator roles. Configured Mods and Helpers can approve cases in Discord; website access still follows existing admin grants. Penalty approval defaults to staff-only. The tuning summary shows assessed messages, confirmed false positives and the real-model benchmark gate. Limited automation can remove and privately warn after validation; every timeout requires staff approval. **False positive** records feedback without reopening a dismissed case or deleting its delivery history.

**Admin → Discord** shows Appa case state, redacted evidence, strikes and delivery outcomes. Controls follow the current case state. Penalties require an expiring preview and explicit Apply; Cancel leaves the member unchanged. Check failures offer health rechecks instead of punishment controls. Discord staff membership is verified for decisions, and previews must be renewed after policy, role or case changes.

## Reading a title

Title pages use a cover backdrop with layouts for phones, desktop, and ultrawide screens. Continue opens your
saved reading target; Follow controls chapter notifications, and Save keeps a separate reading list. Read latest,
Mark title read, and the confirmed reading-progress reset are under More. Series completion is separate from your
chapters-read progress.

Chapters open oldest first, with search, filters, alternate sorting, and Select mode for bulk reading-state changes.
Names show the chapter number and genuine source subtitle without imported history timestamps or internal IDs.
Details retains edition information, complete tags, and tag preferences. Requests remains in the main navigation.

Download and metadata source links belong to the admin metadata and repair tools. Reader pages retain summaries,
creators, edition details, tags and cover art; requests show their review state without exposing source links.

Save titles for later from their title page or a Discord release card. Your profile shows this reading list separately
from the active bookshelf and follows; saving does not start reading or enable chapter DMs. Follow a title from either
surface for private notifications when new chapters become readable, and unfollow from the website or a notification.
Discord admin includes Manga, Manhwa, Manhua and OEL release destinations, a persistent reader-controls toggle, and a
provision/repair action for the four notification roles and the shared get-roles panel.

Admin Missing Content supports selected chapter repair for library root administrators. Select up to 50 damaged
chapters from their saved source, then follow the existing queue for progress or retry. Healthy sibling chapters
remain unchanged, and an incomplete repair keeps the current readable version available.

Moon serves Scriptarr's native user app at `/`, dedicated reader app at `/reader`, and admin app at `/admin`.
The user and reader surfaces are installable through the same-origin PWA shell with a rolling recent-chapter cache for
reader pages.
Opening the library and reader together uses separate application bundles, including on the first request after
an update. Reader loading failures remain visible and do not reset reading activity or download queues.

The admin side now owns Raven VPN settings, Raven metadata provider order, and the dedicated `/admin/system/ai`
surface for Oracle or LocalAI configuration while still proxying everything through Sage instead of sending the browser
directly to internal services.
Moon admin also owns the Raven download-provider settings so admins can decide which site-specific Raven scrapers are
enabled as more providers land later. WeebCentral stays first by default, MangaDex is now available as a second normal
download provider, and the Discord `downloadall` command remains intentionally pinned to WeebCentral for the
configured owner account.
Moon admin now also includes a dedicated Discord page at `/admin/discord` for guild workflow settings, slash-command
role gates, onboarding template or channel management, release-channel posts, GitHub update-summary posts, Noona
mention chat, Noona memory review or clear actions, and Portal runtime visibility without exposing Discord credentials
in the browser.
That Discord page now distinguishes connected command runtime, command-sync health, onboarding capability, and the last
meaningful Portal runtime error instead of collapsing everything into one disconnected status. It also surfaces Noona
mention-chat status, last channel/user, and last error so public chat problems can be diagnosed without reading Portal
logs.

Moon 3.0 also includes a native reader flow with:

- the canonical catalogue at `/library`
- compatibility catalogue entrypoints at `/browse` and `/library/<type>`
- typed series detail routes at `/title/<type>/<titleId>`
- a typed native reader at `/reader/<type>/<titleId>/<chapterId>`
- request and following views at `/myrequests` and `/following`
- a signed-in profile route at `/profile`

Moon still accepts the older untyped title and reader URLs as backward-compatible shims, but the typed paths above are
the canonical links emitted by the user app.
The catalogue and home shelves use compact paginated title-card APIs so large catalogs do not send chapter arrays to
the browser. Moon also owns a derived WebP cover cache: cards prefer Sage-provided `coverThumbUrl` values, cache files are
stored outside authoritative catalog state, and `/admin/system/tasks` includes a safe `Optimize cover images` action.
Library cards and title pages use the first page of the earliest readable chapter when cover artwork is missing or
cannot be loaded. This fallback uses existing reader images, preserves the original cover metadata, and checks the
current session or API key before returning cached artwork. Titles without readable pages keep their initial placeholder.
Cached first-page covers use a lightweight access and availability check instead of downloading the page again.
Oversized WebP pages retain their logical page number and reading position: the reader displays all image segments
as one page. Cover fallback uses a thumbnail of the whole logical first page. Existing AVIF chapters remain readable
while background conversion publishes verified WebP replacements.
Paged segmented images keep their full logical aspect ratio in Single, Double, and Manga double layouts, with the
same viewport and page-fit bounds as the reader frame. Display scaling does not reduce the source image resolution.
Wide segmented pages shrink within that frame so the whole logical page remains visible.
Live reader updates retain the current chapter, page and viewing preferences when content is unchanged. A changed
chapter revision reloads that chapter's pages without resetting another open chapter. Webtoon seeks also work when
the target page is already loaded or the same page is selected again.
Webtoon progress follows the visible logical page on wide and tall screens. Seeking keeps the selected page in view
as delayed page metadata loads; scrolling, touch, or another navigation action immediately gives control back to you.
Moon's request and admin add-title flows now share the same metadata-first intake engine. Readers pick metadata only,
and Scriptarr saves that metadata snapshot with the request so moderators can review the upstream metadata site and
choose the exact Raven source later. Admin add-title uses the same intake base but lets staff pick a concrete source
and queue immediately when one exists.
In `/myrequests`, choose **Request a title**, search for a series and select an edition. The form scrolls to
the cover (when available), edition details and **Submit request**. Check the edition and add optional notes
before submitting. If no source exists yet, Moon saves the request as `unavailable` and still shows it in the same page's tabbed
cover gallery. Staff review new requests before download.
Choose **Show timeline** to see recorded milestones, including retries. Active requests refresh every 30 seconds
while the page is visible. Waiting for conversion means a download has finished and is waiting for a worker.
**Needs repair** means the request is saved. You don't need to submit it again.
The site and administration pages share a sticky navigation bar. Select Library to browse all titles or open its
arrow for type counts, shortcuts and recent covers. On phones, open the side menu. Global search (Ctrl+K or
Cmd+K) suggests up to five titles. Press Enter for all results, or select a suggestion to open its title page.
The Library search field keeps your current filters. The avatar menu opens your profile, reading statistics,
preferences, saved titles, app installation when available, and sign-out. The reader keeps its fullscreen controls.
Discord login now also preserves the same-origin route where the user started whenever possible, so signing in from a
title, reader, browse, request, or admin page returns to that page instead of always dropping into one fixed surface.
If the remembered path is missing, unsafe, or not allowed for the signed-in user, Moon falls back to `/`.
Moon also binds the Discord callback to a short-lived HTTP-only OAuth-state cookie so a callback from another browser
session cannot swap the signed-in account.
Signed-out HTML navigations to user, reader, and admin surfaces now redirect to `/login?returnTo=...`. `/login` is a
standalone user app route that paints before chrome/bootstrap finishes, starts Discord OAuth through
`/api/moon/auth/discord/start`, and returns to the requested page after sign-in.
If the community requires Reader access, join the linked Discord server with the same account, read **#rules** and
choose **Accept Rules & Get Reader** in **#roles**. Return to the page or select **Check my access**.
If sign-in timed out, start a new sign-in. A timeout alone tells you nothing about your Reader role.
Chrome startup uses `/api/moon/chrome/bootstrap?returnTo=...` to collapse branding, auth state, user identity, and
first-owner bootstrap into one same-origin call. The user, reader, and admin shells treat protected routes as
auth-gated after chrome resolves; signed-out shells replace the current location with `/login?returnTo=...` instead of
rendering protected navigation or page-level sign-in cards. If the auth broker is temporarily unavailable, shells hold a
small session-check-delayed state instead of forcing another login, retry chrome bootstrap with bounded backoff, and
preserve already-known signed-in chrome so navigation stays usable during transient Sage or Vault delays. The older JSON
`/api/moon/auth/discord/url?returnTo=...` route remains available for compatibility. Chrome bootstrap broker calls use
short per-call timeouts so branding, auth, and first-owner status can degrade independently instead of one slow broker
blocking the whole shell; direct auth-status broker reads are timeout-bounded too.
The optional legacy post-login prep pass writes only the existing allowlisted browser-local JSON cache entries: home, compact library
count/cards, exact library or browse card queries, and profile data for profile returns. It skips admin return targets
entirely and never preloads admin data, API-key payloads, reader page/image data, request mutations, title detail, or
internal service URLs.
The catalogue combines compact search against titles, aliases, types, and tags with an A–Z index above the results,
a remembered Grid/Rows choice, and paged InfiniteScroll with a manual fallback button. Home starts with your
continue-reading bookshelf, followed by a responsive four-library overview and updates from titles you follow.
Moon's reader is now a dedicated fullscreen app at `/reader/<type>/<titleId>/<chapterId>` with isolated
`/reader/_next` assets, own auth/loading/error states, overlay controls, progress controls, settings drawer, and
layout preferences for webtoon, single page, double page, manga double, LTR/RTL direction, and width/height/contain
fit. It still uses Moon's same-origin typed reader APIs for progress, bookmarks, preferences, manifest payloads, and
page images.
The reader also keeps a bounded local debug telemetry buffer at `window.__scriptarrReaderTelemetry`. Session fetch,
page chunk fetch, image load/decode, preload queue depth, retry counts, decoded pages ahead/behind, and caught-buffer
waits are measured before preload policy changes; only redacted slow/retry/caught-buffer summaries are brokered through
Moon -> Sage as durable reader events.
Admins can inspect those summaries from `/admin/system/events`, where Moon shows a reader telemetry report for
caught-buffer waits, slow chunk/image/decode events, retry spikes, and redacted target/page hotspots.
Reader page images now auto-retry transient load failures before showing a manual retry panel, and Moon caches only
successful revisioned page-image responses under its bounded Warden-mounted derived reader page cache. Failed image responses
stay `no-store`, and the same-origin page probe classifies failures without exposing archive paths, tokens, or raw
image URLs.
Before returning cached page bytes, Moon rechecks the exact title, chapter, and page through Sage with the current
session or API key. Expired sessions, denied access, missing pages, and unavailable authorization fail closed with
uncached error responses; successful checks still reuse the local image bytes.
Signed-in reader routes also bootstrap the first session and page chunk server-side through Moon before client
hydration. That keeps reload/cache flows from sitting on an empty reader shell while the client refreshes session,
preference, and cache state.
Moon title pages now paint from chunked same-origin reads: the cover-led hero and action strip call the lightweight
`/api/moon-v3/user/title/<titleId>/summary` route first, chapter rows stream through the paged
`/chapters?cursor=&pageSize=&sort=&filter=&q=` route, and request history waits until the Requests tab opens. The
chapter list is a dense InfiniteScroll surface with "Select loaded" bulk semantics, so bulk read/unread/reset actions
only touch rows already loaded into the page. Marking a title unread is still a reset-off-shelf action: it clears title
read state, chapter read state, reader progress, and title bookmarks while preserving follows. Individual chapter
mark-unread remains non-destructive; selected chapter `reset` is the bookmark/progress-clearing bulk action.
`/admin/system` now also exposes a root-only content reset preview plus execute flow. That maintenance action clears
content-side requests, follows, bookmarks, progress, Raven catalog state, Raven task state, and managed Raven download
folders while keeping users, permission groups, settings, secrets, sessions, and durable events.
Moon now renders those intake results one row per concrete download target instead of one row per metadata row, so
duplicate metadata matches collapse cleanly while real edition targets such as plain vs colored remain visibly
distinct.
Search My Requests for the exact edition. Existing copies link to the library. If someone already requested the title, select **Track request** for alerts. A title already in the download queue shows its stage even without a request.
Unavailable requests stay visible in `/myrequests`, are re-checked every 4 hours by Sage, and move to `expired` after
90 days if no stable source appears.
Moon's title, browse, admin review, and home surfaces now consume one merged canonical tag set per library title.
Raven builds those tags from both metadata providers and download providers, with case-insensitive dedupe and
human-readable display casing.
Moon admin settings now also surface Anime-Planet as a scrape-based metadata provider ahead of MangaUpdates so admins
can keep lifecycle or alias enrichment on without relying only on API-backed sources.

Admin routes follow the Arr-style operations model, including library, add, import, ingest, calendar, activity, wanted,
requests, users, Discord, settings, and system sections under `/admin`.
Moon now serves `/admin` through the embedded Next.js App Router admin app with isolated `/admin/_next` assets and
lightweight local shell providers. The old plain-JS admin fallback and `/admin-assets` bundle are gone; every admin
route now renders inside the Next shell and continues to use Moon's same-origin Sage-backed APIs.
`/admin/users` now acts as the full access-control surface: a dense user directory, reusable permission-group editor,
group assignment panel, and recent auth or access event feed in one place. The bootstrap owner remains protected, and
all other admin access is now derived from one or more permission groups with per-route-family `read`, `write`, or
`root` grants. The same page now owns Noona chat eligibility: `Member-AI` grants `use_noona_chat`, while `Member` is
the no-AI opt-out group.
In **Admin → Requests**, filter by title, member, library type or origin. Open an edition alongside the inbox on desktop or full screen on a phone. Compare sources, write a private note, link a verified copy, or approve one edition and move to the next. Declines require a reason for the reader. Stale decisions return a clear conflict instead of overwriting newer request state.
`/admin/wanted/metadata` is the dedicated metadata repair page. The old `/admin/wanted/metadata-gaps` path redirects
there, and staff can search provider matches and apply one to the selected library title through Sage.
`/admin/wanted/missing-content` is the dedicated coverage and quality repair page, showing missing counts, damaged
chapters, possible missing pages, bad-source summaries, and Raven repair candidates that queue safe staged replacement
downloads through the existing library repair route. `/admin/wanted/missing-chapters` redirects there.
`/admin/library` now uses a denser Sonarr-inspired series index with live filtering, compact catalog cards from Sage,
ingest status, direct links to ingest/import/add-title tools, and per-title ingest retry actions when a title is not
reader-ready.
Each library row now opens a Sonarr-style admin title detail page at `/admin/library/<type>/<titleId>` with a
backdrop hero, dense status and release stats, related requests, active or recent Raven task visibility, and a
chapter table that keeps release dates and archive paths in one operational view.
That admin title page now also shows provider repair candidates with chapter-coverage previews and warning chips, and
it can queue a safe staged replacement download without deleting the current library files first.
`/admin/mediamanagement` is now the dedicated Raven file-management page. It exposes a fallback naming profile plus
per-type naming profiles for manga, manhwa, manhua, webtoon, comic, and OEL so admins can preview and save archive or
page formats without digging through the broader settings surface.
`/admin/import` is the manual CBZ intake page. It sends title metadata, library type, existing-title selection, and
Raven-visible source paths to Sage, which asks Raven to copy approved CBZ files into canonical downloaded storage.
`/admin/ingest` is separate from import and shows the WebP conversion backlog, completion stats, worker readiness, and
retry buttons for titles whose CBZs are not yet reader-ready. The backlog header also exposes `Start / rebuild all`,
which asks Sage and Raven for a non-destructive clean restart: active reader-page runs are superseded, old superseded run noise
is compacted, and fresh OEL-first type runs start without deleting catalog rows or CBZ archives. The page also shows
active and recent durable type-run summaries so admins can see Running current title, Waiting for worker slot, Needs
recovery, Cancelling, and terminal whole-library rebuilds without loading every child title task. Active runs refresh
through a lightweight overview request every few seconds, while the full backlog table refreshes less often. Badges use
`Live`, `Polling fallback`, `Updating`, or `Showing data from ...`; `Degraded` is reserved for actual load failure.
Run rows show current title, title progress, queue position, last progress, conservative ETA, and resume or cancel
controls when Raven allows the action.
`/admin/calendar` now renders a month or agenda view backed by Raven chapter release dates captured from source
scrapes and metadata enrichment instead of only showing a flat task-style table. Completed titles get one dated
completion marker when chapter dates are incomplete, while fully undated completed titles remain visible in the
summary count.
`/admin/activity/queue` is now a live SSE-backed queue board instead of a static table. It splits Raven work into
`Running`, `Queued`, and recovery-only `Needs attention` sections, refreshes without a manual page reload, and keeps a
polling fallback active when the event stream is degraded. It exposes card-level controls for retry, retry-all, cancel,
priority changes, and queued-task reordering. Live refresh now defers while queue controls are being edited, running
cards reserve ETA copy immediately with `measuring` until Sage can estimate one credibly, and recovery cards can remove
failed or stale queued tasks with their incomplete working folders. The active slot total is display-only here and
comes from the configured Raven title-download limit. Section bulk controls can cancel all queued work, cancel all
running work for root admins, retry all recovery items, or remove all removable recovery items. Durable AVIF type runs
are displayed in their own panel below the queue metrics so `Queued` can remain the title-task count while background
library rebuilds are still visible. That panel uses the same fair-scheduler state labels as `/admin/ingest`, listens to
both activity and import events, and polls every few seconds while a type-wide rebuild is active.

Fresh installs intentionally show empty library states until Raven has real imported titles to surface, and the admin
program now ships in a dark-only theme by default.

Moon no longer exposes a dev-session claim path. Discord login is the supported first-owner and admin sign-in flow, and
Moon serves versioned CSS or JS asset URLs with `no-store` HTML responses so new publishes invalidate stale browser
bundles automatically.
The service worker does not cache protected or personalized HTML navigations. It keeps versioned static app assets and
the bounded revisioned reader page/chunk cache only.
Moon's admin event history now comes from the shared Vault-backed durable event log, and the admin SPA subscribes to
same-origin `/api/moon-v3/admin/events*` feeds for live updates instead of page-specific ad hoc polling.
The shared admin event provider bounds its latest-event preflight before opening SSE; if that startup read or the
stream itself fails, subscribers are marked stale and the visible polling fallback refresh path starts immediately.
The admin System pages for Logs, Events, and Updates are now purpose-built Next surfaces rather than generic record
cards. Logs use Warden's server-redacted Docker tail through Sage, Events expose durable Vault filters, reader
telemetry hotspots, and a detail drawer, and Updates restore check/install controls with typed confirmation for
`system.root` admins.
Tasks, Status, and AI now follow the same Next pattern. Tasks renders the Sage-owned allowlisted scheduler with cron
editing, preview, manual run, and recent history; Status initially renders Sage's lightweight grouped endpoint
registry, then probes GET/read routes only when an admin runs the explicit check action. It shows auth-gated reads as
protected and leaves mutation routes unprobed. Warden bootstrap and runtime details hydrate from the secondary
same-origin status runtime payload; AI paints saved Oracle settings, tools, and proposals first, then hydrates Oracle
health, LocalAI lifecycle state, and asynchronous install/start/remove progress from brokered runtime calls while
keeping completion toasts and the admin test prompt in the same page.
Moon admin also owns the general Settings hub. It manages brokered `moon.branding` site name plus uploaded logo WebP
variants, database size summary with a Settings-only DB explorer link, toast notification preferences, project credit
and support links, and compact Raven VPN, provider, active title-download limit, request workflow, and Discord
essentials. Section drafts stay dirty locally until their save succeeds, and Settings-owned saves use explicit Moon v3
endpoints rather than older generic admin routes. The Raven download limit is a Settings-only numeric control for
title-level concurrency (`1` through `6`, default `2`) and shows when a save was persisted but Raven could not apply it
live. The VPN card shows persisted settings beside Raven runtime capability, settings freshness, protected tunnel
state, `armed / idle` lazy-connect state, and the latest tunnel or broker error. Its test action stays same-origin
through Moon and Sage, then asks Raven to start the same fail-closed OpenVPN path used by downloads. Settings paints
saved configuration first, then hydrates Raven VPN runtime, database overview, and Portal Discord runtime from the
secondary settings runtime payload without wiping dirty drafts.
The DB explorer stays same-origin through Moon -> Sage -> Vault, requires the `database` admin domain, redacts
sensitive values, and only allows validated settings JSON edits.
The signed-in admin shell now also uses the Discord-backed user avatar when one is available, with an initials fallback
so the top-right identity surface stays readable even without profile art.
Admin pages use one shared toast provider for action results, async jobs, and live admin event stream updates instead
of page-local stacks. The provider reads a toast-only settings endpoint and owns one shared admin SSE connection that
pages subscribe to by event domain, so page-level EventSource connections should not be reintroduced.
Moon admin also owns API management at `/admin/system/api`, including enable state, system-level keys assigned to
permission groups, user-key audit for root API admins, and links to the plain same-origin Swagger docs and raw OpenAPI
payload. Signed-in readers manage their own user-level API keys from `/profile`; those keys stay scoped to that
reader's profile, library, follows, bookmarks, progress, and own requests.

Moon now serves the public automation API under `/api/public/*`:

- `GET /api/public/docs`
- `GET /api/public/openapi.json`
- `GET /api/public/v1/search?q=...`
- `POST /api/public/v1/requests`
- `GET /api/public/v1/requests/<requestId>`

Search stays public. Protected calls require `X-Scriptarr-Api-Key`; system keys inherit assigned permission groups and
user keys are account-scoped. The external API rejects NSFW titles, already-imported titles, already-active requests or
downloads, and results without an enabled download target before queueing the surviving request at the lowest priority.

Moon now treats title art as first-class metadata too. Cover images from Raven intake and library state are rendered in
admin Add Title, requests, queue or history, and library surfaces as well as the user browse and title views.

### Metadata and edition details

A title’s Details tab shows its edition, creators, aliases and complete expandable tag groups. Admin metadata repair compares source and metadata-provider facts and shows tag provenance. Metadata providers are preferred when their edition matches; verified source metadata is labelled when used as fallback. Existing tag preferences are retained. The admin queue includes owner-only metadata-skip recovery for paused Noona bulk runs.

Library, home, and title reader links open the dedicated reader directly without requiring a reload.

Missing Content uses cached cover art with first-page fallback, keeps repair details readable within the drawer, and reserves 100% coverage for complete chapter sets.

`/health/downloads` exposes a small, uncached readiness summary for independent monitoring. It checks catalog, storage, WebP-worker and VPN readiness through Sage and returns 503 when required evidence is unavailable.
Oversized upstream readiness responses are stopped during streaming, keeping monitoring requests bounded in memory.

## Discord administration

Use **/admin/discord** to select the welcome channel and automatic Reader role, inspect its activation cutoff, choose trivia modes and assign trivia alert/administrator roles. Enabling automatic access applies to future human joins after screening. Notification-role preferences, individual title follows, and saved titles remain separate reader controls.


### Noona conversation and Appa moderation

Noona can chat in configured conversation channels, answer direct mentions or replies, and recommend reader-ready titles. Reader roles are configured in Discord settings. Recommendations use your own reading interests; public cards never include your reading history. Ask Noona to disable personalization, view remembered notes, or forget them.

Appa is the staff assistant and moderation bot. Configure staff roles, monitored channels, and a private report channel in **Admin → Discord**. Start with **Report only**, review cases, then enable enforcement. Confirmed violations receive a private warning and a brief public notice; three strikes within 24 hours produce a ten-minute timeout by default. Uncertain assessments require moderator review. All checks run locally; unsupported media is reported for review.

## Library browsing

The library matches the home page with a wide cover grid, amber controls, and compact search. New visitors start in Grid; an explicit URL or your remembered Grid/Rows choice takes precedence. Search and type choices stay visible on phones, with A–Z choices under **Filters**. Choose **A–Z** or **Recently updated**, switch views, or reset filters; URLs retain your selections.

Cover art opens your next readable chapter; title text opens full details. **Info** opens a quick summary, author, and tags without leaving the library. Chapter counts mean reader-ready chapters, while a separate preparation label shows when more are being processed. Preparing titles remain visible and already-ready chapters stay readable. Catalogue updates offer **Refresh results** without rearranging the titles you are browsing.

While loading, totals remain unknown rather than showing zero. Temporary failures keep your filters and previously loaded results, with Retry available. **Retry loading more** retries only the next page. New download activity shows **Library updated**; refresh when ready without losing your place unexpectedly.

### Temporary connection recovery

Title pages and the reader retry brief session or data interruptions before offering **Retry** and **Back to library**. Already displayed reading content and position stay visible while reconnecting. A confirmed expired session still opens Discord login at the original page, and denied access remains blocked. Reading actions and progress writes are never automatically replayed by this recovery flow.

## Home and cover recovery

Home shows your active bookshelf, four library grids, library search, and recent chapters from followed titles.
The layout adapts to phones, desktop, and ultrawide screens. Cover images retry brief delivery failures; use
Retry cover if automatic recovery ends. Missing artwork uses a portrait preview of the first readable page.
An owner-wide reading reset clears positions, read history and bookmarks while keeping follows and saved titles.
An already-open reader refreshes when it detects that reset. Downloaded chapters remain available.


Bulk source concurrency is configurable from admin download settings: the shared total accepts 1–8 titles, and all-type bulk runs accept 1–4 downloads per library type. Legacy settings retain one per type until changed. Waiting and converting titles use independent admission limits.

For a failed source title, the site owner can choose **Continue other titles** in the admin queue. The title stays failed, its files and missing-chapter requirements stay intact, and other approved titles continue. When healthy work drains, the run pauses rather than declaring completion. A subsequent explicit Continue retries held work when only those failures remain. New infrastructure failures still require recovery. Status summaries count held failures within the failed total, separately from completed titles.

## My Requests and Following

My Requests opens on active requests, with Completed and Closed history. Request a title opens an edition-aware search with cover art and optional notes. If a title is already requested, choose **Track this request** to join it. Tracking does not let you edit or cancel another reader’s request. Downloaded and ready-to-read chapter counts are separate.

New requests and newly tracked requests default to **Follow when ready**, which you can turn off before completion. You still receive the completion alert. Following has **Updates**, **Following**, and **Saved for later** tabs, search, type filters, and responsive cover grids. **Mark seen** clears only the displayed update snapshot; it never marks chapters read. Chapter DMs can be muted per title, with a separate default for future follows. Saving a title does not enable DMs.


### Conversion capacity safeguards

Admin **Ingest** shows configured and admitted lanes, current workers, host resource counters, drain state and the
last 30 minutes of published reader pages. The owner can drain/resume admissions without cancelling active chapters.
Workers support 1–4 lanes each, with a shared ceiling of eight. Increasing limits requires a ready worker process
and fresh host telemetry. A safety reduction retains work and lowers new admissions to the last validated limits;
acknowledging it requires ten healthy minutes and does not automatically raise capacity. Higher capacity cannot be
marked healthy until thirty observed minutes have passed. Download limits remain independent (eight total, up to
four per type), and existing archives, reader pages, title assignments and quality settings are preserved.

Bulk source downloads and whole-title WebP conversion use separate queues. Downloads release their slot only after the full title’s archives and catalogue are verified. Types share source slots fairly; conversion keeps each title on one worker, one chapter at a time. A twelve-title waiting buffer bounds new downloads. Pressure safeguards reduce new admissions while accepted work and completed media remain intact. The queue shows each stage separately, and admin ingest reports durable six-hour and daily completed-title rates. Higher limits require owner approval after the healthy window.

Discord settings include a private review channel for site news. Check Community announcements under System → Tasks for delivery failures and retry times.

### Membership

Use **My Requests** to submit an edition for staff review or track an existing request. Discord sign-in remains available at **/appeal** even if the account has lost library access.

## Profile and admin tools

Open **Profile → Activity** for your recent covers, chapter history and reading totals. The graph uses UTC days. Preferences sets reader defaults by library. Notifications controls chapter DMs for individual follows and the default for future follows.

Open **API Keys** when you need a personal key. Your current permissions apply to these keys. Copy a new key immediately. To rotate one, select **Manage → Replace**, update your app, check it works, then revoke the old key. Closing the page hides the secret. It does not revoke either key.

Admin groups tools by job. Overview shows current work. Downloads handles source queues, bulk runs and recovery. Conversions shows WebP workers and capacity. Library lets you review selected editions and retry incomplete publication. Requests keeps each approval separate. Users explains website and Discord access. Discord includes a preview of server changes.

Preferences also lets you hide recently read artwork in your banner on this browser.

## Noona controls

Owners can open **System → AI → Noona** to preview her voice, select the pilot audience, turn individual capabilities on or off, check reading work, retry held chapters and inspect recent response times. The private preview performs no reader actions. Changes apply after saving and the next Discord refresh.

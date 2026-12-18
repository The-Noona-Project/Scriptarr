# Moon AI Notes

## Shared navigation

User and admin shells mount apps/shared/SiteHeader.jsx after authentication. Keep layout and active styles in
shared/header.css, outside page selectors. Use document links at app boundaries and for same-path query changes.
Library previews share a single recent three-card lookup per account for 60 seconds. Search uses five cards after
a debounce and cancels stale reads. Keep reader controls separate and enforce grants before loading admin tools.

## Cover-led title pages

- TitlePageClient owns summary/paged-chapter coordination; focused components under components/title own the hero,
  native action disclosure, icons, and chapter rows. Styling lives in app/title-page.css, after the shared styles.
- At ultrawide sizes the backdrop fills the viewport while title content caps at 1840px. Mobile
  uses the same data and controls without changing global navigation. Use the brokered cover image and fallback chain.
- Default sort is oldest. Never call pagination past hasMore; deduplicate accepted pages by chapter ID, preserve
  request-sequence guards, and keep the manual Load more/Retry fallback. Selection applies only to loaded chapters.
- The title Requests tab and its fetch lifecycle are removed; keep the global requester/moderation routes.
- Reading state is mutated only through existing Moon/Sage APIs. Reset needs confirmation; failed writes must not
  claim success. Save, follow, and reading state remain independent.

- Reader source URLs are filtered by Sage, including metadata/request snapshots. User request UI must not render
  metadata-source links or depend on source URLs for status copy; use `hasDownloadSelection`. Admin source evidence
  remains on its existing grant-protected routes. Bump persistent JSON cache versions when reader privacy changes.
- `requestArtwork.mjs` adds a session-bound preview to reader metadata search results for supported artwork hosts.
  Only URLs from the brokered search qualify. Recheck the session before every cache read, reject redirects and
  keep preview handles out of saved metadata. Handles expire after 30 minutes or a Moon restart.

- `SavedTitles.jsx` uses bounded same-origin saved-title pages and the shared engagement state on title pages. Keep
  saves independent of follows, read progress and bookmarks. Profile and title actions reach Sage only through Moon.
- `/admin/discord` preserves all managed notification-role IDs and the reader-actions toggle on unrelated saves,
  includes OEL, and brokers provision/repair with `discord.write`; do not expose bot credentials in browser payloads.

- Moon contains three distinct programs in one runtime: the user app, the dedicated reader app, and the admin app.
- User-facing library, title, request, following, and profile flows live at `/`.
- Fullscreen reading lives in the dedicated `/reader` app.
- Admin moderation, health, metadata, and settings flows live at `/admin`.
- Keep Raven VPN, Raven metadata, and Oracle or LocalAI controls behind Moon-owned admin routes.
- Keep the Raven provider settings honest: WeebCentral first by default, MangaDex as a normal fallback download
  provider, Anime-Planet as a scrape-based metadata provider ahead of MangaUpdates, and the owner-only Discord
  `downloadall` command described as intentionally WeebCentral-only.
- Keep Moon branding behind the admin settings flow. `moon.branding.siteName` plus the optional uploaded WebP logo
  variants are the brokered source of truth for user and admin headers, document titles, and PWA install metadata.
- Moon source files should carry full JSDoc across exported functions, route modules, SPA controllers, and important internal helpers.
- Prefer small route and page modules over giant `app.js` files. Break files up before they become hard to reason about.
- The supported admin route families are:
  - `/admin/library`
  - `/admin/add`
  - `/admin/import`
  - `/admin/ingest`
  - `/admin/calendar`
  - `/admin/mediamanagement`
  - `/admin/activity/*`
  - `/admin/wanted/*`
  - `/admin/requests`
  - `/admin/users`
  - `/admin/settings`
  - `/admin/settings/database`
  - `/admin/system/*`
- The supported user route families are:
  - `/`
  - `/library`
  - `/browse` as a compatibility entrypoint into `/library`
  - `/library/:type`
  - `/title/:type/:titleId`
  - `/myrequests`
  - `/following`
  - `/profile`
- The supported reader route family is:
  - `/reader/:type/:titleId/:chapterId`
- The old untyped `/title/:id` and `/reader/:titleId/:chapterId` paths are compatibility shims only. New Moon links
  should emit the typed canonical paths.
- Moon stays responsible for browser-safe proxying into Sage. Browsers should not call Raven, Warden, Vault, Portal, or Oracle directly.
- Moon owns the public live WebSocket edge at `/api/moon/live/ws`. Issue live tickets through
  `/api/moon/live/ticket`, require the existing session cookie plus same-origin `Origin`, and bridge to Sage's internal
  live socket with Moon's service token. Do not put tickets, sessions, or service tokens in query strings or storage.
- Keep user requests and admin add-title on the shared intake engine. Moon should submit `query` plus
  `selectedMetadata` for requester flows, and only include `selectedDownload` on admin approval or admin add flows
  instead of regressing to free-text-only request payloads.
- `/myrequests` is now the only web request-creation surface. Keep the inline wizard metadata-first, keep the lower
  list tabbed into `Active`, `Completed`, and `Closed`, and only allow requester note edits or cancel actions while
  the request is still active.
- Duplicate request blockers should not create second visible rows in Moon. Show the duplicate outcome, link directly
  to the title when it already exists, and let Sage or Portal own the hidden waitlist and later ready notifications.
- Moon should show honest empty states when Raven has no imported titles, and `/admin` should stay dark by default.
- Keep `/admin/import` and `/admin/ingest` separate. Import is manual CBZ intake into a library; ingest is the WebP
  backlog, hardware status, completion stats, and retry page for CBZs that are not reader-ready yet.
- Reader indexes, counts, bookmarks and progress refer to logical source pages. `pageSegments.js` validates complete
  non-overlapping segment geometry; `ReaderLogicalImage` renders the composite and preload waits for every segment
  decode. Preserve the legacy single-image path for existing AVIF. Segment and whole-page-thumbnail selectors belong
  in both image cache identities and current-session status authorization. A tile-zero probe never authorizes another
  tile or a whole-page thumbnail. WebP cover fallback requires the `thumbnail=true` first-page variant.
- Reader live invalidations still refresh authenticated session data. Separate route/user bootstrap from same-content
  metadata refresh: retain active/paged chapter, logical position, preferences, loaded windows and decode state. A changed
  revision/count invalidates only that chapter's request tokens, session promises, pages and warm images; reject late
  responses and navigation against the old content identity. True route/user transitions and authorization failures
  retain bootstrap clearing. Pending Webtoon seeks are observable chapter-scoped requests, including repeated seeks;
  retry DOM scrolling when missing metadata arrives rather than waiting for unrelated state changes.
  Webtoon tracking observes the full viewport at threshold zero, retains the complete intersecting set, and ranks its
  current rectangles against a viewport-height pixel reading band. Scroll callbacks measure only those candidates;
  resize rebuilds observation. Explicit seeks pause automatic metadata work until their bounded target window drains
  and settles, then retain a passive one-target anchor for later gap insertion or layout changes. Cancel preparing and
  passive anchors before manual wheel/touch/pointer/keyboard navigation, mode/route/content changes, and explicit chapter
  navigation. Do not clear a seek merely because smooth scrolling started. Single-image dimensions reserve their aspect
  ratio before lazy decode; segmented pages retain their existing logical geometry.
- Paged composite width needs a definite native/viewport basis before its auto-sized flex/grid frame can resolve.
  Never use that frame's cyclic `100%` as an intrinsic minimum: absolutely positioned tiles contribute no intrinsic
  width and can collapse the whole page to zero. Preserve source aspect ratio, segment geometry, frame caps and
  `max-width: 100%`; verify actual positive DOM rectangles in every reader layout, not only successful image decoding.
  Keep the paged frame's single grid track at `minmax(0, 1fr)` so a wide composite's percentage maximum resolves to the
  capped frame instead of an oversized implicit min-content track. Every segment must remain inside the visible frame.
- Keep Discord login as the only bootstrap and admin sign-in path. Do not reintroduce claim-dev-session behavior.
- Preserve same-origin login return flow. Moon should pass a sanitized `returnTo` path into Sage's Discord auth URL,
  and the callback relay should send users back to the page where login started whenever that route is still allowed,
  falling back to `/` otherwise. The callback GET is a small loader only; it strips the OAuth query from the address
  bar and calls `POST /api/moon/auth/discord/complete` to perform the existing state-cookie validation, Sage proxy,
  session-cookie set, and redirect decision. Keep the browser-bound OAuth-state cookie check in place so callbacks
  cannot be replayed from another browser session, and never render or log OAuth code/state values.
- Signed-out HTML navigations for user, reader, and admin pages should redirect to `/login?returnTo=...`. Exclude
  `/login`, Moon APIs, OAuth callback/start routes, Next assets, icons, the manifest, and the service worker so auth
  redirects never trap assets or broker calls. The user, reader, and admin client shells should enforce the same rule
  after chrome auth resolves, rendering only a minimal transition while replacing confirmed signed-out protected routes
  with `/login`. If chrome bootstrap reports a degraded auth-broker read, hold a session-check-delayed state instead
  of forcing another login, keep any already-known signed-in chrome visible, and retry bootstrap with bounded backoff.
- `/login` is the system front door. It must render without waiting for chrome/bootstrap, use the same-origin Discord
  start route, run only the bounded allowlisted post-login prep when `prepare=1` for the exact home, catalogue, or
  profile target, skip prep for admin and reader return targets, and retry delayed chrome auth before showing another
  Discord login action.
- Pass the sanitized destination directly into OAuth. Unwrap legacy login prep links before validating the destination.
  The public community endpoint exposes only enabled state and safe Discord links. Load personal reasons and appeals
  via the restricted user community endpoint. On READER_REQUIRED, the reader and admin return through login help.
  A fresh authenticated status is required before navigating away from the access panel. Preserve ordinary content denials.
  A token timeout precedes membership checks and must never be diagnosed as a missing role.
- User, admin, and reader apps share the non-blocking loading-overlay rule: initial auth/page JSON loads may show a
  small accessible spinner, but the overlay must use `pointer-events: none` and must not appear for lazy images,
  background live refresh, or WebSocket/SSE fallback churn.
- Keep HTML responses uncached and static admin or user assets versioned so publishes invalidate the browser cache
  without relying on manual hard refreshes.
- User and admin chrome should start from `/api/moon/chrome/bootstrap?returnTo=...`, which returns branding, auth,
  user identity, and first-owner bootstrap status in one Moon-owned response. Do not include a Discord OAuth URL or raw
  owner Discord ids in that payload. Signed-out protected shells should redirect to `/login?returnTo=...`; the login
  page renders the local `/api/moon/auth/discord/start?returnTo=...` href immediately. That Moon route sets the OAuth state cookie and
  redirects to Discord. Keep `/api/moon/auth/discord/url?returnTo=...` available as the JSON compatibility endpoint,
  and keep chrome bootstrap broker calls independently timeout-bounded so a slow branding, auth, or first-owner-status
  response does not block the whole shell. Do not turn temporary Sage/Vault 5xx auth checks into signed-out redirects
  or admin access redirects.
- Admin live transport should prefer WebSocket, then the existing SSE stream, then backup refresh polling. User and
  reader live transport is quiet invalidation only; it must never block chrome bootstrap, navigation, reader page/image
  loading, or force a signed-out state when the live socket fails.
- Keep the user app installable. `manifest.webmanifest` and `/service-worker.js` are Moon-owned routes, and the
  service worker must not cache protected or personalized HTML as `/`. Cache versioned static assets and successful
  revisioned reader page assets only.
- The user app now runs as an embedded Next.js App Router program. Preserve the existing public Moon routes and
  same-origin APIs while keeping the lightweight local shell primitives, single-row megamenu navigation, compact
  avatar dropdown, `/profile` route for the lazy StylePanel bridge or install actions, and simple footer inside
  Moon's runtime instead of bypassing Moon. The old `apps/user` plain-JS shell is gone, so new user-surface work
  should stay inside `apps/user-next`. Keep root `@once-ui-system/core` JS imports out of always-mounted user/admin
  shell files; the profile-only StylePanel bridge is the exception and should stay lazy.
- The admin app now also runs through embedded Next at `apps/admin-next` for all `/admin` routes. The old plain-JS
  `apps/admin` fallback and `/admin-assets` route are gone, so new admin work should stay in `apps/admin-next` and
  continue using Moon same-origin APIs rather than direct internal service calls.
- The reader app runs through embedded Next at `apps/reader-next` with `basePath: "/reader"` and isolated
  `/reader/_next` assets. Keep it fullscreen, chrome-free, and same-origin through Moon -> Sage for payloads,
  preferences, bookmarks, progress, and page images.
- Reader loading should use the split Moon v3 reader APIs: `/session` for title/chapter summary, progress,
  preferences, bookmarks, adjacent chapter ids, and page count; `/pages?cursor=&pageSize=&rev=` for immutable page
  metadata chunks; and the existing paged `/api/moon-v3/user/title/:titleId/chapters` route for the settings chapter
  rail. Keep the old full reader chapter route only for compatibility.
- Reader first paint should use reader-native CSS skeletons, not Once UI. The reader bundle should avoid root
  `@once-ui-system/core` imports entirely, keep page images progressive with visible retry states, and only render the
  current paged spread plus a small preloaded window outside webtoon mode.
- Reader smoothness is readiness-driven. Keep adaptive preload policy and decoded image state in the reader helper
  layer, warm ahead of the visible page, and hold paged navigation on the current spread until the destination spread's
  metadata and images are ready. Do not mark a failed warm-up as permanently complete; failures must remain retryable.
- Reader instrumentation now exists before preload policy changes. Keep measuring session fetch, page-metadata chunk
  fetch, image stream fetch, browser decode, queued/in-flight warmups, decoded pages ahead/behind, retryable failures,
  and "caught buffer" waits where navigation or scroll reaches an unready page.
- Keep the full reader telemetry buffer local to the reader app at `window.__scriptarrReaderTelemetry`. Durable
  diagnostics must stay same-origin through Moon -> Sage and persist only redacted slow/retry/caught-buffer summaries
  without titles, image URLs, query strings, tokens, raw paths, or page payloads.
- Reader page images are revisioned immutable assets. Moon and Sage should stream page image responses and preserve
  image cache/content headers, while sessions, progress, bookmarks, and other mutable reader data stay live-only.
- Reader input belongs in `apps/reader-next/lib/inputController.js`. Keep keyboard, swipe, and gamepad mapping
  testable there, including gamepad connection/disconnection, hidden-document reset, repeat timing, analog dead zone,
  settings-open suppression of page flips, and the console-style defaults.
- Keep the avatar dropdown intentionally small and anchored to the avatar trigger. It should only surface `Profile`,
  conditional `Admin`, and `Logout`, and it should close on outside click, Escape, and route changes.
- `/profile` is now a tabbed account hub. Keep `Overview`, `Stats`, and `Preferences` fed from the dedicated
  `/api/moon-v3/user/profile` payload instead of reintroducing a fan-out of unrelated browser calls.
- The user home route should stay cover-led and shelf-based, not hero-heavy. Favor a personalized "Your Bookshelf"
  continue-reading scroller first, then recent-by-type shelves and tag-driven shelves built from explicit tag
  likes/dislikes plus inferred taste from read history, follows, and the active bookshelf.
- Browse and library shelves should use `/api/moon-v3/user/library?view=card` with server-side filtering and pagination
  instead of pulling full title details. Sage should serve those card pages from Vault's compact card projection rather
  than looping through Raven and back into Sage/Vault. User title pages should use the split summary, paged chapters, and lazy
  requests routes instead of the compatibility full-title payload; reader routes should use the split session and
  page-metadata routes instead of loading full chapter manifests up front. Home shelves should stay bounded to compact card reads and hydrate full titles only for exact
  continue-reading, read-state, or following ids. Use the compact exact-id card projection (`view=card&ids=...`) for
  those activity ids instead of fanning out into individual full title requests.
- The user app has a browser-local return-visit JSON cache in `apps/user-next/lib/persistentJsonCache.js`. Use it only
  through `useMoonJson({persistentCache})` for signed-in home, browse, library, and profile card/preview payloads;
  keep auth, cookies, API keys, requests mutations, title detail, reader state, and admin data live-only.
- The post-login prep helper may warm only one safe signed-in user target at a time: home for `/`, the exact returned
  library/browse card URL, or profile only when returning to profile. It must skip admin and reader return targets,
  admin data, API keys, request mutations, title detail, reader pages, image data, and direct internal service URLs.
- Moon v3 JSON proxy requests should abort their Sage upstream request when the browser disconnects or a newer client
  fetch cancels the old one, so stale home/library refreshes do not keep loading Sage, Vault, or Raven after navigation.
- `/library` is the canonical catalogue route. `/browse` and `/library/:type` should feed the same catalogue client and
  settle into `/library` URL state. Use `q`, `type`, `letter`, `view`, and `pageSize`, debounce URL replacement, keep
  previously loaded cards or rows visible while new results refresh, remember the user's grid/row view locally, and
  load additional chunks with the compact cursor API.
- Catalogue list loading should use the shared user-list leaf primitives for Once UI `Skeleton` and `InfiniteScroll`,
  imported only through direct component paths inside `TitleListLoading.jsx`. Pair automatic loading with a manual
  fallback button, de-dupe appended compact title rows by id, and trust the server compact-card projection to collapse
  catalog aliases before counts and pagination. Avoid inline Skeleton styles that force the Once layout context, and keep
  Once UI JavaScript out of always-mounted shell, provider, navigation, and state-view files. Home may reuse the leaf
  Skeleton primitive for shelf placeholders, but should stay bounded rather than pretending to have infinite shelves.
- User cards have two routes by design: cover/art opens the best reader target from the server-merged `readerTarget`,
  while title/copy opens `/title/:type/:titleId`. If an old duplicate title id appears in saved progress or activity,
  Sage/Vault should resolve it to the canonical title before Moon builds reader links. Avoid nested anchors and keep the
  split accessible.
- Card images should go through `CoverImage.jsx`, preferring `coverThumbUrl` then `coverUrl` and finally a styled
  initial fallback so intermittent upstream image failures do not show broken alt text in the UI. Title heroes use the
  same component. Sage emits a thumbnail URL even when primary artwork is missing; the thumbnail handler resolves the
  first readable page before giving up, without adding chapter hydration to compact card requests.
- For the next Moon speed pass, build a fresh timing table before editing. Watch document load, Next JS/CSS chunk size,
  chrome/session/bootstrap calls, main route payload, admin event-stream startup, image or cover-cache work, and
  downstream Sage/Raven/Vault latency separately so the fix targets the real bottleneck.
- For reader browser QA, open a real `/reader/:type/:titleId/:chapterId` route and exercise webtoon, single, double,
  and manga-double modes. Verify page chunks load ahead before visible, the bottom range does not advance into blank
  pages, failed images can retry, reload honors revisioned cache, and next/previous chapter buttons follow numeric
  reading order.
- Use `services/moon/scripts/report-bundles.mjs` for bundle reports and keep admin route chunks dynamically loaded
  after auth/grant checks. If bundle size is still high, remove always-mounted shell dependencies before trimming leaf
  page code that is already lazy.
- Cover cards should prefer Moon's derived `coverThumbUrl` WebP cache when Sage provides one. The cache is derived
  storage only: Moon fetches Sage-approved cover URLs, converts them with `sharp`, stores WebP files under the Moon
  cover-cache folder, and exposes a rerunnable `Optimize cover images` admin task.
- `lib/coverCache.mjs` owns raster conversion and separate primary/reader cache keys. A failed or absent primary cover
  may use only Sage's same-title, revisioned reader page-zero path through the current authenticated proxy. Recheck the
  authorized source before every cache hit and probe the exact reader page's `/status?rev=` route with the current
  identity before returning cached reader-derived art. Require HTTP 200 and a JSON payload with `ok: true`, `status: 200`,
  `pageIndex: 0`, positive bounded image length, image content family, and `cacheable: true`; HTTP 200 failure envelopes
  never authorize a hit. Only a cache miss downloads/converts page bytes. Denial or broker unavailability fails closed.
  Cover responses are private and require
  revalidation; never restore public immutable caching for reader-derived images. Remote failures have a short retry
  window so recovery can prefer real cover metadata again. No catalog fields, canonical archives, or reader files are
  changed by this derived cache.
- Once UI `1.7.x` makes `compressorjs`, `prismjs`, and `recharts` peer dependencies. Keep the StylePanel bridge lazy,
  avoid root `@once-ui-system/core` JavaScript imports outside that bridge, and run the user build after dependency
  refreshes so peer resolution failures are caught before handoff.
- Bookshelf membership is no longer derived from `media_progress` alone. Moon should treat title/chapter read state as
  the source of truth for started vs completed bookshelf behavior while still keeping progress rows for the active
  reading position.
- Title pages should keep the explicit reader actions visible: mark title read, reset title off shelf, mark chapter
  read/unread, selected bulk read/unread/reset, and per-tag `Like`, `Hide`, or `Clear` actions. They should paint from
  `/api/moon-v3/user/title/:titleId/summary`, load chapter rows through `/chapters` with cursor/pageSize/sort/filter/q,
  and load `/requests` only when the Requests tab opens. Use direct Once UI leaf imports such as
  `@once-ui-system/core/components/Skeleton` or `@once-ui-system/core/components/InfiniteScroll` in the title leaf
  only; do not import the root `@once-ui-system/core` barrel or move Once UI components into always-mounted shell
  files. Bulk selection is "Select loaded" by design, not all matching rows. Resetting a title off shelf clears read
  state, reader progress, and title bookmarks while preserving follows.
- Reader preferences are now centered on the new immersive reader. Store type defaults plus title overrides for
  layout mode, reading direction, page fit, page numbers, and pinned sidebar. Keep legacy `readingMode` accepted as a
  compatibility input while emitting canonical layout fields.
- `/admin/system/logs`, `/admin/system/events`, and `/admin/system/updates` are purpose-built Next pages, not generic
  record-card fallbacks. Keep their refreshes background-only so filters, drawers, and confirmation fields do not
  flash or reset.
- `/admin/system/logs` must only read allowlisted, server-redacted Docker log tails through Moon -> Sage -> Warden.
  Never add browser-direct Docker, Warden, or raw secret log access.
- `/admin/system/events` should use Vault's durable event log with brokered filters and a detail drawer. Preserve the
  selected event and filters during live refreshes.
- `/admin/system/updates` is an actionable Moon surface that checks or starts managed-service update jobs through Sage.
  Viewing requires `system.read`; check/install actions require `system.root` plus the typed confirmation
  `UPDATE SCRIPTARR`.
- `/admin/system/tasks` is the scheduler surface for Sage-owned maintenance jobs. Keep it Radarr-style and dense:
  enabled state, free cron expression, timezone, next-run preview, manual run, last-run status, and recent history.
  Refresh quietly so cron drafts and focused controls are never wiped by SSE.
- `/admin/system/status` is the grouped endpoint matrix. Initial load should use Sage's lightweight registry/status
  payload; only the explicit check action should call the expensive live GET probes. Show auth-gated reads as
  protected and keep mutation endpoints visible but clearly marked as not probed. Warden bootstrap and runtime details
  belong in `/api/moon-v3/admin/system/status/runtime`, hydrated after the matrix paints.
- `/admin/settings` is the general Settings hub. Keep branding, logo upload or remove, database summary, credits,
  support links, toast notification preferences, Raven VPN, metadata providers, download providers, Raven download
  runtime, request workflow, and Discord basics there. Do not drift AI controls back into this page. Keep section
  drafts protected from background refreshes while dirty, and use the explicit Moon v3 settings save routes for
  Settings-owned forms. The Raven active title-download field should be numeric, constrained to `1` through `6`, and
  should surface a saved-but-not-live warning if Raven reload fails. Show Raven VPN runtime capability, settings
  freshness, `armed / idle`, and protected state from the secondary `/api/moon-v3/admin/settings/runtime` payload
  instead of blocking the saved settings response on Raven, Vault overview, or Portal runtime work. The Settings VPN
  test button must call Moon -> Sage -> Raven rather than reaching around the browser-safe broker path.
- `/admin/settings/database` is a hidden-from-nav full page opened only from Settings. Keep it Moon -> Sage -> Vault,
  require database grants through the route model, show redacted/paginated rows, and allow editing only the validated
  settings JSON path the broker exposes.
- Use the shared `AdminToastProvider` for admin action results, async jobs, and live admin events. Page-local toast
  stacks should only be introduced for isolated surfaces that cannot sit under the admin provider.
- Admin live transport should be shared through the provider. Pages register event domains and stale callbacks instead
  of opening their own `WebSocket` or `EventSource` connections.
- `/admin/system/ai` is the dedicated Oracle, LocalAI, and AI tooling page. Keep provider, provider-specific model
  dropdown, temperature, masked key state, LocalAI profile/image controls, manual install/start/remove actions,
  lifecycle progress, health/status, completion toasts, test prompt, tool toggles, assistant prompts, and confirmable
  proposals here instead of drifting those controls back into the main Settings page. Model options must come through
  Moon -> Sage -> Oracle, not browser-direct provider calls. LocalAI actions now control Oracle's embedded runtime and
  model cache, not a standalone sidecar. Keep saved Oracle/tool/proposal state on the fast AI page payload and hydrate
  optional Oracle or LocalAI runtime probes from the secondary AI runtime route.
- `/admin/system` also owns the root-only content reset maintenance flow. Keep it two-step, confirmation-gated,
  same-origin, and honest about what will be deleted: content-side requests, progress, read state, follows, bookmarks,
  Raven catalog state, Raven task state, and managed Raven download folders only.
- `/admin/discord` should surface Portal capability state honestly: command runtime, command sync, onboarding
  availability, fallback and per-library release notification channel ids, update notification channel id, Noona
  mention-chat enable state, allowed channel ids, memory counts and clear actions, Appa enable/review/correction
  controls, Appa command role gates, redacted Appa review audit, Noona trivia channel/scoring/schedule settings, last
  mention-chat time/error, and the last meaningful runtime error should all be visible without forcing the admin to read
  logs.
- Keep Noona mention-chat controls operational rather than decorative: the page should save the `portal.discord.noonaChat`
  settings object, make `publicReplies` visible but fixed, keep memory review counts clear, and call the Sage memory
  clear route through Moon's same-origin API. User eligibility belongs in `/admin/users` via `Member-AI` or
  `use_noona_chat`; do not present `/chat` role ids as the Noona chat gate. Do not call Portal, Vault, or Oracle
  directly from the browser.
- `/admin/library` should stay dense and operational, closer to Sonarr's series index than to a marketing gallery.
  Favor sortable status, release, coverage, and path information over oversized cards.
- `/admin/library/:type/:titleId` is the admin drill-down companion to that dense index. Keep it operational and
  Sonarr-inspired: hero summary up top, then requests, Raven task state, and chapter-level release or archive detail
  below instead of a reader-style consumer layout.
- That admin title drill-down now also owns the source-repair UX. Keep alternate concrete provider targets, coverage
  previews, warning chips, and the safe replacement queue action behind Moon -> Sage -> Raven instead of bypassing the
  broker or exposing destructive delete-first flows in the browser.
- `/admin/mediamanagement` is the dedicated Raven naming surface. Keep one fallback naming profile plus per-type
  profiles for manga, manhwa, manhua, webtoon, comic, and OEL in sync with the brokered `raven.naming` payload.
- `/admin/calendar` should consume real release entries, not just task history. Prefer chapter release dates captured
  from Raven's provider scrapes plus metadata enrichment, add one completion marker for finished titles with fallback
  dates, and keep undated completed titles visible in the summary instead of dropping them silently.
- `/admin/requests` should surface the saved metadata, metadata-site links, merged tags, linked Raven task state, and
  the resolve path for `unavailable` requests instead of assuming every request is immediately approvable.
- `/admin/requests` now also owns the source-pick and override path for requester metadata picks. Moderators can
  replace metadata or download selections before they approve or resolve the request. The page is a moderation inbox,
  not a raw table: default to Needs review, keep active request edits stable across live refreshes, and require a
  moderator comment before calling the deny route. Bulk actions are limited to refresh-source and deny; approvals stay
  per request so staff make one source decision at a time.
- Request drawer state should reset only when the selected request id or revision changes. Use the locally selected
  metadata/source when computing approve and resolve button state, auto-select a single concrete candidate for review,
  and pass `expectedRevision` on admin mutations so stale actions surface clean 409 conflicts.
- `/admin/wanted/metadata` is the canonical metadata repair surface. Keep `/admin/wanted/metadata-gaps` as a redirect
  only, search provider matches through Sage with the library id, and apply selected matches through Raven identify.
- `/admin/wanted/missing-content` is the coverage and quality repair surface. Keep `/admin/wanted/missing-chapters`
  as a redirect only, show missing chapters, possible missing pages, damaged chapters, and bad-source summaries, and
  keep repair candidates plus staged replacement queueing brokered through the existing library repair routes instead
  of adding browser-direct Raven calls.
- `/admin/users` now owns the group-based access model. Keep the protected owner visible but read-only, keep one
  required default onboarding group, and treat group assignment as the way to make moderators or other admins instead
  of reviving flat role toggles. Use the domains payload as the source of truth for the grant matrix.
- `/admin/activity/queue` is now the live Raven queue board. Keep it card-based, split into `Running`, `Queued`, and
  `Needs attention`, subscribe through the shared admin live stream, and re-fetch the queue payload on relevant events
  instead of trying to hand-reconcile every raw event in the browser.
- Keep durable AVIF type runs separate from Raven title-task cards. `/admin/activity/queue` may show active type-run
  summaries in a dedicated panel, and `/admin/ingest` should show active or recent type-run summaries above backlog
  rows, but type runs must not receive title-task retry, remove, or priority controls. They may show Raven's dedicated
  resume/cancel run controls, fair-scheduler labels such as Running current title or Waiting for worker slot, current
  title text, queue position, last progress, and credible ETA. `/admin/ingest` should use the lightweight overview
  polling route while durable type runs are active and refresh the backlog table less often. Refresh badges should say
  `Live`, `Backup refresh`, `Updating`, or `Showing data from ...`; reserve `Degraded` for actual transport and HTTP
  failure states. Queue pages should subscribe to both `activity` and `import` events because they render AVIF runs.
- Keep `Needs attention` recovery-only. Do not let unrelated admin or system events such as service restarts leak into
  that section.
- Preserve the interaction lock around queue controls so live refreshes do not collapse the priority select or destroy
  in-progress edits. Apply one trailing refresh after the control blurs or the action completes.
- Queue controls belong on the cards. `activity.write` can retry, remove failed or stale queued work, cancel all
  queued work, remove all removable recovery items, reprioritize, and reorder queued work, while `activity.root` is
  required to cancel running tasks or bulk-cancel all running work.
- Queued cards should not show ETAs. Running cards can show download speed and active ETA only when Sage or Raven
  supplies credible values. Do not invent fake transfer rates or fake timing in the browser.
- Queue active-slot totals should use the configured Raven title-download limit from Sage, while the queue page itself
  stays display-only for that setting.
- Moon's shared admin event feeds now come from `/api/moon-v3/admin/events` and `/api/moon-v3/admin/events/stream`.
  Those routes are same-origin, Sage-backed, and domain-scoped, so pages such as `/admin/users` and `/admin/requests`
  can subscribe with their own route-family grants instead of requiring blanket system access.
- Keep the brokered `Auto approve and download` setting in Moon admin aligned with Sage's high-confidence-only
  behavior. Moon should present it as an optimization toggle, not as a promise that every request will skip review.
- `/admin/system/api` is the admin control point for Moon API keys. Keep system-key CRUD, permission-group assignment,
  user-key audit, and Swagger/OpenAPI links same-origin, Sage-backed, and free of direct internal service calls.
- `/profile` owns user-level API key creation and revocation for signed-in readers. Keep those keys account-scoped and
  focused on reader sync rather than admin access.
- `/api/public/*` should keep returning `coverUrl`, selection tokens, and the external guardrail metadata that trusted
  automations need to avoid NSFW, duplicate, or already-active downloads.
- The signed-in Moon shell should prefer the Discord-backed `avatarUrl` when it exists and fall back to initials
  instead of leaving the admin identity surface text-only.

### Source metadata views

Reader edition and grouped-tag details load on demand from the authenticated title metadata endpoint. Admin evidence compares retained provider facts with a fresh Raven source read through Sage. Bulk metadata recovery requires the configured owner plus activity-root access, captures a durable request/approval identity and prepares skipped plans without continuing the run. A retry after reload reuses a pending request ID reported by status.

`ChapterRepairPanel` is a leaf of Missing Content. Its stable request receipt survives interrupted acknowledgements
for the same title and sorted selection. Use the existing shared admin event stream for observational progress; do not
add polling or browser-direct internal calls. Repair is library root, progress is library read.

Unacknowledged chapter-repair receipts live in bounded, actor/title-scoped session storage so drawer remounts and
reloads reuse the same mutation identity. Validate restored scope and IDs, store before POST, and clear only after
acknowledgement. This stores mutation identity only, not admin response payloads or credentials.

Use the user app’s AppLink at shared card/button surfaces that can target `/reader` or `/admin`. Cross-app destinations use native anchors; same-user-app routes retain Next Link navigation. Validate the actual click from the catalogue to a readable chapter, not only a direct reader URL.

Missing Content art must use coverThumbUrl before raw provider artwork so the authenticated proxy can fall back to the first logical page. Keep repair receipt text wrapped and display chapterNumber instead of provider UI decorations embedded in raw labels.

## Catalogue reliability

The Concept A catalogue uses `catalogue-overview.css` and dedicated cover cards; shared legacy `TitleCard` consumers are unchanged. The route-scoped wide shell shares Home's 2560px cap. New visits default to Grid; explicit URL and saved view preferences retain priority. `catalogueCardState` uses `ingestedChapterCount`, never archive coverage, and falls back to title details when no readable authorized target exists. Partial preparation does not disable ready chapters. The lazy native-dialog Info panel reads only the selected compact card and must not fetch full title state, source details, or chapter manifests. Close it on filter/account changes or access denial; retain native focus containment, Escape, and opener restoration.

Publisher artwork returned as `application/octet-stream` requires JPEG/PNG/WebP signatures plus a successful Sharp decode under the existing byte/pixel bounds. HTML, SVG, corrupt images and image bombs remain rejected. Cover corrections write only artwork metadata and preserve chapter rows, manifests and files.

`CataloguePageClient` debounces requests by 250 ms and owns URL `q`, `type`, `letter`, `sort`, `view`, and `pageSize`. Grid/row changes preserve loaded cards. `useMoonJson` supports opt-in payload validation, a 15-second catalogue deadline, and manual live invalidation. Data URL/user ownership fences persistent cache writes. Only successful complete pages can produce an empty state.

Catalogue live events set a dirty indicator; explicit Refresh replaces the first page. Appends require an exact current request and advancing matching cursor, and cannot reset the accepted prefix on failure. Authentication/permission failures clear protected results. Keep the mobile A–Z panel inline and keyboard-accessible.

### Bounded read recovery

`apps/shared/readRecovery.js` owns a maximum of three attempts within 20 seconds for chrome bootstrap, title summary/chapters, and reader session/page-metadata GETs. Abort old requests on navigation; preserve request epochs and chapter revisions. Never retry mutations or image-byte authorization through this policy. Bootstrap HTTP failures must remain unavailable, not signed out. HTTP 401 and 403 (including bootstrap authFailure envelopes) are terminal; only 401 starts login. Failed chapter-session promises are evicted so an explicit retry can succeed. Visible content may remain during transient refresh failure, but no cache entry substitutes for current server authorization.

## Responsive home and reading generations

HomeOverview owns the four-library composition and home-overview.css its 1280/768px breakpoints and 2560px cap.
Use real compact cards, four per type; card art opens readerTarget and title text opens details. Extra configured
types remain available. The home payload is not persisted in the browser cache.
User and reader API helpers capture a page-lifetime readingGeneration and forward X-Reading-Generation through
Moon. A changed generation or READING_STATE_RESET clears only the user JSON cache and reloads (old reader tabs return home to avoid automatic zero-page autosaves); never update an
old pending mutation to the new generation or replay it. Cover requests keep exact authorization and never fall
through from a denied thumbnail to a raw provider URL. Cold conversion is coalesced and capped at two jobs.

## Reader tracking pages

My Requests and Following share small tracking components, URL-owned filters, and native modal focus handling. Title search loads only when requested. All mutations use Moon’s same-origin JSON client; dashboard payloads are not placed in persistent browser caches. Keep previous compact rows during refresh, protect duplicate actions, and retain retry states. Mark-seen requests submit the rendered per-title snapshot, never a fresh global maximum. Following uses existing cover authorization and reader-target links.

## Request progress

RequestCard expands participant history on demand. Refresh visible active cards every 30 seconds and retain expansion, filters and drafts. Use measured chapter counts only.

## Request review

Use string row keys for numeric request IDs. The inbox isolates resolver state by ID and revision. The request wizard uses work notices for both search and submit.

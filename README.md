# Scriptarr

Scriptarr is a self-hosted manga and comics stack rebuilt for 3.0. `Noona` now only refers to the Discord bot and AI
persona while the product, services, storage, images, and docs all use Scriptarr naming. Reader-facing screens and
public Discord messages use the configured site branding; service codenames stay for admins, diagnostics, and
architecture notes.

Warden bootstraps the stack, Moon is the user and admin surface, Sage is the browser-safe and first-party internal
broker, Vault owns shared MySQL-backed state plus cache or job brokerage, Raven handles downloads plus metadata, Portal
handles Discord, and Oracle provides optional AI chat plus bounded Sage-governed assistance.
Long-running service work is intentionally bounded: caches, public-selection tokens, proxy streams, admin polling,
Discord queues, AI runtime jobs, Docker command output, and downloader subprocesses should time out, evict, or cancel
cleanly instead of retaining stale memory or file handles.

## Service Map

Local Node.js development requires Node 22.19.0 or newer. The Docker images include their supported runtimes.

- `scriptarr-warden`: bootstraps the stack, parses the URL-first MySQL contract, owns `scriptarr-network`, and plans
  GPU/runtime flags for managed services
- `scriptarr-mysql`: durable shared datastore for Scriptarr when `SCRIPTARR_MYSQL_URL=SELFHOST`
- `scriptarr-vault`: auth, permissions, settings, secrets, cache, requests, sessions, progress, and generic job broker
- `scriptarr-sage`: Moon-facing auth plus the only supported first-party internal HTTP broker
- `scriptarr-moon`: same-origin installable user app at `/`, type-scoped native reader routes under `/reader/<type>/<title>/<chapter>`, and Arr-style admin app at `/admin`
- `scriptarr-raven`: Spring Boot Java 24 downloader, library, metadata, and PIA/OpenVPN-aware download engine
- `scriptarr-portal`: Discord onboarding, requests, notifications, subscriptions, Noona trivia, public Noona mention
  chat, and Oracle bridge
- `scriptarr-oracle`: FastAPI Python service that starts disabled, defaults to OpenAI config, and can optionally run
  embedded LocalAI with a persistent model cache

## Docker Images

### Multi-host installations

Warden can assign services to explicitly configured hosts instead of assuming that every service is a local sibling.
Keep Moon, Sage, Vault, MySQL, and Raven together when minimizing reader traffic is the priority. Oracle and Portal can
run on a GPU host with a local Warden agent, while the primary Warden aggregates status and routes service updates.
Remote control uses mutually authenticated TLS and an explicit host allowlist; Docker sockets remain local.

An optional ingestion worker can convert canonical CBZ chapters into WebP on a second host while downloads and
library storage stay on the primary host. Oversized pages keep their full resolution and original reading positions;
existing AVIF chapters remain readable during migration. See [ServerAdmin.md](ServerAdmin.md) for worker placement,
certificates, restricted LAN access, resource limits, and recovery.

Scriptarr no longer ships a compose-based deployment path in this repo. Each first-party service has its own
`Dockerfile`, and the supported helper scripts are:

- `npm run docker:list`
- `npm run docker:build`
- `npm run docker:push`
- `npm run docker:publish`

Published images target `docker.darkmatterservers.com/the-noona-project/scriptarr-<service>:<tag>`.

The supported runtime install path is to manually start only `scriptarr-warden`. Warden runs as its own container with
the Docker socket bind plus its `warden/logs` and `warden/runtime` mounts, then reconciles Moon, Vault, Sage, Raven,
Portal, Oracle, and optional managed MySQL for you. On Linux and Unraid hosts, also bind the full
`SCRIPTARR_DATA_ROOT` path back into the container at the same absolute path so Warden can prepare the storage tree
directly while it reconciles the sibling containers. See [ServerAdmin.md](ServerAdmin.md) for the full container
contract and the recommended `docker run` shape.

Fresh installs no longer seed demo titles into the reader library or download catalog. The user and admin library views
stay empty until the library importer has real titles to surface.
Moon admin now uses a denser Arr-style series index at `/admin/library` and exposes a dedicated
`/admin/mediamanagement` page for Raven naming profiles instead of burying file-management controls inside the generic
settings screen.
Raven now stages active work under `downloading/<type>/...` and promotes completed library content into
`downloaded/<type>/...` inside the Raven downloads tree.
Raven also supports old-style chapter and page naming templates behind the internal `raven.naming` setting while
keeping the current title-folder layout stable for rescans.

Those naming settings are now profile-based by library type, so manga, manhwa, manhua, webtoon, comic, and OEL
downloads can each use their own archive and page format while still sharing the same Raven rescan logic.

Storage migration copies can run during a configured overnight window while downloads remain paused. The server
enforces the daytime pause independently of Codex; final verification and cutover are still required before downloads
resume. See [ServerAdmin.md](ServerAdmin.md#optional-overnight-storage-migration) for scheduling and recovery.

Fresh installations can use `SCRIPTARR_MEDIA_ROOT` to store downloads and reader assets separately from application
data. An array-only media destination lets new content land directly on the array without a later migration.

Moon requests and admin add-title now use a metadata-first intake flow. Readers pick one exact metadata result first,
Scriptarr stores that metadata snapshot with the request, and staff choose the concrete Raven source later during
approval unless Sage auto-approves a high-confidence match.
That intake is now edition-aware and grouped by concrete download target, so duplicate metadata rows collapse into one
requestable result while real variants such as plain vs colored editions stay separate when the provider exposes
different series URLs.
Web request creation now lives only in `/myrequests`, where signed-in readers search raw metadata rows, pick the
exact metadata result they want, optionally leave notes, and submit a moderated full-title request. Admins then choose
the concrete download source from `/admin/requests`, unless the optional `auto approve and download` setting lets Sage
queue one high-confidence source automatically. If Scriptarr cannot find a source yet, it saves the request as
`unavailable`, re-checks it every 4 hours, DMs the requester when the title moves back into admin review, and expires
it after 90 days if it still cannot be matched.
Moon admin `/admin/users` now also runs on a group-based access model instead of a flat role toggle. The bootstrap
owner stays protected outside normal reassignment, while everyone else receives one or more reusable permission groups
with admin route-family `read`, `write`, or `root` grants plus baseline user capabilities. Scriptarr seeds `Member`
as the no-AI opt-out group, `Member-AI` as the default group with Noona chat access, plus `Moderator` and `Admin`,
keeps exactly one default onboarding group for new or returning Discord sign-ins, and now
backs admin activity feeds with a shared durable event log plus same-origin WebSocket updates, with SSE and backup
refresh still available when a proxy cannot upgrade the connection. The Users page is a dedicated
access-control console with search, filters, a protected owner state, group assignment drawers, and a grant matrix
editor instead of a generic records view.
Raven now keeps WeebCentral first by default, exposes MangaDex as a second normal download-provider option, and enables
Anime-Planet ahead of MangaUpdates as a scrape-based metadata source for aliases, summaries, and lifecycle hints.
The admin app also exposes a dedicated Discord page at `/admin/discord` for guild workflow settings, onboarding
template or channel management, per-command role gates, a fallback release channel plus optional per-library release
channels, GitHub update-summary posts, Noona trivia, public mention-chat settings, Noona memory review or clears,
optional Appa admin/reviewer settings, and Portal runtime visibility without exposing Discord credentials.
Scriptarr's user app now runs as an embedded Next.js App Router frontend with a megamenu header, avatar profile
controls, and a simple footer, while the fullscreen reader runs as its own embedded `/reader` Next app.
Signed-out browser navigations now land on the dedicated Moon `/login` front door first, with the original route kept
in `returnTo`. Discord returns to a small Moon callback loader, which completes the session through a same-origin POST
before redirecting; the page does not render OAuth codes, state, cookies, or session tokens. The login page starts
Discord OAuth through Moon's same-origin start route, then runs a bounded post-login warmup only for the exact safe user
payload the target needs: home for `/`, the returned catalogue URL for `/library` or `/browse`, and profile data for `/profile`;
admin return targets skip that user-data warmup so staff do not wait on home shelves before reaching admin.
Moon keeps protected and personalized HTML out of service-worker caches; only versioned static assets and revisioned
reader page/chunk responses are cached. User, reader, and admin client shells also redirect stale signed-out client
navigations back to `/login` instead of rendering protected app chrome or in-app sign-in cards. Temporary auth-broker
delays keep any already-known signed-in chrome visible, retry bootstrap with bounded backoff, and surface a delayed
session state instead of forcing another login. The login page follows that same retry rule, so a fresh post-callback
session is not treated as signed out just because one chrome auth check was slow. Existing Discord users get their
Vault session from the already-loaded user record; profile freshness updates run fail-soft afterward so a slow avatar or
username write cannot bounce a valid login.
That reader supports webtoon, single-page, double-page, and manga-double layouts, LTR/RTL direction, page-fit controls,
keyboard/touch/controller navigation, and still persists Moon-native progress plus bookmarks behind the same typed
reader routes.
Reader diagnostics now measure fetch, decode, preload, retry, and caught-buffer timing locally, while durable admin
events keep only redacted slow/retry summaries.
Moon admin calendar is now backed by Raven chapter release dates captured from provider scrapes plus metadata
enrichment, and completed catalog titles get a dated completion marker when chapter dates are missing so finished
series are not silently dropped from the calendar.
Raven keeps CBZ chapters canonical under `downloaded/<type>/...` and requires validated reader pages under
`ingested/<type>/<titleId>/<chapterId>/` before new chapters become available. Worker-enabled deployments produce
WebP, with existing AVIF supported during migration. Moon admin keeps manual CBZ import at
`/admin/import` and reader-page backlog or retries at `/admin/ingest`; `/admin/library` links directly to both tools
and can retry ingest for titles that are not reader-ready. `/admin/ingest` and `/admin/activity/queue` also show
bounded durable type-run summaries so large background rebuilds are visible without loading every child title task.
The admin `Start / rebuild all` action is an ingest-only clean restart: it supersedes active rebuild runs, keeps catalog
and CBZ data intact, starts fresh runs OEL-first with balanced Raven title lanes, and collapses duplicate active
same-type runs back to one visible survivor after recovery.
Moon admin also exposes `/admin/system/api` for trusted automation settings, system-level API keys with assigned
permission groups, personal-key audit, and same-origin Swagger or OpenAPI links. Signed-in readers can create their
own user-level API keys from `/profile` when they want external readers or trackers to sync only their account data.
Moon admin `/admin/settings` is now the general settings hub for site branding, WebP logo upload, database size
summary, toast notification preferences, credits, support links, and compact inline essentials such as Raven VPN,
metadata providers, download providers, request workflow, and Discord basics. The database summary links to
`/admin/settings/database`, a Settings-only database explorer that requires database grants, redacts sensitive values,
and limits edits to validated settings JSON instead of exposing arbitrary SQL. Settings-owned saves now use explicit
Moon v3 settings routes, preserve dirty section drafts during background refreshes, and keep AI controls isolated under
`/admin/system/ai`.
Moon admin's System area now has purpose-built Next pages for operational automation too: `/admin/system/tasks`
manages allowlisted cron schedules and manual runs, `/admin/system/status` shows the grouped endpoint matrix with safe
read probes, and `/admin/system/ai` owns Oracle plus optional LocalAI settings, long-running LocalAI progress, test
prompts, and Sage-governed AI tools that require admin confirmation before operational actions run. The AI page paints
saved settings first, then hydrates optional Oracle and LocalAI runtime state so a slow AI provider does not block the
admin shell.

Scriptarr is maintained by [The Noona Project](https://github.com/The-Noona-Project/Scriptarr), with community support
available on [Discord](https://discord.gg/HMYHT8KD5v).

For end-to-end Docker verification, use:

- `npm run docker:healthcheck`
- `npm run docker:test`
- `npm run docker:test:teardown`

## First Boot

1. Start the `scriptarr-warden` container with the Docker socket bind, `SUPERUSER_ID`, and the host data root Warden
   should use for managed service storage. On Linux and Unraid, also bind that host data root back into the container
   at the same path.
2. Provide the Noona Discord bot token as `DISCORD_TOKEN`. Optionally provide
   `SCRIPTARR_APPA_DISCORD_TOKEN` and `SCRIPTARR_APPA_DISCORD_CLIENT_ID` when you want Appa as a separate admin bot.
3. Set `SCRIPTARR_MYSQL_URL` to `SELFHOST` for managed MySQL or to `mysql://...` for an external database.
4. Optionally set `SCRIPTARR_MYSQL_USER` if you want to override the managed app user or supply a username that is
   missing from the external MySQL URL.
5. Watch the Warden logs while it reconciles the sibling containers. First boot now surfaces when Docker is creating or
   downloading the managed images.
   Docker health checks now report `healthy` for Warden plus the managed services once each container settles.
6. Open the Scriptarr web app, confirm `/login` shows first-owner setup readiness once bootstrap data arrives, and use
   Discord login to claim the first owner session. The visible sign-in action is rendered by `/login` immediately and
   then uses Moon's same-origin `/api/moon/auth/discord/start` route.
7. Copy the callback URL surfaced by the stack into the Discord developer portal.
8. Finish branding, logo, notification, integrations, library, metadata, download-provider, VPN, Oracle, moderation,
   and managed-service update settings in the admin app.
   If you use the Discord bot runtime, finish the guild id, onboarding, superuser id, and per-command role mapping in
   `/admin/discord` before syncing slash commands. Enable the Discord application Message Content intent too when you
   want Noona mention chat or trivia guesses to work; the code can request the intent, but Discord must allow it.

## Key Contracts

- Browser traffic stays behind Moon. Browsers should not call Warden, Vault, Raven, Portal, Oracle, or LocalAI
  directly.
- Live browser updates also stay behind Moon: the browser opens Moon's same-origin WebSocket, Moon bridges internally
  to Sage with a service token, and durable event state remains in Vault through Sage.
- Users can create and track requests in Moon and Discord, but Raven only receives approved work.
- Moon user requests and Moon admin add-title now share one metadata-first intake engine. User and Discord requests
  persist the selected metadata first, admins pick download sources during approval, and unavailable requests can be
  re-resolved later instead of being dropped.
- Web request creation now lives in `/myrequests`, and Discord `/request` now uses the same metadata-only requester
  flow instead of a single fuzzy picker or a requester-side source choice.
- Vault now enforces one active request per concrete work identity, so duplicate submissions that resolve to the same
  provider target cannot create parallel active requests.
- Vault now also persists reusable permission groups, user-group assignments, and the shared durable event log that
  powers `/admin/users`, `/admin/requests`, `/admin/system/events`, and other live admin timelines.
- Moon admin Wanted now has dedicated Missing Content and Metadata pages. `/admin/wanted/metadata` is the canonical
  metadata repair route, while the old `/admin/wanted/metadata-gaps` path redirects there. Metadata applies through
  Sage into Raven's identify flow. `/admin/wanted/missing-content` is canonical for chapter gaps, damaged pages,
  partial chapters, and bad-source summaries; the old `/admin/wanted/missing-chapters` path redirects there.
- The admin permission model includes a `database` domain. Owners bypass it, while non-owner admins need database
  grants before they can open the redacted DB explorer under `/admin/settings/database`.
- Duplicate request attempts now attach the requester to a hidden waitlist instead of creating a second visible row.
  If the title is already in the library, Scriptarr links directly to the title page. If the title is already queued,
  Scriptarr blocks the duplicate row and sends a Discord DM when the title becomes ready.
- Portal now owns a real Discord command runtime again. Noona handles reader-facing `/search`, `/request`,
  `/subscribe`, public mention chat, trivia status/leaderboards, release posts, update posts, and requester DMs. When
  Appa is enabled with its own Discord token/client id, Appa owns admin `/ding`, `/status`,
  `/ingest type:<library-type>`, `/downloadall`, `/trivia start|stop`, `/discord inspect|testpost`, admin mentions,
  and serious corrections. If Appa is disabled or fails, Noona keeps the legacy single-bot admin fallback.
- Public guild mention chat is now optional in `/admin/discord`. When enabled, users can say `@Noona Ai are you alive?`
  in allowed guild channels and Portal will reply publicly through Sage. User eligibility is managed from `/admin/users`
  through `Member-AI` or another group with `use_noona_chat`; `/admin/discord` controls enablement, channels, memory,
  and runtime settings, not the Noona user gate. The flow ignores unmentioned chatter, bots, wrong guilds, and empty
  prompts, and keeps trivia message handling separate so one Discord message is not processed twice.
- Scriptarr bundles default Discord avatar assets for Noona and Appa. Portal can apply the configured bundled avatar
  when the bot has no custom avatar, while Sage gives Noona read-only visual context so she can answer what she and
  Appa look like without storing image data in chat memory.
- Appa review is optional. Noona replies first; Sage then asks Oracle for a structured Appa review and Portal posts an
  Appa correction only for serious public-chat issues such as leaked secrets, unsafe action claims, admin-boundary
  mistakes, or clearly wrong operational facts. Review and correction-delivery events are redacted durable audit
  entries, not full transcripts. When an admin mentions Noona and Appa together in a configured Appa channel, Portal
  keeps that same order and then lets Appa post its own answer after the review. If Noona falls back because AI is
  unavailable, Appa still answers with that safe context.
- The DM-only `downloadall` flow now stays provider-browse first but resolves metadata before queueing each title. It
  now uses a global DM slash command as the supported path: `/downloadall run ...`, `/downloadall status ...`,
  `/downloadall continue ...`, `/downloadall cancel ...`, and `/downloadall help`. Every run is durable now, including
  single concrete type plus single `titlegroup` requests, so Portal can DM delayed summaries and continuation prompts.
  Multi-batch selections pause after the configured `groupsize` batch count; paused summary DMs get check/cross
  reactions so the owner can continue or cancel without typing the command. Portal still keeps the old raw DM text
  form as a legacy best-effort fallback, but that path also creates a durable run.
- Appa `/ingest type:<manga|manhwa|manhua|webtoon|comic|oel>` previews the selected library type, shows title count
  and Raven hardware state, then requires a five-minute confirm button before Sage starts Raven's durable
  `raven-library-ingest` AVIF rebuild from existing canonical CBZ archives. Empty previews do not expose a run
  button, and confirm clicks are acknowledged before the slower Sage/Raven work starts.
- The bulk flow only queues titles with one confident metadata match and reports already-active, completed,
  already-current, adult-content, no-metadata, ambiguous-metadata, invalid-source, appended, and failed outcomes back
  in the Discord DM summary. Completed library titles are skipped, in-progress titles append only missing or new
  chapters, and `nsfw:false` still requires explicit WeebCentral `Adult Content: No`. That owner-only command is
  intentionally locked to WeebCentral and will fail fast if WeebCentral is disabled.
- Moon's canonical `/library` catalogue uses compact paginated title-card APIs with remembered grid/row views,
  Skeleton loading, and InfiniteScroll; `/browse` stays as a compatibility entrypoint. Title pages now load a summary
  first, chapter rows through paged InfiniteScroll, and requests only when the Requests tab opens. Cover art is
  converted into a derived Moon WebP cache on demand, and `/admin/system/tasks` includes a rerunnable cover
  optimization action to prebuild missing or stale cached covers.
- Portal now prefers a minimal Discord runtime over going fully dark when privileged intents are unavailable, so slash
  commands and DMs can stay online while onboarding is shown as degraded in Moon admin.
- Discord `/subscribe` reuses Moon's shared follow store, so Moon and Discord notifications stay aligned instead of
  creating parallel subscription data.
- Portal now sends requester Discord DMs when a moderated request is approved, denied, or completed, reusing the same
  title art and Moon links the rest of the stack exposes.
- Portal can also post completed downloads to the configured Discord release channels from `/admin/discord`.
  The fallback release channel can be overridden per library type, and posts are grouped by library type and title with
  Moon read links, a `+N more` count, and one acknowledgement only after every Discord channel send in the digest
  succeeds.
- Portal can also post Noona-written GitHub update summaries to a separate update channel from `/admin/discord`.
  Sage checks `The-Noona-Project/Scriptarr` during the scheduled or manual update-check task, asks Oracle for the
  summary, retries instead of posting a degraded or disabled AI fallback when AI is unavailable, and exposes stable
  `update:<latestSha>` notifications that Portal acknowledges only after Discord accepts the message. The post keeps
  Noona's summary once in the embed and keeps raw commit details behind the compare/admin links.
- Noona trivia is configured from `/admin/discord`. Portal posts sanitized title-summary clues in the configured
  channel, accepts public guesses, awards XP for exact, alias, URL, and tolerant fuzzy matches, and posts leaderboards
  after rounds plus scheduled daily, weekly, and monthly windows. Oracle can advise only borderline guesses when AI
  matching is enabled; deterministic matching keeps rounds moving when AI is offline.
- Noona mention memory is stored as capped Vault settings summaries, not raw transcripts. Users can say `remember that
  ...`, `forget that`, `forget me`, or `what do you remember about me?`; admins can review counts and clear user or
  server memory from `/admin/discord`. The memory layer rejects obvious secrets, tokens, passwords, API keys, sessions,
  and credentials.
- Portal also sends DMs when duplicate blockers attach a user to the ready-notify waitlist, when an unavailable
  request later finds a source, and when an unavailable request expires after 90 days.
- Sage and Moon now treat admin events as a first-class brokered contract. Browsers read event history, WebSocket
  updates, and fallback SSE updates only through Moon-owned routes, while async service state changes append immutable
  summaries into Vault instead of building page-specific ad hoc timelines.
- Moon admin uses one shared toast provider for action results, async jobs, and live admin event stream updates. Global
  defaults live in Vault settings and individual admins can keep personal notification overrides.
- Raven now merges metadata-provider tags plus download-provider tags into one canonical tag set for library titles,
  admin review, browse/search, and personalization surfaces while preserving internal source attribution for debugging.
- Moon home personalization now blends explicit tag likes or dislikes with inferred taste from read history, follows,
  and the active bookshelf. Bookshelf membership is driven by durable title and chapter read state, so readers can mark
  a full title or one chapter read/unread, reset a title off shelf, bulk-update selected chapters, and let completed
  series fall off the shelf until new chapters appear.
- Moon admin now exposes a root-only content reset preview plus execute flow under `/admin/system`. That reset clears
  requests, work locks, progress, follows, bookmarks, Raven catalog state, Raven task state, and managed
  `downloading/<type>` plus `downloaded/<type>` content while preserving users, permission groups, sessions, settings,
  secrets, and durable events.
- Vault is the only supported broker to the shared MySQL database.
- Vault keeps auth/session reads on indexed MySQL paths. It creates session and role indexes idempotently, checks
  session TTLs during token lookup, and prunes expired sessions from startup plus a periodic background task instead
  of deleting on every auth check.
- Sage is the supported internal HTTP hop between first-party services. Direct internal exceptions are limited to
  Vault -> MySQL, Warden -> Docker or host runtime, Oracle -> OpenAI or LocalAI, and Raven -> external source,
  metadata, or VPN providers.
- Warden owns one shared internal Docker network named `scriptarr-network`. Moon is the only first-party service
  exposed publicly by default.
- Warden is not published publicly by default outside the test stack. Admins should talk to the stack through Moon
  unless they are debugging from inside the managed Docker network.
- LocalAI is optional for overall stack health and is not installed on first boot.
- Oracle starts disabled and OpenAI-first. When LocalAI is selected, Oracle now runs an embedded OpenAI-compatible
  LocalAI runtime inside the `scriptarr-oracle` container instead of relying on a standalone sidecar.
- Warden still plans the Oracle container mounts and GPU flags. NVIDIA installs should give `scriptarr-oracle`
  `--runtime nvidia --gpus all`, NVIDIA compute/utility driver capabilities, and optional explicit `/dev/nvidia*`
  device bindings only on hosts that require and expose those paths, while CPU-only hosts should keep AI degraded
  without making the stack unhealthy.
- Embedded LocalAI prepares its cache with no model preload. Moon admin can ask Oracle to ensure the selected GGUF
  model; Oracle writes the model YAML, downloads it once into the persistent `localai/models` folder, starts LocalAI
  for that explicit lifecycle action, and reports ready only after a tiny OpenAI-compatible generation probe succeeds.
- After deploys and restarts, Oracle may auto-start embedded LocalAI in the background only when Oracle is enabled,
  provider is `localai`, the selected model is already installed, no remove action is active, and the generation probe
  succeeds. Warmup or missing models do not make Scriptarr unhealthy.
- CPU LocalAI can still take tens of seconds to answer even after readiness succeeds. Oracle keeps provider-specific
  degraded replies and waits longer for brokered admin test prompts before treating the selected AI provider as down.
- Moon's AI page now discovers provider models through Moon -> Sage -> Oracle and constrains the Oracle model field to
  a dropdown for the selected provider instead of letting browsers or admins type arbitrary model ids. Saved Oracle and
  tool settings load separately from slower runtime probes.
- Sage owns the AI tool registry. Safe read tools can inspect stack status, events, queue, requests, library, Missing
  Content, Discord, trivia, and LocalAI state; mutation or message-affecting tools stay disabled until an admin enables
  them and always create a proposal that must be confirmed before execution.
- Public Discord chat gets a stricter Sage allowlist than the admin AI page. Noona can read only conservative status,
  Discord runtime, latest posted update digest, trivia, and library context, and can draft only low-risk proposals such as status checks or trivia
  start/stop for later admin confirmation. LocalAI lifecycle, root/system, destructive, and arbitrary broadcast actions
  are excluded from public chat even if enabled for admins.
- LocalAI install, start, and remove actions are asynchronous Oracle-owned embedded runtime jobs brokered through
  Moon -> Sage. Moon shows model download, runtime, and generation-readiness progress.
- Raven VPN should fail closed when VPN-backed downloads are enabled and the tunnel cannot be established. Warden now
  launches Raven with `NET_ADMIN` and `/dev/net/tun` by default so OpenVPN can run on Linux hosts with TUN support, and
  Raven health reports runtime capability, settings freshness, and whether the tunnel is `armed` idle or actively
  `protected`. The Settings page can run a brokered VPN test that starts OpenVPN and leaves the tunnel connected when
  VPN remains enabled.
- Raven should only report download completion after promote plus catalog persistence succeed, and it now rescans the
  `downloaded/<type>/...` tree on boot to recover missing catalog records from finished files.
- Raven should run AVIF ingest after manual CBZ import or normal download promotion. CBZs stay canonical in
  `downloaded/<type>/...`, derived pages live in `ingested/<type>/<titleId>/<chapterId>/`, and chapters are not readable
  until ingest status is `ready`.
- Moon admin's live queue keeps ETA on active downloads only, shows recovery actions for failed or stale Raven title
  tasks, excludes service update/restart jobs from Needs attention, and can remove incomplete working folders without
  deleting promoted library content. Section bulk actions can cancel all queued work, cancel all running work for root
  admins, retry all recovery items, or remove all removable recovery items.
- Moon admin System Tasks are allowlisted maintenance jobs only, not arbitrary shell execution. Sage persists their
  cron schedules in Vault, prevents overlapping runs, and emits durable job or event history for scheduled and manual
  runs.
- Moon admin System Status lists known Moon, Sage, Vault, Raven, Warden, Portal, Oracle, and LocalAI endpoints. It
  checks GET/read endpoints, reports auth-gated reads as protected, and keeps mutation routes visible but not probed.
- Oracle and LocalAI controls now live under `/admin/system/ai`; the main Settings page no longer carries AI controls.
- Moon branding now includes a brokered site name plus optional uploaded logo. Moon converts PNG, JPEG, or WebP uploads
  to stored WebP variants for user/admin chrome and install manifest icons.
- Raven admin repair now exposes concrete alternate provider targets per title and can queue a staged replacement
  download that keeps the current catalog row and files intact until the replacement succeeds.
- Raven's WeebCentral scraper now follows the live source's HTMX full-chapter-list flow for long-running series, so
  titles such as Tomb Raider King can recover earlier chapters instead of silently stopping at the visible subset.
- Moon admin stays dark by default, serves versioned browser assets, and exposes the managed-service updates flow for
  Vault, Sage, Moon, Raven, Portal, and Oracle.
- Moon's user and reader apps are installable as a PWA, keep HTML uncached, and use a rolling recent-chapter reader
  cache on the current device instead of bulk offline sync.
- Moon also serves trusted API surfaces under `/api/public/*` and selected `/api/moon-v3/*` routes. Search is public,
  protected calls use `X-Scriptarr-Api-Key`, Swagger lives at `/api/public/docs`, system keys inherit assigned
  permission-group grants, and user keys stay scoped to the owning reader's sync data and requests.

## Docs

Administrators can allow longer, bounded deployment operations on slower storage. See the server administration
guide for deployment and recovery settings.

Encrypted backups reuse a private SSH connection for each run, supporting large libraries while preserving the
receiver's existing access restrictions. See the server administration guide for recovery and monitoring.

- [ServerAdmin.md](ServerAdmin.md)
- [AGENTS.md](AGENTS.md)
- [AI docs index](docs/agents/README.md)

### Reader access and requests

On communities using the Reader gate, read **#rules** and accept in **#roles** to use the site. Optional alert roles only control pings. Open **My Requests** to find an edition, submit it for staff review, or track a shared request. Use **/appeal** on the website to ask an administrator to review a decision.

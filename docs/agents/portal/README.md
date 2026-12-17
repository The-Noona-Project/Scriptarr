# Portal AI Notes

- `operationalChat.mjs` selects the failure view for direct failure questions and short clarifications after
  an issue report. Keep context scoped to the verified user, guild and channel for five minutes. Every button
  still verifies the clicker. Use the same read-only rendering for direct questions and the Failures button.

- `chapterAnnouncement.mjs` formats immutable ready chapter snapshots for cards and follow DMs. Count unique chapter
  IDs, collapse only consecutive unambiguous integer labels, preserve decimals/specials/editions and bound whole links.
  Never use today's full catalogue to label a historical addition. `releaseSourceRedaction.mjs` builds source-only
  historical PATCH bodies; verify durable receipt, channel and bot ownership, retain art/components and suppress mentions.
  Rebind image URLs matching retained cover files with `attachment://<filename>` and their existing attachment IDs.
  Discord PATCH responses can have incomplete attachment/image metadata; verify a fresh GET after processing settles.

- `readerActions.mjs` handles stateless Noona buttons and registered release-message reactions before command pickers.
  Actor IDs come from Discord; private controls carry an owner binding. Reaction removal clears only its input receipt.
  Chapter DM controls resolve a durable notification ID through Sage and cannot affect another subscription generation.
  Force a current member fetch before role toggles or reader access checks; minimal-intent mode cannot refresh cached
  member roles through gateway events, and Discord role mutation responses return a clone rather than patching it.
  Follow/unfollow/save decisions go through Sage, never a session-local title picker. `notificationRoles.mjs` serializes
  provision/repair and uses only the four configured permission-free roles, below the bot's highest role.
- `followChapterDelivery.mjs` replaces task-derived follow DMs when `notifications.readerActionsEnabled` is enabled.
  Keep stable 25-character nonces, accepted receipts before acknowledgements, and old ambiguous-send reconciliation.
  Definite Discord DM rejection blocks only that outbox record. Do not append AI prose or fall back to legacy delivery
  when the canonical notification broker is unavailable. Other request/system notification contracts stay unchanged.

- `titlelimit` is an optional positive Discord integer forwarded as `titleLimit` through Sage. Do not confuse it with
  `groupsize`, drop it from retries, or present deferred candidates as failures. Existing uncapped command payloads remain compatible.

- Portal owns Discord-facing request creation, moderation messaging, subscriptions, onboarding, public Noona mention
  chat, optional Appa admin/reviewer chat, and Oracle chat entry through Sage.
- It no longer bridges Kavita or Komf.
- Portal is not allowed to call Vault or Oracle directly. First-party internal traffic must go through Sage's token-authenticated broker routes.
- In split mode, Noona owns reader-facing `/search`, `/request`, `/subscribe`, `/trivia status|leaderboard`, public
  mention chat, trivia posts/guesses, onboarding, requester DMs, release posts, and update posts. Appa owns admin
  `/ding`, `/status`, `/ingest`, owner-only DM `/downloadall`, `/trivia start|stop`, `/discord inspect|testpost`, admin
  mentions, legacy raw DM `downloadall ...`, downloadall reactions, and serious Noona corrections.
- If Appa is disabled, missing env, or degraded at startup, Noona must retain the legacy single-bot admin fallback,
  including `/chat`, admin slash commands, DM `downloadall`, and downloadall reactions.
- Bulk delivery and summary refreshes bypass AI message assistance. Keep approval controls, counts, and reasons
  deterministic; generated text must not add unsupported actions or instructions to owner recovery prompts.
- Portal should treat the brokered `portal.discord` setting as the source of truth for guild id, onboarding message or
  channel, DM superuser id, release notification channel id, update notification channel id, Noona/Appa settings, and
  per-command role gates.
- Bundled Discord avatar assets live in `services/portal/assets/discord`. Portal may upload the configured
  Noona/Appa avatars on startup according to `SCRIPTARR_DISCORD_AVATAR_MODE`, but should not write avatar bytes into
  Vault or Discord message memory. `SCRIPTARR_DISCORD_BOT_PERSONA` is only a legacy single-bot avatar fallback now.
- Portal should prefer a minimal Discord runtime over going fully dark when privileged intents are unavailable. Slash
  commands and DMs should remain online, while onboarding should degrade separately and surface the real runtime error
  or command-sync problem back through Moon admin.
- Portal now also owns requester approval, denial, and completion DMs. Keep those notifications deduped by request id
  plus decision state, and reuse the shared `coverUrl` plus Moon public base URL when they are available.
- Portal release feeds prepare catalog events through Sage, render `releaseCard.mjs`, and deliver through
  `releaseFeedDelivery.mjs`. New-title images are bounded Sage-brokered attachments; no public reader URL is opened for
  Discord. Stable nonces and accepted-message receipts protect retries. Ambiguous sends older than two minutes require
  a unique original-bot history match; absent or truncated history stays blocked. Unsent overflow remains pending.
- Portal also owns update channel posts for Sage-created GitHub update digests. Poll Sage's update-notification queue,
  post Noona's AI-written summary to the configured update channel, and acknowledge only after Discord accepts the
  message. Portal must not call GitHub or Oracle directly for this workflow.
- Noona update posts should feel like a channel announcement, not a raw changelog dump. Keep the AI summary once,
  keep branch/SHA/repository/admin traceability out of visible fields, put source traceability behind link buttons, and
  avoid duplicate content or raw commit rows above and inside the embed.
- Portal owns Noona trivia runtime delivery. It should start/stop rounds through Sage, treat normal messages in the
  configured trivia channel as guesses, post quiet reactions for wrong guesses, announce the first correct winner, and
  acknowledge leaderboard posts only after Discord accepts the message.
- Portal owns only the Discord delivery side of natural Noona mention chat. Detect mentions by bot user id, not
  display name; ignore bots, wrong guilds, disallowed channels, empty prompts, and unmentioned chatter; let Sage/Vault
  enforce `use_noona_chat`; send or edit a requester-mentioned `Thinking...` placeholder through the per-bot AI queue;
  reply publicly to the triggering message; and split replies safely before Discord's message limit.
- Mention chat must call Sage's `/api/internal/portal/noona-chat` route, not Oracle directly. Sage owns durable memory,
  allowed read context, latest posted update digest context, conservative proposal detection, and Oracle fallback
  behavior.
- Appa admin mentions must call Sage's `/api/internal/portal/appa-chat`, not Oracle directly. Appa may draft
  Sage-governed proposals but must never execute actions from Discord.
- Appa Discord diagnostics must stay Appa-owned. `/discord inspect` may read recent messages only from configured
  Noona/Appa-allowed channels, return short sanitized snippets plus metadata, and record a redacted audit event through
  Sage. `/discord testpost` should send only the admin-supplied test text to an allowed channel and audit the result.
- When tuning Noona voice live, use Appa as the admin/reviewer identity in a configured dev/admin channel. Capture
  only sanitized examples in tests or docs, and prefer a small tone fixture matrix over one-off prompt tweaks.
- Public Noona replies may trigger a background Sage `/api/internal/portal/noona-review` call. Appa should only post a
  same-thread correction for serious verdicts, and Portal must append delivery success/failure through Sage after
  Discord accepts or rejects the correction.
- Noona/Appa appearance knowledge belongs in Sage's visual identity helper and is passed to Oracle as read-only
  context. Portal only owns Discord delivery and default avatar upload.
- When mention chat handles a guild message, do not pass that same message into trivia guess handling. Unmentioned
  guild messages should still flow to trivia unchanged.
- Resolve opening-card mentions from the same brokered community policy as the role buttons. A public round can omit
  the role ID. Match mode and destination before allowing exactly one role, and leave message content untouched on edits.
  Never use the legacy shared alert when the community configuration is unknown or enabled.
- Keep one active trivia clock. Startup, settings reload, manual starts, wins, and timeouts should reconcile against
  Sage state, schedule either the active round followups or the next round, and ignore stale timers from older runtime
  generations. Repeated `/trivia start` during an active round should report the existing round without reposting the
  clue.
- Portal may ask Sage -> Oracle for bounded message assistance, but deterministic notification templates stay
  authoritative and acknowledgments still happen only after a Discord send succeeds.
- Durable Noona memory is a capped Vault settings summary, not raw transcript storage. Portal may surface runtime
  diagnostics such as last mention time/error, while Sage handles `remember that`, `forget that`, `forget me`, and
  `what do you remember about me?`.
- Portal-originated async request and Discord-runtime state that matters to operators should now be mirrored into the
  shared durable event log through Sage's internal broker routes instead of living only in Portal-local memory.
- `/request` now mirrors Moon's metadata-first wizard. Portal should search raw metadata rows first, then submit one
  exact metadata choice for moderated review instead of asking the requester to pick a download provider.
- Duplicate blockers should not create visible extra requests. Portal should surface the blocked state, rely on Sage's
  hidden waitlist attachment, DM those users again when the title is ready, and keep source-found plus expired
  unavailable DMs aligned with the same request-notification state machine.
- When Sage later finds a source for an unavailable request, Portal should DM that the request moved back into admin
  review or auto-approved; do not reintroduce requester-side source picking in Discord.
- DM `/downloadall` now uses a global slash command as the supported path: `/downloadall run ...`,
  `/downloadall status ...`, `/downloadall continue ...`, `/downloadall cancel ...`, and `/downloadall help`. Keep
  the raw text parser as a legacy best-effort fallback only; it still depends on Discord delivering DM `messageCreate`
  events.
- That DM bulk path stays owner-only and WeebCentral-only. Even when MangaDex is enabled for normal intake or direct
  requests, Portal should always send `providerId=weebcentral` for `downloadall`, reject non-owner callers before
  touching Sage, and surface a clear error when WeebCentral is disabled.
- `downloadall` is still provider-browse first, but it must now go through Raven's metadata-safe durable run flow
  before queueing anything. Queue only titles with one confident metadata match and surface already-active, completed,
  already-current, appended, adult-content, no-metadata, ambiguous-metadata, invalid-source, and failed outcomes in the
  DM summary. When the requester uses `nsfw:false`, Raven must require an explicit WeebCentral `Adult Content: No`
  before queueing.
- Portal should poll Sage's downloadall notification queue, DM the requester for paused/completed/failed/cancelled
  runs with stable `downloadall:<runId>:<batchId-or-approvalId>:<status>` ids, and report completed title tasks and each
  policy-skip category separately. `lib/downloadAllDelivery.mjs` uses Sage-backed delivery phases; persist the accepted
  message/channel IDs before registering a prompt or acknowledging. Retry these phases against the existing message.
  Sends use a stable nonce of at most 25 characters and `enforceNonce`; outcomes older than two minutes require
  reconciliation instead of automatic resend. Keep acknowledgment tombstones beyond the legacy 500-ID history.
- Paused summaries and slash status must surface unresolved title plans and observed failed tasks even when the
  current retry allowance is not exhausted. Render a factual pause reason; label an interrupted batch as paused rather
  than last completed. Formatting changes never reset an accepted delivery, acknowledgement, or approval prompt.
- Paused downloadall DMs should add check/cross decision reactions and persist the DM message mapping through Sage
  before acknowledging the notification. Only the configured owner can decide; check continues the run and cross
  cancels remaining work. Completed, failed, and cancelled summaries are informational and should not create decision
  prompts.
- Derive creation/action `requestId` from the Discord interaction ID, or message ID for the legacy text path, and
  preserve it through Sage. Prompt decisions bind the current durable `approvalId`; repeated registration cannot reset
  a handled decision, and a stale reaction cannot approve another batch. Continue retries only unresolved work.
- Preserve `groupsize` across slash-command and legacy DM parsing as `batchesPerApproval` with bounds `1-25`.
- Appa `/ingest type:<manga|manhwa|manhua|webtoon|comic|oel>` is admin-facing and role-managed through
  `portal.discord.appa.commands.ingest`. Preview must not mutate, confirm buttons expire after 5 minutes, only the
  requesting admin can confirm, zero-title previews must not expose a runnable confirm button, button interactions
  must be acknowledged before Sage/Raven work starts, and the confirmed run must go through Sage to Raven instead of
  calling Raven directly. Portal should also poll Sage's ingest-run notification queue, DM the confirming admin at
  25%, 50%, 75%, and terminal status, and acknowledge each stable `ingest:<runId>:...` id only after Discord accepts
  the DM. Treat Discord's permanent "cannot DM this user" response as undeliverable and acknowledge it so old runs do
  not spin the notifier forever.
- Admin dual mentions in configured Appa channels are Noona-led but not Noona-only: Noona replies, Appa review runs
  next, then Appa posts its own admin reply. Keep the direct Appa listener's co-mention suppression so the same Discord
  message cannot produce duplicate Appa responses from both clients.
- Portal runtime state should keep enough DM diagnostics to explain silent failures quickly: requested intents,
  requested partials, last DM receive timestamp, last handled `downloadall`, last `downloadall` error, and last Noona
  mention-chat time/error. Include Appa connection, mention, review, correction, and avatar sync state when split mode
  is configured.

## Updating accepted downloadall messages

Downloadall notifications with `refreshOnly` must fetch and edit the stored Discord message for the stored bot identity.
A successful edit acknowledges `summaryRevision` through Sage's notification `/summary` route. Lost responses replay
the edit to that same message. Do not send, add approval reactions, re-register prompts, or reset handled decisions
for a summary refresh. Show unavailable-source skips separately from title completions and failures.

Resolve summary-edit clients from the stored delivery identity, even when the current notifier uses the other bot.
Record the revision actually sent in the initial delivery receipt; an acknowledgment must not adopt a newer snapshot.

`fetchDirectMessage` must cache its fetched channel: Discord.js resolves a fetched message's channel from the client
cache when editing it. A cold DM fetch with `cache: false` cannot safely support restart-time summary edits.

Chapter-specific downloadall problems are bounded, mention-stripped display data. Keep the original pause message,
notification ID and approval ID while summary revisions update its content; diagnostic changes cannot register another
prompt, reset a handled decision or send another notification.

### Network recovery notifications

Automatic downloadall network waits and recovery events use the existing durable message/nonce/ack phases with `requiresApproval: false`. Do not register prompts, expose Continue copy, or add decision reactions for those notices. Cancellation remains available through the existing slash command.

Owner-approved source-failure holds have separate stable continuation notification IDs. Report held failures within the
failed total, never as completions or policy skips. Healthy work may continue while a held failure remains unresolved;
the final summary remains paused and needs recovery.


See [Discord AI ownership](../discord-ai.md) for conversation, recommendations, moderation and delivery invariants.

## Discord editing

serverEditor binds a single reviewed operation to a guild snapshot, request identity and proposed fields. Check hierarchy and allowed permission names again before applying. Reject stale previews and keep deletion outside this service. Publish usernames with the existing membership sync and match only on Discord ID.

## Request review

requestReviews.mjs edits the pinned request panel and reconciles staff and public cards. Reserve a receipt before sending. Recover uncertain sends by stable footer and nonce. The public card never includes requester identity or review notes.

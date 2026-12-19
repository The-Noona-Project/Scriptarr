# Portal

Discord requests use the same enabled download sources and review process as website requests. A source
recommendation does not send a second request. Public decision cards omit provider-specific staff notes.
The owner bulk command continues to discover titles on WeebCentral only.

Appa staff reports show evidence, case state, strikes, and actual delivery results. Penalties use **Review & apply** followed by an expiring **Apply these actions** preview; Cancel leaves the member unchanged. Owner/configured staff messages require human approval. Failed checks produce a grouped health alert, never a violation or strike. Existing reports update in place, and dismissed cards lose penalty controls. Undo strike and Remove Appa timeout are separate actions.

Editing a source during removal stops remaining warnings and timeouts. Queued staff actions pause if their reviewed policy or member roles change before Discord delivery.

Release posts keep download and metadata source links private to website administrators. New-title cards show the
available chapter ranges. Chapter updates and follow DMs show the exact new readable chapter count and ranges,
with the title's total readable count separately. Reading links open the first chapter in the announced group.
Historical edits retain the original cover file and its embed binding so the same image does not appear twice.

Owner-only `/downloadall run` accepts optional `titlelimit:30` to select up to thirty titles needing work in each
type/letter batch. `groupsize` still controls batches before approval. Existing complete titles do not consume slots;
partial titles append missing chapters. Summaries distinguish selected work, policy skips, failures, and candidates
deferred by the limit. Omitting `titlelimit` preserves the normal unlimited selection.

For every eligible A title across all four types, use
`/downloadall run type:all nsfw:false titlegroup:a groupsize:4 autoadvance:false` without `titlelimit`.
Bulk status messages use exact saved counts and fixed approval instructions; AI does not rewrite these controls.

Downloadall pause summaries include bounded chapter-specific failure reasons where available. Progress and failure
updates edit the existing pause message, keeping its approval decision intact. A missing source chapter remains an
unresolved failure until genuine source content can be verified.

Noona keeps an existing downloadall pause message current as accepted downloads complete or fail. Refreshes
retain the same approval window and do not send another message. Summaries list verified unavailable sources
separately from completed downloads. Continue the existing run to recover unresolved work while retaining files.

Cross-host deployments set `SCRIPTARR_REQUIRE_SERVICE_AUTH=true`. In this mode every `/api` route requires a valid
service bearer token, including read routes; `/health` remains available for bounded private-network probes. Keep the
published port restricted to the core host. Sage supplies the destination token for its brokered requests.

Portal handles Discord onboarding, requests, notifications, subscriptions, Noona trivia, public Noona mention chat,
optional Appa admin/reviewer chat, and Oracle chat routing through Sage.

Portal can run in full Discord mode or in API-only degraded mode when Discord auth is missing or fails.
When Discord rejects privileged intents, Portal now falls back to a minimal slash-command and DM runtime instead of
taking the whole bot offline. In that mode `/ding`, the rest of the slash-command catalog, and DM-only commands can
stay online while guild-member onboarding is marked degraded until the Server Members intent is available.

Portal does not call other first-party services directly. Discord request creation, library search, follow updates,
durable downloadall runs, onboarding settings, public Noona mention chat, and Oracle chat traffic are brokered through
Sage's internal service routes.

Portal can run one Discord bot or two. In the default/fallback single-bot shape, Noona keeps the whole command set so
existing installs do not lose admin controls. When Appa is enabled and `SCRIPTARR_APPA_DISCORD_TOKEN` plus
`SCRIPTARR_APPA_DISCORD_CLIENT_ID` are configured, Portal starts a second Discord client:

- Noona owns reader-facing `/search`, `/request`, `/subscribe`, `/trivia status`, `/trivia leaderboard`, public
  mention chat, trivia posts and guesses, onboarding, request DMs, release posts, and update posts.
- Appa owns admin `/ding`, `/status`, `/ingest`, owner-only DM `/downloadall`, `/trivia start`, `/trivia stop`,
  admin mentions, legacy raw DM `downloadall ...`, downloadall reactions, and serious public corrections after Noona
  replies.
- Split mode does not register the legacy `/chat` slash command; Noona's natural mention chat uses Sage's
  Vault-backed `use_noona_chat` check. In single-bot fallback mode, legacy `/chat` uses the same Sage Noona chat route,
  carries the Discord user identity, and edits its ephemeral `Thinking...` response when the answer is ready.

Discord `/request` now mirrors Moon's web flow instead of using a one-shot fuzzy picker. Portal first shows raw
metadata-provider matches, then lets the requester submit one exact metadata choice with optional notes. Staff later
choose the concrete download source from `/admin/requests`, unless Sage auto-approves one high-confidence source. If
the metadata exists but there is no source yet, Portal can still create an `unavailable` request, and when Sage later
finds a source it DMs the requester that the title is back in admin review or was auto-approved.

`downloadall` now uses a global slash command in DMs as the supported path: `/downloadall run ...`,
`/downloadall status runid:<id>`, `/downloadall continue runid:<id>`, `/downloadall cancel runid:<id>`, and
`/downloadall help`. Portal still keeps the older raw DM text parser (`downloadall ...`) as a legacy best-effort
fallback, but that path depends on Discord delivering `messageCreate` events and should not be treated as the primary
interface anymore. The command stays owner-only and intentionally pinned to WeebCentral, so it fails if that provider
is disabled instead of browsing MangaDex.
Every new `downloadall` command creates a durable Raven run; retries of that same Discord command reuse its run.
Selecting `type:all` or `titlegroup:all` creates multiple
batches; Raven pauses after the configured `groupsize` batch count, which defaults to one and is capped at 25. Paused
summary DMs get check/cross reactions so the owner can continue or cancel without typing a follow-up command.
Bulk queueing is still provider-browse first, but it now asks Raven to metadata-resolve each matched bulk title before
queueing it. Portal only queues titles with one confident metadata match and reports already-active, completed,
already-current, appended, adult-content, no-metadata, ambiguous-metadata, invalid-source, and failed outcomes in the
DM summary. For `nsfw:false`, Raven only queues titles whose WeebCentral detail page explicitly says
`Adult Content: No`; adult or unverified titles are skipped.
Run summaries report completed title tasks separately from every skipped category, including runs with no eligible titles.

Appa also owns `/ingest type:<manga|manhwa|manhua|webtoon|comic|oel>` for admin reader-page rebuilds from existing
canonical CBZ archives. The slash command previews the type, title count, hardware state, and any active run without
mutating state. If there are no eligible titles, the preview does not expose a runnable confirm button. Otherwise a
5-minute confirm button immediately acknowledges Discord before it starts Sage's brokered Raven ingest run, rejects
expired or wrong-user confirms, and lets Raven continue through per-title failures without redownloading chapters or
changing metadata. After the run starts, Appa DMs the admin who confirmed it at 25%, 50%, 75%, and once at final
completion or failure. Those DMs are deduped by Sage notification ids so Portal restarts do not resend old milestones.
If Discord reports that the saved requester can no longer receive DMs, Portal acknowledges that notification as
undeliverable instead of retrying forever.

Guild id, onboarding settings, release notification channel id, GitHub update channel id, DM superuser id, Noona
mention-chat enable/channel/memory settings, Appa split/review settings, and per-command role gates are managed from
Moon admin at `/admin/discord`. Noona chat user eligibility is managed from `/admin/users` through `Member-AI` or any
group with `use_noona_chat`. Discord bot credentials remain env-managed. `SCRIPTARR_DISCORD_BOT_PERSONA` is now only a legacy
single-bot avatar fallback; split mode always treats the primary bot as Noona and the second bot as Appa.
Portal bundles default Discord avatars for Noona and Appa under `assets/discord`. `SCRIPTARR_DISCORD_AVATAR_MODE`
defaults to `missing`, which uploads the bundled avatar only when a bot has no custom avatar. Use `off` to disable
runtime avatar sync or `force` for one intentional avatar refresh.

Moon admin also surfaces the live Discord runtime state from Portal, including Noona and Appa connection state,
command-sync health, onboarding capability, requested intents or partials, the most recent DM receive timestamp, the
last handled `downloadall` timestamp, the last `downloadall` error text, Noona mention-chat availability, Appa
settings/env/auth/sync diagnostics, Appa mention/review/correction state, default-avatar sync results, the most recent
Appa mention-gate rejection, and the last meaningful Discord runtime error when a bot disconnects. A settings refresh
can also retry the split runtime when Appa was waiting on brokered settings or previously fell back to Noona. If
Portal starts before Sage or Vault can return the brokered Discord settings, it now reports a connected-but-unconfigured
degraded state, retries settings in the background with bounded backoff, and automatically re-registers Noona/Appa
commands once the settings read succeeds.

Noona mention chat lets guild users talk naturally to the real bot user id, such as `@Noona Ai are you alive?`. Portal
detects the bot mention by Discord user id, removes the mention from the prompt, sends a requester-mentioned
`Thinking...` reply immediately, asks Sage, and edits that same message with the final response. Sage decides whether
the caller has `use_noona_chat` before Oracle is called, so Portal no longer uses the saved `/chat` role id for Noona
authorization. If another request is already running for that bot, Portal first replies with the
number of request(s) ahead, then edits the placeholder to `Thinking...` when the job starts. It ignores bots, wrong
guilds, empty prompts, disallowed channels, and ordinary unmentioned chatter. Mention chat returns `true` to the guild
message pipeline when it handles a message, so trivia does not also process the same message as a guess. Portal allows
only the requesting Discord user mention in these AI replies and keeps long response chunking by editing the first
chunk, then sending overflow chunks as follow-ups.
When an admin mentions both Noona and Appa in a configured Appa channel, Portal runs the conversation in order: Noona
answers first, Appa reviews Noona's reply, and Appa then posts its own admin reply. If Noona has to post a safe
fallback because Sage or Oracle failed, Appa still gets a turn with that context. Outside allowed Appa channels, Noona
continues to lead dual mentions and Appa's direct listener stays quiet to prevent duplicate replies. Portal strips bot
mentions before sending prompts through Sage, suppresses trivia for any Portal bot mention, and falls back to a fresh
channel reply if Discord rejects editing the original `Thinking...` placeholder. Internal failure details stay in
runtime diagnostics instead of being shown as raw `fetch failed` text in Discord.
Portal also exposes an internal service-token guarded Noona smoke route at `/api/runtime/discord/smoke/noona`. It is
restricted to the configured production smoke channel, posts a one-shot Appa nonce mention, and lets Noona consume that
single bot-authored message while keeping the normal bot-ignore loop guard for every other message.

The `portal.discord.noonaChat` setting owns the rollout shape:

- `enabled`: defaults to `false` on fresh installs
- `allowedChannelIds`: empty means every channel in the configured guild
- `memoryEnabled`: defaults to `true` once mention chat is enabled
- `publicReplies`: fixed `true` for this version
- `proposalMode`: `conservative` or `off`

The `portal.discord.appa` setting owns the optional admin split:

- `enabled`: defaults to `false`
- `adminMentionChannelIds`: empty means every channel in the configured guild
- `reviewEnabled`: lets Appa review public Noona mention-chat replies
- `correctionMode`: `serious` or `off`
- `commands`: Appa-specific enable and role gates for `/ding`, `/status`, `/ingest`, `/trivia start|stop`, and
  `/downloadall`

Discord's Message Content intent must be enabled in the Discord developer portal for mention chat, trivia guesses, and
legacy DM text fallback handling. Portal requests the gateway intent, but Discord will not deliver message content
until the application setting allows it.

Durable Noona memory is summarized through Sage and Vault, not stored as raw Discord transcripts. Users can say
`remember that ...`, `forget that`, `forget me`, or `what do you remember about me?`. Server lore such as `LONG LIVE
NOONA` is capped separately from user facts. Admins can review memory counts and clear one user, server lore, or all
Noona memory from `/admin/discord`.
Sage also sends Noona and Appa's visual identity facts to Oracle for appearance questions, and Noona can answer from
those bundled descriptions when Oracle is degraded. The Discord images remain project assets, not raw chat memory.

Public chat never executes mutations. Sage gives it a conservative read context for status, Discord runtime, trivia,
and library search, and can draft only low-risk proposals such as status checks or trivia start/stop for later admin
confirmation. LocalAI lifecycle, root/system, destructive, and arbitrary broadcast actions stay out of the public-chat
allowlist even if the admin AI page has them enabled.

When Appa review is enabled, Noona still replies first. Portal then asks Sage to have Appa review that public reply in
the background through Appa's own AI queue, so Appa admin mention chats and review work stay one-at-a-time. Appa posts
a same-thread correction only for serious issues such as leaked secrets, unsafe action claims, admin-boundary mistakes,
or clearly wrong operational facts. Sage stores redacted review and delivery events in Vault; it never stores full
Discord transcripts.

Noona sends one compact card for each request update. Open **My requests** to check a decision or waitlist status.
Ready cards link to the title and show **Start reading** or **Continue reading** when a chapter is available.
The cover thumbnail is optional. Staff feedback stays with the requester.
Portal also DMs admins who
request LocalAI install, start, or remove jobs when those jobs complete or fail.
Configure a release channel for each library type in `/admin/discord`. New titles receive a plain-message source synopsis
above a cover card with linked library, author, tags and source details. Read, Open title and Follow buttons remain
usable after bot restarts. Use 🔔 to follow, 🔕 to unfollow or 🔖 to save for later; removing a reaction does not undo
an action. Follow confirmations are private. Saved titles appear separately in your website profile and do not change
reading progress or chapter notifications. Later chapter arrivals receive compact updates
with direct reader links. Active ingest updates group chapters for up to ten minutes per title, or post sooner when
that title finishes. Large groups retain complete links and show an explicit remaining count. Existing readable
content is baselined on first activation, so enabling feeds does not repost
the library. Unusable covers fall back to the first readable page. Queued posts survive restarts and accepted Discord
messages are retained when acknowledgements need retrying; an uncertain older send is reconciled before any resend.
The notification-role panel in `#get-roles` lets readers toggle `~Manga~`, `~Manhwa~`, `~Manhua~` and `~OEL~`, or clear
all four. These roles grant no access permissions. Opting in mentions that role for future new-title and grouped
chapter posts. Individual follows instead send grouped chapter-ready DMs with a private Unfollow button. Existing
chapters are baselined when following, so subscribing does not send the historical catalogue. Closed DMs pause that
delivery; explicitly follow again after enabling DMs to retry a rejected send.
DM Unfollow controls belong to their recipient and original follow. An older notification cannot cancel a newer
subscription; use the current title page after following again.
Role choices and new follows check current server membership even when member gateway updates are unavailable.
Noona posts verified community news with links to the website and library. Configure the public destination
and a private, staff-only review channel in Discord settings. Moderators can preview and edit drafts,
approve for the next scheduled window, mark maintenance only, or retry a failed check.
For larger drafts, **Review highlights** lets staff page through and edit groups of three.
Choose one combined post when the full wording fits or approve separate posts for successive windows.
Delivery retries look for an existing Discord message before proceeding.
Use **Request a title** in the pinned panel or /request. Confirm the edition privately. Existing titles link to the library and active requests offer optional tracking. Ordinary chat in the request channel does not submit requests. Noona posts private staff review cards and updates anonymous approved requests in place. Declines, source availability, expiry and completion notices stay private.
Portal also polls Sage for durable downloadall run notifications and DMs the requester paused, completed, failed, or
cancelled summaries once per stable notification id.
Paused summaries distinguish unresolved title plans from failed title downloads, including failed work that still has
retry attempts available. They explain the pause and label an interrupted batch without implying it completed.
Prompt and acknowledgement retries reuse the accepted Discord message. Approval retries apply only to their original
batch window. If an earlier send cannot be confirmed after the short Discord retry window, delivery waits for an
administrator to reconcile it rather than sending another summary.

Pause-summary updates retain the original sending bot and message when switching between split-bot mode and the
single-bot fallback.

Existing pause messages can also be refreshed after a bot restart, without creating another DM.

Noona trivia is Sage-backed and runs from the configured trivia channel. Portal now reconciles one active trivia clock
from Sage state on startup, settings refresh, manual start, win, and timeout. Repeated `/trivia start` calls while a
round is open report the existing round instead of reposting the clue, and stale timers from old reloads cannot post
duplicate hints, timeouts, leaderboards, or next rounds.

The owner-only DM command accepts optional `autoadvance:True` for `type:All nsfw:False titlegroup:all groupsize:4`. It advances through A-Z when storage, backup and service checks pass, and pauses on failures. Omit the option to retain the existing approval-window behavior. Completed content is reused during later runs.

### Bulk download internet interruptions

Noona reports when a started bulk run is waiting for protected internet connectivity and when it resumes. These notices do not ask for Continue approval or add approval reactions. Existing files and retry allowances are preserved. Use `/downloadall cancel runid:<id>` to stop the run. Ordinary recovery pauses still use the existing approval flow.

## Reader access and games

Configure Discord in **Admin → Discord**. Automatic Reader access applies only to human members who join after activation, waits for membership screening, and welcomes them with reading, notification-role and help controls. Existing members are unchanged. Keep Noona above the Reader role and enable Server Members Intent.

Use `/help` for requests, saved titles, follows and DM help. Notification roles select server alerts; following individual titles sends grouped DMs for newly readable chapters. **My selections** is private. **Clear alerts** keeps Reader access and follows. **Test DMs** and **Retry blocked notifications** are explicit reader actions.

Trivia supports summary guesses, progressively clearer cover clues, and four-choice rounds. Defaults are three minutes, hints after one and two minutes, and a random 30–60 minute break. Only the owner or configured trivia administrator can start/stop games. Players may view status and private leaderboards without alert roles. Scheduled leaderboards use Pacific time.

After accepting the rules in **#roles**, use the buttons above Noona’s private welcome reply to pick optional alerts.
Choose **Guess the Title**, **Guess the Cover** or **Multiple Choice** to be notified when that game starts.
**All games** adds any missing game roles, or removes all three if you already have them. Hints and answers are quiet.

Reader `/help` is registered in the configured guild and requires no notification role.

Pending leaderboard delivery resumes after restart without reposting an accepted message.

If Discord settings arrive after startup, Noona reconnects to enable required member events automatically. A rejected privileged intent remains visible as an onboarding diagnostic.

Welcome-only onboarding also waits for membership screening; it does not grant Reader access when automatic roles are disabled. Transient gateway warnings do not block recovery of member events.


### Noona conversation and Appa moderation

Noona can chat in configured conversation channels, answer direct mentions or replies, and recommend reader-ready titles. Reader roles are configured in Discord settings. Recommendations use your own reading interests; public cards never include your reading history. Ask Noona to disable personalization, view remembered notes, or forget them.

Appa checks messages locally with temporary conversation context. Ordinary profanity, banter, incomplete sentences and book names are allowed; missing context alone is not a violation. Review-only messages can still reach Noona and trivia. Configure moderation staff roles, monitored channels and a private report channel in **Admin → Discord**. Moderation roles can review cases and approve penalties without receiving unrelated Appa administrator powers.

Enforcement defaults to staff approval. **Review & apply** shows exact actions before execution; **False positive** dismisses the case, removes its active strike and records tuning feedback. It does not undo a previous Discord deletion or timeout. Timeouts always require explicit staff approval. Limited automation is separately gated by a real-model benchmark and clean observation window; it can only remove a message and privately warn, never post public warnings or automatically time out users. Images and unsupported media stay staff-reviewed.

Announcement updates describe reader benefits without maintenance instructions or a forced “Try it” section. Technical commit links are labeled separately. Malformed AI formatting gets one bounded retry; unavailable or degraded summaries remain pending for the next update check. Edited moderation messages receive a new case revision, preserving old evidence and rejecting stale staff controls.


Bulk source concurrency is configurable from admin download settings: the shared total accepts 1–8 titles, and all-type bulk runs accept 1–4 downloads per library type. Legacy settings retain one per type until changed. Waiting and converting titles use independent admission limits.

For a failed source title, the site owner can choose **Continue other titles** in the admin queue. The title stays failed, its files and missing-chapter requirements stay intact, and other approved titles continue. When healthy work drains, the run pauses rather than declaring completion. A subsequent explicit Continue retries held work when only those failures remain. New infrastructure failures still require recovery. Status summaries count held failures within the failed total, separately from completed titles.

## Managing chapter alerts

Followed titles appear on the website’s Following page, where each title has a chapter-DM switch. Muting DMs keeps the follow and website updates; enabling them again does not replay muted chapters. Saved for later sends no alerts. Website **Mark seen** is separate from chapter reading history and Discord delivery receipts. Use the private reader help panel to test DMs or explicitly retry blocked deliveries.

Bulk source downloads and whole-title WebP conversion use separate queues. Downloads release their slot only after the full title’s archives and catalogue are verified. Types share source slots fairly; conversion keeps each title on one worker, one chapter at a time. A twelve-title waiting buffer bounds new downloads. Pressure safeguards reduce new admissions while accepted work and completed media remain intact. The queue shows each stage separately, and admin ingest reports durable six-hour and daily completed-title rates. Higher limits require owner approval after the healthy window.

## Private live-status chat

Ask either Noona or Appa “what is currently downloading?” in a configured staff-only channel or a DM. The owner and
configured Admin, Pax-Kun Mod and Helper roles receive a timestamped report of downloads, conversions, worker slots,
bulk progress and failures. ETAs appear only when telemetry supports them. Public channels receive directions to a
private location. Membership and channel visibility are checked again before delivering the report.

These reports work while AI conversation is unavailable and do not pause, resume, retry or delete anything. Noona’s
public reader chat and Appa’s existing staff-approved moderation controls remain available as configured.
Guild questions receive one report from the mentioned bot; DM routing does not respond to guild messages.

Staff can ask either bot “How are we doing?” or “How’s the B run?” in a DM or approved staff room.
For a general question like “Give me an update”, choose **Open dashboard** to see live progress.

Ask “What failed?” or “Elaborate on the unresolved task failures” for a breakdown by cause, checks to try
and pages of affected titles. After a report shows issues, “Which ones?” works in the same conversation for
five minutes. Retry totals include all bulk runs and individual requests. Queued and running retries still need
to finish, and the report never starts a retry.

**Refresh** updates the report in place. **Waiting** lists titles awaiting conversion. **Details** shows chapter
and page progress, worker limits and policy skips. **Failures** appears when a task or run needs attention.
In a staff channel, only you see the extra views. Buttons expire after 15 minutes. Ask again to start a new report.
If Discord rejects a DM before delivery, ask in your staff channel and check your server's privacy settings.

### Community controls

Members accept rules and choose alerts in **#roles**. Each Chat Games mode has its own channel and optional pings. The standings update in place. Helpers can flag cases. Moderators can issue strikes, and a different moderator must approve a third strike. Staff approval remains mandatory.

## Discord server editor

Authorized staff can inspect the configured server and preview a change. Only the signed-in owner can apply it. Review inherited permissions before changing a category. Reload after a conflict or an uncertain response. Channel and role deletion stays in Discord.

## Talking with Noona

When the owner opens Reader chat, use the designated chat room or mention or reply to Noona in an allowed channel. You can follow up in the same room for 90 seconds. Ask “Find Sky”, “Read chapter 1 of Sky” or “What are you reading?” Follow and save buttons are personal and expire after two minutes. A request opens the edition picker and still goes through staff review.

Try “I think you should read Solo Leveling”. If Noona lists several matches, reply with a number or “the first one” in the same conversation within 90 seconds. Readers can reply “chapter 1” or “chapter one” when asked. You can also send “Read chapter one of Solo Leveling” and paste its library title link on the next line. Staff can request the entire series. Tap **Add to Noona’s shelf** to confirm, then ask “What are you reading?” to check progress.

For a private alert, say “Read chapter one of Solo Leveling and let me know when you are done.” You can include the title link in parentheses. Check the chapter and DM option before confirming. If DMs are closed, ask “What are you reading?” instead.

Ask for a recap in a DM. Noona checks finished chapters and may ask for an exact edition. Story discussion belongs in the matching chapter thread with spoiler tags. Voting buttons appear when the shortlist is ready. The optional book club has a vote, a weekly pick and a midweek prompt reviewed by staff.

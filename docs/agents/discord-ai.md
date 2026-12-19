# Discord AI ownership

Sage owns transient leases in `aiWorkerBroker.mjs` and reconciles derived catalogue, help and example
collections in `aiKnowledge.mjs`. Only `embed-public` can leave the primary. Do not put user histories, chat
content or raw case records into the catalogue. Live preferences and reader targets are checked after retrieval.
The private Python worker writes vectors, IDs and revisions to Qdrant. Only swap aliases after a complete count.
Keep the previous generation for rollback. Never expose database or model ports on the host.

Build `services/oracle/Dockerfile.worker` with the pinned CUDA base for private/desktop or a pinned
Vulkan server base via `LLAMA_BASE` for the public worker. Verify the model digest at startup.
Offline `evaluate_moderation.py --loopback-port` runs use synthetic fixtures and must never promote a candidate
or overwrite production observation counters. The approval gate applies while AI workers are configured.

Operational chat is a separate deterministic path: Portal verifies fresh guild membership and effective staff-channel
visibility, then supplies `operationalRequest` and `operationalAccess` on the existing authenticated Noona/Appa chat
routes. Sage independently checks guild, configured owner/admin/moderation roles and the approved location before any
status reads. These fields are trusted only from authenticated Portal, never from browser or public callers. Empty
role settings fail closed. Read permission never promotes a Vault account or grants mutation permissions.

Both personas share one Sage `discordOperations` instance. It coalesces five-second snapshots and bounds collection
to eight seconds; stale source fallbacks expire after sixty seconds. Only allowlisted projections leave Sage. Bulk
counts use durable run summaries, not the capped local terminal history. Private report delivery rechecks membership
and channel privacy after collection. Five-minute follow-up markers are scoped by guild/channel/actor and retain no
report text. Reports bypass model queues, public review, conversation memory, personalization and durable transcripts.
Legacy owner-only downloadall DM parsing remains separate and takes precedence over operational DM chat.
The gateway dispatches every message to its DM callback: operational DM adapters must explicitly reject guild events,
leaving mention checks and co-mention ownership to the guild handlers. Otherwise a guild mention can produce three reports.

Portal matches short, whole conversational progress questions in `operationalChat.mjs` only for verified private
contexts. Ambiguous prompts offer `ops:overview:0` without fetching a report. The click uses the same fresh staff
and channel checks as Refresh. Unverified casual prompts fall through to the normal conversation policy.

Portal renders Sage's existing `operationalReport` as a single dashboard. The `ops:` buttons carry only a view and
page. Check the originating bot, channel, age and current clicker, including a second permission check after collection.
Guild drill-downs must be ephemeral. Retry as text only on definitive embed rejection. Never convert a transport
timeout to an access denial or post a second message on ambiguous delivery. Keep runtime receipts to status and time.

Portal owns gateway events, fresh member lookups, supported Discord CDN media retrieval, card rendering and Discord actions. Sage owns conversation context, personal reading signals, deterministic recommendation selection, access policy, moderation cases and all action receipts. Oracle generates bounded text and local moderation assessments only. Vault remains the sole durable store.

The additive Portal-to-Sage `/api/internal/portal/ai/*` interfaces cover assess, pending reconciliation, cases, decide, plan, claim and receipt. Actions are keyed by case/action and claimed before sending. Accepted or unknown deliveries never start over; report reconciliation matches the original Appa case footer. Unknown outcomes must remain inspectable. A case is keyed by guild/message/direction so edits cannot create extra strikes. Owner and role checks bind to fresh Discord membership, never names or model output. Noona's generated mistakes cannot create user strikes.

Conversation transcripts remain volatile (30-minute TTL, eight turns, bounded sessions). Saved facts and external descriptions are untrusted data, never system instructions. Recommendations pass safe cards separately from private reasons. The catalog and reader-target projections are authoritative for links and readiness. Preserve blocked tags, completed-state exclusion and personalization opt-out; never send another user's activity to Oracle.

Run Portal, Sage, Oracle and Moon service tests, build Moon admin, then Docker healthcheck. Moderation fault injection belongs in isolation: duplicate/edit/restart, lost send receipts, missing classifier, stale staff role, private-channel failure, and Discord hierarchy denial. Validate the local model against the existing model before switching; stay within existing resource limits. Deploy through Warden using immutable references and preserve ongoing downloads.

Explicit staff reapproval may retry definite Discord rejections while retaining previous attempt receipts. Accepted and ambiguous outcomes are never cleared by reapproval.

Operational failures use one durable guild health case (`payload.caseType=health`) instead of message-linked violations. Legacy unavailable cases are also non-punitive. Recovery updates the same alert. `/api/moderation/status` reads recent text/image state without generating or loading weights. Container health is not classifier readiness. The full request, queue included, has a 15-second deadline; local text calls use 12 seconds and no SDK retries. Human input is preserved on outages; unverified AI output is withheld.

Sage exposes preview, snapshot, rendered and healthcheck alongside existing moderation actions. Previews bind actor, case revision, policy and fresh target roles for five minutes. Production decisions require requestId and expectedRevision; replay receipts survive restarts. Previews and report acknowledgments do not change case revisions. Owner/configured staff messages cannot be automatically confirmed or claimed. Portal supplies fresh roles before planning and each action; Sage rechecks membership when applying previews. Moon admin uses the same rules.

Reports edit their durable Discord message when state or outcomes change. Buttons are versioned and state-dependent; legacy buttons only refresh. Undo-strike changes only that case. Remove-timeout requires an accepted, active Appa receipt and matching live timeout. Definite and uncertain delivery failures remain distinct. Punitive fault injection belongs in isolation, never against real members.

Staff confirmations persist an `executionApproval` snapshot. Plan and claim both fence its policy, target roles and allowed actions; delivery uses the reviewed timeout duration. Mark mismatches `executionBlocked` and expose a fresh preview control. Portal's internal `changed` action durably fences an edited source, removes its active strike and requires a fresh assessment. Superseding a case still permits separately approved removal of its verified Appa-owned timeout.

Moderation case revisions are serialized by original message identity. Superseded decisions cannot be approved or claimed and do not add duplicate strikes. Keep previous cases and delivery receipts for their retention period. Update digest formatting may be normalized or retried once, but degraded-provider and metadata guards remain authoritative.

## Community news

Record contiguous verified ranges after production smoke. Keep administrative changes out of public notes.
Sage compares all pages and leases discovery separately from Warden. Vault guards the shared setting by revision.
Portal checks the channel and actor on each staff action. A send attempt is persisted before Discord.
Only definitive rejections allow a fresh send. Unknown outcomes reconcile by nonce or matching Noona message.
Persist channel and message IDs before acknowledgement. Edit the same staff card on recovery.
Keep the public posted SHA distinct from the silent processing baseline.
Keep original highlights on the review decision. Combine only adjacent text with the same validator as
public posts, or freeze ordered groups of three at approval. Each subsequent group gets a fresh delivery
ID after the previous receipt, with no inherited lease or attempt. Keep the verified range pending until
the final receipt. Private pages and edits must recheck the original staff message, version and permissions.

## Request cards

Portal’s `requestCards.mjs` renders deterministic request DMs outside the AI appendix path. Sage’s
`requestNotifications.mjs` resolves completed tasks by saved ID, fetches compact catalogue cards and
looks up reader targets separately for every recipient. Keep legacy decision IDs and completed timestamps.
The single Sage runtime serializes delivery claims and receipts per request under
`portal.requestNotifications.<requestId>`. A successful claim precedes the Discord send with an enforced
stable nonce. Only a confirmed message or unique Discord history match may be acknowledged. An ambiguous
send remains in reconciliation across restarts. Never reset claims to replay a DM. Explicit rejections have
a cooldown. Reserve at most five of each hundred events for the least recently checked uncertain deliveries.
A completed request supersedes approval. Waitlist messages exclude the moderator note.

## Noona companion boundaries

Sage resolves direct reading suggestions before recommendation or model routing. Only screened responses may install a one-use reading choice in the actor’s 90-second conversation. Never accept choice IDs from message payloads. Parse written chapter numbers independently of titles. Resolve pasted title URLs against the configured public origin and a readable card, with matching library type and title or alias when supplied. Never fetch the URL. Recheck the stored edition and permissions, preserve any explicit chapter, and require the usual actor-bound button before enqueue. Defer on failed capacity checks without charging a chapter attempt. Single manual chapters can sample during storage-pressure:core only with fresh, bounded array metrics. Never use this path to raise download capacity. Store confirmed DM subscriptions separately from chapter rows. Portal refreshes the member before Sage consumes a finished notice and rechecks access. Claim before delivery to prevent duplicate messages on restart.

- Portal owns Discord identity refresh, reply windows, typing, buttons and publication. Sage registers the internal Portal-only companion route and owner session controls. No browser-to-model connection. Keep operational diagnostics and request-channel intake ahead of conversation.
- Oracle runs the pinned LocalAGI v2.9.0 Go adapter for one direct turn under its inference gate. Disable the synthetic sink tool for this single iteration and reject echoed inputs before parsing actions. Include at most the preceding exchange for short or referential follow-ups. Send the bounded background first, with the current question last to avoid repeating a previous request. Only loopback LocalAI is allowed. Never expose connectors, a second bot, model-controlled HTTP, credentials, or persistent agent memory. An action must resolve against the server allowlist. Per-user decisions are single-use in memory and expire on restart.
- Sage serializes ai.noona.companion.v1 through one coordinator. It stores configuration, queue, votes, draft and Discord receipts. Keep one writer. The noona-reading Vault job key hashes title, chapter and WebP revision. Notes checkpoint each logical page segment. Verify manifest, current eligibility, complete counts and contiguous read flags before disclosing notes. Never write reader progress or put notes in the public vector index.
- The read-panel lease is desktop-only over the existing authenticated worker poll. Only WebP bytes are sent. Do not change the embedding or WebP conversion limits. The five-minute healthy window and owner pause remain mandatory. Test a late receipt and a revoked role as well as the happy path.
- Recheck staff channel permissions on refresh and review clicks. The public shelf carries no requester IDs. Approvals are bound to the current preview. Discord nonces reduce duplicate sends on transient errors. Reconcile an ambiguous post with the live message before resuming publication.

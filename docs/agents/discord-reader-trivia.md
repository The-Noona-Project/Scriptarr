# Discord onboarding and trivia invariants

Traffic remains Portal → Sage → Vault/Raven. `portal.onboarding.state` and `portal.trivia.state` use Vault-owned transactional revision commits (`POST /api/service/portal-state/:key`, `expectedRevision`). A conflict requires recomputing the complete Sage decision against current state. Normal settings writes are not CAS.

The join identity is guild/user/joinedAt. Activation is server owned. Bot, guild, join cutoff and screening checks precede any role grant. Record an attempt before Discord I/O, then a terminal role receipt. Definitive permission failures are retryable; ambiguous role adds never override a later moderation removal. Offline reconciliation only evaluates joins since activation.

Trivia v2 retains rounds, guesses and score events; lifetime/current Pacific-period aggregates are independent of capped recent histories. Durable roundSequence owns mode rotation. State GETs are observational. Winning, hint, timeout, stop, creation and receipt mutations retry bounded CAS conflicts. Oracle remains optional and the round is rechecked after assistance.

Public open-round projections omit title identity, aliases, correct-choice keys and title/source URLs. Choice keys are opaque indexes scoped to round; one guess per user for choices, five seconds between free-text guesses. The Portal card synchronizer edits one accepted message, keyed by status and durable hints. It records attempts before sends, uses a stable ≤25-character enforced nonce and reconciles older uncertain deliveries. Leaderboards use stable scheduled-period delivery keys.

Artwork bytes stay in a bounded three-round Portal memory cache. Persist the WebP hash and transform recipe; rebuild via Sage's allowlisted, bounded Raven notification-art relay after restart. Strip metadata and filenames. Failed art before send falls back to summary; unrecoverable published cover cancels the active round without XP. No persistent artwork volume is required.

DM retries preserve subscription account identity, generation, pending chapter snapshot and accepted delivery evidence. Trivia role IDs live under trivia.alertRoleId, never the library-type role map. Public panels carry no per-reader membership. Validate current message and actor ownership before mutations.

Active-round participant receipts enforce choice limits and guess cooldowns independently of capped recent guesses; terminal rounds clear those transient receipts.

When adding reader commands, update both the command map and registration catalog allowlist; test the actual extracted guild definitions.

Sage freezes leaderboard rows in the delivery journal. Portal reconciles pending leaderboard phases alongside round cards and acknowledges accepted messages without resending.

Settings recovery must upgrade a connected gateway that never requested GuildMembers. Preserve explicit privileged-intent denial fallback without a reconnect loop.

Track privileged-intent denial separately from generic gateway warnings. Welcome-only member updates require a verified pending → accepted transition, so ordinary existing-member updates cannot backfill welcomes.

### Per-mode routing

Persist channel and role with each round and mode totals with each score. Scores lacking a reliable mode stay overall only. Portal edits the four configured message IDs instead of reposting. Preserve roles panel and board IDs across settings changes. Request creation verifies provider snapshots in Sage. Persist dispatch before queueing and reconcile uncertain results by request ID and URL.

With community access enabled, new public API requests return HTTP 201 and wait for staff review. A title that becomes available later also waits for review, even if automatic approval was previously enabled. Use the staff queue to confirm the edition and source. Approved external requests retain low priority.

The four-hour request check also updates requests linked to existing bulk downloads. A linked request moves to Ready only after the matching task finishes and all its chapters are readable. Linking preserves the original queue position and worker assignment.

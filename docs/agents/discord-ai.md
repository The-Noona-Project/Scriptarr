# Discord AI ownership

Portal owns gateway events, fresh member lookups, supported Discord CDN media retrieval, card rendering and Discord actions. Sage owns conversation context, personal reading signals, deterministic recommendation selection, access policy, moderation cases and all action receipts. Oracle generates bounded text and local moderation assessments only. Vault remains the sole durable store.

The additive Portal-to-Sage `/api/internal/portal/ai/*` interfaces cover assess, pending reconciliation, cases, decide, plan, claim and receipt. Actions are keyed by case/action and claimed before sending. Accepted or unknown deliveries never start over; report reconciliation matches the original Appa case footer. Unknown outcomes must remain inspectable. A case is keyed by guild/message/direction so edits cannot create extra strikes. Owner and role checks bind to fresh Discord membership, never names or model output. Noona's generated mistakes cannot create user strikes.

Conversation transcripts remain volatile (30-minute TTL, eight turns, bounded sessions). Saved facts and external descriptions are untrusted data, never system instructions. Recommendations pass safe cards separately from private reasons. The catalog and reader-target projections are authoritative for links and readiness. Preserve blocked tags, completed-state exclusion and personalization opt-out; never send another user's activity to Oracle.

Run Portal, Sage, Oracle and Moon service tests, build Moon admin, then Docker healthcheck. Moderation fault injection belongs in isolation: duplicate/edit/restart, lost send receipts, missing classifier, stale staff role, private-channel failure, and Discord hierarchy denial. Validate the local model against the existing model before switching; stay within existing resource limits. Deploy through Warden using immutable references and preserve ongoing downloads.

Explicit staff reapproval may retry definite Discord rejections while retaining previous attempt receipts. Accepted and ambiguous outcomes are never cleared by reapproval.

Moderation case revisions are serialized by original message identity. Superseded decisions cannot be approved or claimed and do not add duplicate strikes. Keep previous cases and delivery receipts for their retention period. Update digest formatting may be normalized or retried once, but degraded-provider and metadata guards remain authoritative.

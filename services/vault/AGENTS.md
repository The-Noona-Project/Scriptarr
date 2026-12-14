# Vault Agent Guide

Read this before editing `services/vault`.

## Role

Vault is Scriptarr's shared auth, settings, secrets, request, session, cache, progress, and generic job broker over
MySQL.

## Hard Rules

- Vault is the only first-party service allowed to talk to MySQL directly.
- Keep Vault as the supported broker to shared MySQL state.
- Keep hot shared reads cache-first with the Vault-owned TTL cache, and keep writes authoritative in MySQL with
  immediate cache refresh or invalidation.
- Keep generic async jobs and job tasks durable here so other services do not invent sidecar state stores.
- Preserve Raven title/chapter quality fields and durable downloadall job state; Missing Content and Portal DMs depend
  on those records surviving cache refreshes and MySQL restarts.
- Preserve Raven title/chapter WebP ingest fields. Reader targets should only choose chapters whose ingest status is
  ready, because CBZ-only chapters are not readable.
- Preserve brokered Portal trivia state, GitHub update digest state, and AI tool/proposal settings through normal
  settings storage and content reset; Portal and Sage depend on those records surviving restarts.
- Preserve service-to-service auth boundaries.
- Sage is the supported caller for Vault's HTTP surface. Other first-party services should not bypass Sage.
- Keep public docs concise and operational.
- Conversion leases, epoch fences, result acceptance, and chapter-plus-job completion require the dedicated transactional
  conversion store, including the global encoding pool lock. Generic job upserts cannot implement these transitions.
  Enforce 1–4 global slots and independently assigned 1–2 slots per worker inside that lock. Lowering limits preserves
  accepted leases and replay receipts. Timing-only heartbeats do not count as meaningful page progress.
  Multi-worker titles retain one durable worker assignment, seeded from legacy chapter history. Workers may handle
  several titles within their lane limits. Never auto-spread a title on sleep/expiry; explicit handoff waits for live
  leases/publication to settle and preserves idempotent receipts and completed content.
- Scoped run cleanup must retain title/alias identities and all user/operational history. Authorize canonical scope only
  from persisted task/append references or exact source/type identity; never expand it from metadata aliases or names.
- WebP readiness requires complete logical pages and every physical segment. Preserve omitted segment checkpoint fields
  during metadata-only catalogue writes; AVIF checkpoints stay compatible.
- If user, role, permission, or request-model contracts change, update docs and tests in the same change.

## Coding Map

- Durable MySQL-backed behavior lives in `lib/createStore.mjs`; cache-first wrappers live in
  `lib/createCachedStore.mjs`; HTTP routes live in `lib/createVaultApp.mjs`.
- Keep writes authoritative in MySQL, then refresh or invalidate Vault-owned caches before returning.
- Generic jobs and job tasks are the durable substrate for Warden updates, Raven `/downloadall`, Portal DMs, and other
  async work. Preserve their owner, kind, status, payload, result, and task ordering contracts.
- Permission groups, sessions, API keys, requests, reader state, follows, bookmarks, and Raven catalog records are
  shared product contracts. Add route and store tests when any of those shapes change.
- Compact card reader targets are Vault-owned state projections. Keep the service route bounded by title ids and user
  id, prefer progress/bookmarks over next unread over first readable chapter, and invalidate the reader-target cache
  whenever progress, read state, bookmarks, or Raven chapter rows change.
- Prove Vault changes with `npm --workspace services/vault test`; use `npm run docker:healthcheck` when migrations,
  startup, cache behavior, or cross-service contracts change.

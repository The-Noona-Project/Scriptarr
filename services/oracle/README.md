<!-- Keep this README user-facing; move contributor-only implementation detail into docs/agents or AGENTS.md. -->

# Oracle

Optional local embeddings support catalogue recommendations and approved guidance. The private worker handles
queries and reviewed examples. A separate GPU can process public catalogue batches. See
[worker setup](../../ServerAdmin.md#optional-knowledge-workers) for the deployment and privacy controls.

Local moderation distinguishes check failures from content needing review. The total assessment deadline is 15 seconds including queued work; local text calls have a 12-second timeout and no hidden retries. Moderation status reports recent text and image checks separately. Process health or installed weights alone do not prove classification is ready. No external provider receives moderation content.

Oracle provides Scriptarr's read-only AI replies for Noona and Appa.

Cross-host deployments set `SCRIPTARR_REQUIRE_SERVICE_AUTH=true`: every route except `/health` requires Oracle's
service bearer token. Startup rejects missing or development-default tokens when this requirement is enabled.
Malformed credentials receive HTTP `401`. Publish Oracle only to the private application network and allow the core host to reach it.
LocalAI generation is limited by `SCRIPTARR_ORACLE_MAX_CONCURRENT_GENERATIONS` (default `1`, maximum `4`); callers
whose five-second queue wait expires receive the normal degraded response rather than starting another generation.
Health and status requests do not occupy generation slots.

Oracle now runs as a small FastAPI service. It starts disabled on install, defaults to OpenAI configuration, and stays
read-only in v1. Moon admin can later switch Oracle to the embedded LocalAI runtime when the server admin is ready for
the longer install or startup time.

Oracle no longer talks directly to Vault or Warden. Its first-party Scriptarr reads now go through Sage's internal
broker routes, while external LLM traffic still goes directly to OpenAI or LocalAI through OpenAI-compatible requests.

Oracle preserves the same internal contract used elsewhere in Scriptarr:

- `GET /health`
- `GET /api/status`
- `POST /api/chat`

`GET /api/status` returns saved runtime state and cached embedded LocalAI generation-readiness details immediately. It
does not start a slow generation probe on ordinary status reads; explicit LocalAI lifecycle and readiness actions still
perform the real `scriptarr-ok` probe before marking the embedded model ready.

`POST /api/chat` still accepts the existing `{ "message": "..." }` payload. Sage may also include an optional
`personaName` (`Noona` or `Appa`) and `context` object for brokered surfaces such as public Discord mention chat and
Appa admin mentions. That context can carry persona hints, summarized Noona memory, user display information, and
read-only status/library/trivia context. Oracle treats it as background only; it does not store memory, execute tools,
mutate Scriptarr, or reveal raw identifiers/secrets back to Discord.
Obvious status and presence prompts such as `online`, `connected`, `reachable`, `there`, `alive`, `status`, and
`health` short-circuit to a read-only bounded status reply before any LLM call. When Sage does include curated
`serviceHealth` or Discord runtime context, Oracle treats those summaries as the current bounded status check and avoids
claiming it lacks live status.
Sage-curated GitHub update-summary requests bypass that status shortcut, even when the prompt mentions callback,
health, or availability wording, so Noona can generate the public update post body instead of receiving a generic
status reply.
Sage may also include a small `visualIdentity` context for Noona and Appa appearance questions; Oracle treats those
descriptions as read-only persona background and does not inspect image files directly.

Moon admin now manages Oracle from `/admin/system/ai` through Sage. That page saves provider, model, temperature, and
masked OpenAI key state, shows Oracle health, and sends a small brokered test prompt without exposing Oracle directly
to the browser.

Oracle also exposes `GET /api/models?provider=openai|localai` for Sage-brokered admin model discovery. OpenAI models
are filtered to Oracle-compatible text or chat families, while LocalAI models are read from the OpenAI-compatible
`/v1/models` endpoint. `POST /api/assist` includes the bounded `review-noona-public-chat` task, which returns a
normalized Appa review decision for Sage; Oracle does not post corrections or write audit events itself.

Oracle returns provider-specific degraded replies when OpenAI or LocalAI fails. The LLM call timeout defaults to 60
seconds and can be tuned with `SCRIPTARR_ORACLE_LLM_TIMEOUT_SECONDS`, which gives CPU-only LocalAI enough room for
small admin test prompts.

Embedded LocalAI startup is deploy-safe. After Oracle prepares its local cache, it starts a background auto-start check
only when Oracle is enabled, the selected provider is `localai`, the selected GGUF model already exists in persistent
storage, no remove action is active, and the runtime can pass a real `scriptarr-ok` generation probe. Missing models or
slow warmup leave Oracle and the broader Scriptarr stack healthy while `/admin/system/ai` shows the startup phase and
last gate reason. If Oracle starts before Sage/Vault settings are available, later health, status, model-list, or chat
requests retry the embedded startup once the saved settings show Oracle enabled for LocalAI.
When Warden gives Oracle NVIDIA runtime access, embedded LocalAI rejects a stale cached CPU-only backend and prepares a
GPU-capable backend so generation does not silently stay on the CPU path after a container recreate.

The service keeps the existing env names for Sage, OpenAI, and LocalAI so Warden, Moon, Sage, and Portal do not need
to change how they configure or call Oracle.


### Noona conversation and Appa moderation

Noona can chat in configured conversation channels, answer direct mentions or replies, and recommend reader-ready titles. Reader roles are configured in Discord settings. Recommendations use your own reading interests; public cards never include your reading history. Ask Noona to disable personalization, view remembered notes, or forget them.

Appa assesses content locally using temporary, speaker-aware conversation context. Ordinary profanity, book titles, fragments, corrections and friendly banter are allowed. A text concern needs a specific rule and exact supporting evidence in the current author's message; another speaker's words or a model's confidence alone cannot establish a violation. Missing context alone is allowed. Images and unsupported media remain staff-reviewed. Penalties, feedback and rollout policy are owned by the moderation settings in **Admin → Discord**; timeouts require explicit staff approval.

## Local Noona conversations

The optional Noona pilot uses the configured local model. A local agent can suggest an answer or a limited action. Short follow-up questions can refer to the last exchange. If it repeats its input instead of answering, Noona discards the response. Discord permissions, confirmations and request reviews still apply. When the local model is unavailable, basic catalogue commands and staff status checks remain independent of generation. Page reading requires the separate desktop vision model described in [ServerAdmin.md](../../ServerAdmin.md).

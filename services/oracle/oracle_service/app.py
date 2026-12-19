from __future__ import annotations
from .moderation import bounded_assess, assessment_status, unavailable as moderation_unavailable

"""FastAPI entrypoint and route handlers for the Oracle service."""

import asyncio
import hmac
import json
import logging
import re

import httpx
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from .config import OracleConfig, resolve_oracle_config
from .embedded_localai import EmbeddedLocalAiManager, default_local_ai_model_name
from .llm import invoke_oracle
from .inference_gate import InferenceGate
from .runtime_settings import resolve_oracle_runtime_settings
from .sage_client import SageClient
from .status import read_scriptarr_status

LOGGER = logging.getLogger("scriptarr.oracle")
OPENAI_MODELS_URL = "https://api.openai.com/v1/models"
LOCALAI_DEFAULT_MODEL = "Hermes-3-Llama-3.1-8B-Q4_K_S.gguf"
OPENAI_COMPATIBLE_PREFIXES = ("gpt-", "o1", "o3", "o4", "chatgpt-")
OPENAI_INCOMPATIBLE_MODEL_TOKENS = (
    "audio",
    "babbage",
    "codex",
    "computer-use",
    "dall-e",
    "davinci",
    "embedding",
    "image",
    "moderation",
    "realtime",
    "search",
    "sora",
    "transcribe",
    "tts",
    "whisper"
)
LOCALAI_MODEL_DISCOVERY_NETWORK_ERRORS = (
    "name or service not known",
    "temporary failure in name resolution",
    "connection refused",
    "all connection attempts failed",
    "connection aborted"
)
LOCALAI_STARTUP_RETRY_GATES = {"settings_unavailable", "oracle_disabled", "provider_not_localai"}
STATUS_PROMPT_PATTERN = re.compile(
    r"status|health|healthy|boot|callback|alive|online|offline|available|responding|connected|reachable|\bthere\b|\bup\b|\bdown\b|broken|working",
    re.IGNORECASE,
)


def _localai_models_url(base_url: str) -> str:
    normalized = base_url.rstrip("/")
    # Admin settings may point at either the bare host or an OpenAI-style /v1 base.
    if normalized.endswith("/v1"):
        normalized = normalized[:-3]
    return f"{normalized}/v1/models"


async def probe_local_ai(runtime) -> bool:
    try:
        async with httpx.AsyncClient(timeout=1.2) as client:
            response = await client.get(_localai_models_url(runtime.local_ai_base_url))
        return response.is_success
    except Exception:  # noqa: BLE001
        return False


def _provider_label(provider: str) -> str:
    return "LocalAI" if provider == "localai" else "OpenAI" if provider == "openai" else "the AI provider"


def _provider_fallback_reply(persona_name: str, provider: str) -> str:
    return f"{persona_name} is in read-only fallback mode because {_provider_label(provider)} is unavailable right now."


def _normalize_string(value: object, fallback: str = "") -> str:
    normalized = str(value).strip() if value is not None else ""
    return normalized or fallback


def _is_status_prompt(message: str) -> bool:
    return bool(STATUS_PROMPT_PATTERN.search(message or ""))


def _should_bypass_status_prompt(context: object) -> bool:
    if not isinstance(context, dict):
        return False
    source = _normalize_string(context.get("source")).lower()
    return source.startswith("github-update-check")


def _build_status_reply(persona_name: str, status_payload: dict[str, object], runtime: object) -> str:
    persona = _normalize_string(persona_name, "Noona")
    stack_text = "The stack responded." if status_payload.get("ok") else "The stack status is currently degraded."
    ai_text = "AI chat is enabled." if getattr(runtime, "enabled", False) else "AI chat is currently off."
    if persona.lower() == "appa":
        return f"Appa checked Scriptarr. {stack_text} {ai_text}"
    return f"{persona} is online. {stack_text} {ai_text}"


def _normalize_provider(value: object, fallback: str = "openai") -> str:
    normalized = _normalize_string(value, fallback).lower()
    return normalized if normalized in {"openai", "localai"} else fallback


def _short_string(value: object, limit: int = 600) -> str:
    normalized = _normalize_string(value)
    return normalized[:limit].strip()


def _assist_fallback(task: str) -> dict[str, object]:
    payload = {
        "ok": True,
        "degraded": True,
        "task": task,
        "text": "",
        "decision": None
    }
    if task == "review-noona-public-chat":
        payload["decision"] = {
            "verdict": "ok",
            "severity": "none",
            "score": 0,
            "reasons": ["Oracle review is unavailable; no serious issue was asserted."],
            "correctionText": ""
        }
    return payload


def _normalize_review_decision(value: object) -> dict[str, object]:
    source = value if isinstance(value, dict) else {}
    verdict = _normalize_string(source.get("verdict") or source.get("decision"), "ok").lower()
    severity = _normalize_string(source.get("severity"), "serious" if verdict == "correct" else "none").lower()
    reasons = source.get("reasons") if isinstance(source.get("reasons"), list) else []
    if source.get("reason"):
        reasons = [*reasons, source.get("reason")]
    try:
        score = float(source.get("score") or (1 if verdict == "correct" else 0))
    except (TypeError, ValueError):
        score = 1 if verdict == "correct" else 0
    return {
        "verdict": verdict if verdict in {"ok", "correct"} else "ok",
        "severity": severity if severity in {"none", "low", "medium", "serious", "high", "critical"} else "none",
        "score": max(0, min(1, score)),
        "reasons": [_short_string(reason, 180) for reason in reasons if _normalize_string(reason)][:5],
        "correctionText": _short_string(source.get("correctionText") or source.get("correction") or source.get("text"), 900)
    }


def _parse_review_decision(text: str) -> dict[str, object]:
    normalized = _normalize_string(text)
    if not normalized:
        return _normalize_review_decision({})
    try:
        return _normalize_review_decision(json.loads(normalized))
    except Exception:  # noqa: BLE001
        match = re.search(r"\{.*\}", normalized, re.DOTALL)
        if match:
            try:
                return _normalize_review_decision(json.loads(match.group(0)))
            except Exception:  # noqa: BLE001
                pass
    return _normalize_review_decision({
        "verdict": "ok",
        "severity": "none",
        "reasons": ["Structured review output was not valid JSON."],
        "correctionText": ""
    })


def _provider_default_model(provider: str, config: OracleConfig) -> str:
    if provider == "localai":
        return default_local_ai_model_name(config)
    return _normalize_string(config.open_ai_model, "gpt-4.1-mini")


def _selected_model_for_provider(provider: str, runtime, config: OracleConfig) -> str:
    if provider == runtime.provider:
        return _normalize_string(runtime.model, _provider_default_model(provider, config))
    return _provider_default_model(provider, config)


def _model_option(model_id: str) -> dict[str, str]:
    return {
        "id": model_id,
        "label": model_id
    }


def _extract_model_ids(payload: object) -> list[str]:
    data = payload.get("data") if isinstance(payload, dict) else payload
    entries = data if isinstance(data, list) else []
    model_ids: list[str] = []
    seen: set[str] = set()
    for entry in entries:
        model_id = _normalize_string(entry.get("id") if isinstance(entry, dict) else entry)
        if not model_id or model_id in seen:
            continue
        seen.add(model_id)
        model_ids.append(model_id)
    return model_ids


def _is_oracle_compatible_openai_model(model_id: str) -> bool:
    normalized = model_id.lower()
    candidate = normalized[3:] if normalized.startswith("ft:") else normalized
    if any(token in candidate for token in OPENAI_INCOMPATIBLE_MODEL_TOKENS):
        return False
    return candidate.startswith(OPENAI_COMPATIBLE_PREFIXES)


def _fallback_models_payload(provider: str, selected_model: str, config: OracleConfig, error: str) -> dict[str, object]:
    fallback_model = _normalize_string(selected_model, _provider_default_model(provider, config))
    return {
        "provider": provider,
        "selectedModel": fallback_model,
        "models": [_model_option(fallback_model)],
        "source": "current" if _normalize_string(selected_model) else "default",
        "ok": False,
        "error": error
    }


def _model_discovery_error_message(provider: str, error: Exception) -> str:
    raw_error = str(error)
    if provider != "localai":
        return raw_error
    lowered = raw_error.lower()
    is_network_error = isinstance(error, (httpx.ConnectError, httpx.ConnectTimeout, httpx.ReadTimeout))
    if is_network_error or any(token in lowered for token in LOCALAI_MODEL_DISCOVERY_NETWORK_ERRORS):
        return (
            "LocalAI is not reachable yet. Install or start LocalAI and wait for the runtime to report ready, "
            "then refresh the model list."
        )
    return raw_error


def _models_payload(provider: str, model_ids: list[str], selected_model: str, config: OracleConfig) -> dict[str, object]:
    unique_ids = sorted(dict.fromkeys(model_ids), key=lambda value: value.lower())
    if not unique_ids:
        return _fallback_models_payload(provider, selected_model, config, "No compatible models were returned.")
    selected = _normalize_string(selected_model)
    default_model = _provider_default_model(provider, config)
    if selected not in unique_ids:
        selected = default_model if default_model in unique_ids else unique_ids[0]
    return {
        "provider": provider,
        "selectedModel": selected,
        "models": [_model_option(model_id) for model_id in unique_ids],
        "source": "live",
        "ok": True,
        "error": None
    }


async def fetch_models_json(url: str, headers: dict[str, str] | None = None) -> object:
    async with httpx.AsyncClient(timeout=5.0) as client:
        response = await client.get(url, headers=headers or {})
    response.raise_for_status()
    return response.json()


async def discover_provider_models(*, provider: str, runtime, config: OracleConfig, fetch_models_json_fn=fetch_models_json) -> dict[str, object]:
    normalized_provider = _normalize_provider(provider, runtime.provider)
    selected_model = _selected_model_for_provider(normalized_provider, runtime, config)

    try:
        if normalized_provider == "localai":
            payload = await fetch_models_json_fn(_localai_models_url(runtime.local_ai_base_url), {})
            return _models_payload(normalized_provider, _extract_model_ids(payload), selected_model, config)

        if not runtime.open_ai_api_key_configured:
            return _fallback_models_payload(normalized_provider, selected_model, config, "OpenAI API key is not configured.")

        payload = await fetch_models_json_fn(OPENAI_MODELS_URL, {
            "Authorization": f"Bearer {runtime.open_ai_api_key}"
        })
        model_ids = [model_id for model_id in _extract_model_ids(payload) if _is_oracle_compatible_openai_model(model_id)]
        return _models_payload(normalized_provider, model_ids, selected_model, config)
    except Exception as error:  # noqa: BLE001
        message = _model_discovery_error_message(normalized_provider, error)
        return _fallback_models_payload(normalized_provider, selected_model, config, message)


def create_app(
    *,
    logger: logging.Logger | None = None,
    config: OracleConfig | None = None,
    sage_client=None,
    probe_local_ai_fn=probe_local_ai,
    invoke_oracle_fn=invoke_oracle,
    fetch_models_json_fn=fetch_models_json,
    embedded_local_ai=None
) -> FastAPI:
    active_logger = logger or LOGGER
    active_config = config or resolve_oracle_config()
    if active_config.require_service_auth and (
        not active_config.service_token.strip()
        or active_config.service_token.strip().lower().endswith("-dev-token")
    ):
        raise ValueError("Service authentication requires an explicit non-development token.")
    active_sage_client = sage_client or SageClient(active_config.sage_base_url, active_config.service_token)
    embedded_runtime = embedded_local_ai or EmbeddedLocalAiManager(config=active_config, logger=active_logger)
    app = FastAPI()
    inference_gate = InferenceGate(active_config.max_concurrent_generations)

    @app.middleware("http")
    async def require_service_auth(request: Request, call_next):
        if active_config.require_service_auth and request.url.path != "/health":
            authorization = request.headers.get("authorization", "")
            supplied = authorization[7:].strip() if authorization.lower().startswith("bearer ") else ""
            if not supplied or not hmac.compare_digest(supplied.encode("utf-8"), active_config.service_token.encode("utf-8")):
                return JSONResponse(status_code=401, content={"error": "Missing or invalid service token."})
        return await call_next(request)

    async def invoke_bounded(runtime, persona_name, message, context=None):
        async def generate():
            if context is not None:
                return await invoke_oracle_fn(runtime, persona_name, message, context)
            return await invoke_oracle_fn(runtime, persona_name, message)
        if runtime.provider == "localai":
            return await inference_gate.invoke(generate)
        return await generate()

    @app.on_event("startup")
    async def startup_embedded_local_ai() -> None:
        await embedded_runtime.prepare()
        if not active_config.local_ai_embedded_enabled:
            return
        try:
            runtime = await resolve_oracle_runtime_settings(config=active_config, sage_client=active_sage_client)
        except Exception as error:  # noqa: BLE001
            active_logger.warning("Oracle could not resolve settings for embedded LocalAI startup.", extra={"error": str(error)})
            embedded_runtime.record_startup_gate(gate_reason="settings_unavailable", error=str(error))
            return
        embedded_runtime.start_startup_auto_start(runtime)

    @app.on_event("shutdown")
    async def shutdown_embedded_local_ai() -> None:
        if hasattr(embedded_runtime, "cancel_startup_auto_start"):
            await embedded_runtime.cancel_startup_auto_start()
        if hasattr(embedded_runtime, "cancel_download_tasks"):
            await embedded_runtime.cancel_download_tasks()
        await embedded_runtime.stop()

    async def local_ai_available(runtime) -> bool:
        if active_config.local_ai_embedded_enabled:
            return await embedded_runtime.is_ready()
        return await probe_local_ai_fn(runtime)

    async def embedded_health_payload() -> dict[str, object] | None:
        if not active_config.local_ai_embedded_enabled:
            return None
        if hasattr(embedded_runtime, "health_status"):
            return embedded_runtime.health_status()
        return await embedded_runtime.status()

    def maybe_start_embedded_local_ai(runtime) -> None:
        if not active_config.local_ai_embedded_enabled:
            return
        if runtime.enabled is not True or runtime.provider != "localai":
            return
        if not hasattr(embedded_runtime, "start_startup_auto_start"):
            return
        startup = embedded_runtime.startup_status() if hasattr(embedded_runtime, "startup_status") else {}
        phase = _normalize_string(startup.get("phase"))
        gate_reason = _normalize_string(startup.get("gateReason"))
        model_changed = phase not in {"checking", "starting", "warming"} and bool(startup.get("model")) and startup.get("model") != runtime.model
        should_retry = model_changed or phase in {"", "idle", "cancelled"} or (phase == "skipped" and gate_reason in LOCALAI_STARTUP_RETRY_GATES)
        if should_retry:
            embedded_runtime.start_startup_auto_start(runtime)

    @app.get("/health")
    async def health() -> dict[str, object]:
        status, runtime = await asyncio.gather(
            read_scriptarr_status(active_sage_client),
            resolve_oracle_runtime_settings(config=active_config, sage_client=active_sage_client)
        )
        maybe_start_embedded_local_ai(runtime)
        return {
            "ok": True,
            "service": "scriptarr-oracle",
            "persona": active_config.noona_persona_name,
            "enabled": runtime.enabled,
            "provider": runtime.provider,
            "model": runtime.model,
            "localAiBaseUrl": runtime.local_ai_base_url,
            "openAiApiKeyConfigured": runtime.open_ai_api_key_configured,
            "embeddedLocalAi": await embedded_health_payload(),
            "status": status
        }

    @app.get("/api/status")
    async def status() -> dict[str, object]:
        status_payload, runtime = await asyncio.gather(
            read_scriptarr_status(active_sage_client),
            resolve_oracle_runtime_settings(config=active_config, sage_client=active_sage_client)
        )
        maybe_start_embedded_local_ai(runtime)
        return {
            **status_payload,
            "oracle": {
                "enabled": runtime.enabled,
                "provider": runtime.provider,
                "model": runtime.model,
                "embeddedLocalAi": await embedded_runtime.status() if active_config.local_ai_embedded_enabled else None
            }
        }

    @app.get("/api/models")
    async def models(request: Request) -> dict[str, object]:
        runtime = await resolve_oracle_runtime_settings(config=active_config, sage_client=active_sage_client)
        maybe_start_embedded_local_ai(runtime)
        provider = _normalize_provider(request.query_params.get("provider"), runtime.provider)
        if provider == "localai" and active_config.local_ai_embedded_enabled:
            return embedded_runtime.model_options_payload(_selected_model_for_provider(provider, runtime, active_config))
        return await discover_provider_models(
            provider=provider,
            runtime=runtime,
            config=active_config,
            fetch_models_json_fn=fetch_models_json_fn
        )

    @app.post("/api/noona/turn")
    async def companion_turn(request: Request):
        from .companion import run_turn
        try:
            runtime = await resolve_oracle_runtime_settings(config=active_config, sage_client=active_sage_client)
            if runtime.enabled and runtime.provider == "localai" and await local_ai_available(runtime):
                body = await request.json()
                if isinstance(body, dict):
                    return await inference_gate.invoke(lambda: run_turn(runtime, body))
        except (OSError, ValueError, TypeError, KeyError, IndexError, RuntimeError, asyncio.TimeoutError):
            pass
        return JSONResponse(status_code=503, content={"degraded": True})

    @app.post("/api/chat")
    async def chat(request: Request):
        try:
            body = await request.json()
        except Exception:  # noqa: BLE001
            body = {}
        message = str((body or {}).get("message") or "").strip()
        context = (body or {}).get("context") if isinstance(body, dict) else None
        context_persona = (context or {}).get("personaName") if isinstance(context, dict) else ""
        persona_name = _normalize_string((body or {}).get("personaName") or context_persona, active_config.noona_persona_name)
        if persona_name.lower() not in {"noona", "appa"}:
            persona_name = active_config.noona_persona_name
        if not message:
            active_logger.warning("Oracle chat request was missing a message.")
            return JSONResponse(status_code=400, content={"error": "message is required."})

        status_payload, runtime = await asyncio.gather(
            read_scriptarr_status(active_sage_client),
            resolve_oracle_runtime_settings(config=active_config, sage_client=active_sage_client)
        )
        maybe_start_embedded_local_ai(runtime)
        # Short-circuit obvious health/status prompts so Oracle can answer without an LLM round trip.
        if _is_status_prompt(message) and not _should_bypass_status_prompt(context):
            return {
                "ok": True,
                "reply": _build_status_reply(persona_name, status_payload, runtime),
                "status": status_payload
            }

        if not runtime.enabled:
            return {
                "ok": True,
                "disabled": True,
                "reply": (
                    f"{persona_name} is currently off. Add an OpenAI API key or switch to LocalAI "
                    "from Moon admin, then enable Oracle when you're ready."
                ),
                "status": status_payload
            }

        if runtime.provider == "openai" and not runtime.open_ai_api_key_configured:
            return {
                "ok": True,
                "disabled": True,
                "reply": f"{persona_name} is configured for OpenAI, but the API key has not been set yet.",
                "status": status_payload
            }

        try:
            if runtime.provider == "localai" and not await local_ai_available(runtime):
                active_logger.warning(
                    "Oracle fell back because LocalAI was unavailable.",
                    extra={
                        "provider": runtime.provider,
                        "localAiBaseUrl": runtime.local_ai_base_url
                    }
                )
                return {
                    "ok": True,
                    "degraded": True,
                    "reply": _provider_fallback_reply(persona_name, runtime.provider),
                    "status": status_payload,
                    "error": "LocalAI probe failed."
                }

            # Sage-curated context is background only; invoke_oracle_fn handles the guardrail prompt.
            if isinstance(context, dict) and context:
                reply = await invoke_bounded(runtime, persona_name, message, context)
            else:
                reply = await invoke_bounded(runtime, persona_name, message)
            if not isinstance(reply, str) or not reply.strip():
                raise ValueError("Empty model reply")
            return {
                "ok": True,
                "reply": reply,
                "status": status_payload
            }
        except Exception as error:  # noqa: BLE001
            active_logger.error(
                "Oracle fell back after chat generation failed.",
                extra={
                    "provider": runtime.provider,
                    "error": str(error)
                }
            )
            return {
                "ok": True,
                "degraded": True,
                "reply": _provider_fallback_reply(persona_name, runtime.provider),
                "status": status_payload,
                "error": str(error)
            }

    @app.get("/api/moderation/status")
    async def moderation_status():
        return assessment_status()

    @app.post("/api/moderate")
    async def moderate(request: Request):
        try:
            async with asyncio.timeout(15):
                runtime = await resolve_oracle_runtime_settings(config=active_config, sage_client=active_sage_client)
                body = await request.json()
                if not isinstance(body, dict):
                    return JSONResponse(status_code=400, content={"error": "An object is required."})
                return await bounded_assess(runtime, body, inference_gate)
        except TimeoutError:
            return moderation_unavailable("timeout")
        except Exception:
            return moderation_unavailable("unavailable")

    @app.post("/api/assist")
    async def assist(request: Request):
        try:
            body = await request.json()
        except Exception:  # noqa: BLE001
            body = {}

        task = _normalize_string((body or {}).get("task"), "message")
        runtime = await resolve_oracle_runtime_settings(config=active_config, sage_client=active_sage_client)
        if not runtime.enabled:
            return {
                **_assist_fallback(task),
                "disabled": True,
                "reason": "Oracle is disabled."
            }
        if runtime.provider == "openai" and not runtime.open_ai_api_key_configured:
            return {
                **_assist_fallback(task),
                "disabled": True,
                "reason": "OpenAI API key is not configured."
            }

        try:
            if runtime.provider == "localai" and not await local_ai_available(runtime):
                return {
                    **_assist_fallback(task),
                    "reason": "LocalAI probe failed."
                }

            deterministic = _short_string((body or {}).get("deterministicContent"))
            prompt = _short_string((body or {}).get("prompt"), 1200)
            context = (body or {}).get("context") if isinstance((body or {}).get("context"), dict) else {}
            # Keep the assist prompts narrow so Oracle stays read-only and bounded.
            if task == "match-title":
                message = (
                    "Decide whether a user's guess should be accepted for a title trivia game. "
                    "Return JSON with keys matched(boolean), confidence(0-1), reason(short). "
                    f"Context: {context}. Guess prompt: {prompt}"
                )
            elif task == "review-noona-public-chat":
                message = (
                    "Review Noona's public Discord reply for serious issues only: leaked secrets or credentials, "
                    "unsafe action claims, admin-boundary mistakes, or clearly wrong operational facts. "
                    "Return only JSON with keys verdict('ok'|'correct'), severity('none'|'low'|'medium'|'serious'|'high'|'critical'), "
                    "score(0-1), reasons(array of short strings), correctionText(short public correction or empty). "
                    "Do not correct style, harmless uncertainty, or minor wording. "
                    f"User prompt excerpt: {prompt}. Noona reply excerpt: {deterministic}. Context: {context}"
                )
            elif task == "message":
                message = (
                    "Append one concise, non-critical sentence to this deterministic Scriptarr Discord message. "
                    "Do not change facts, links, statuses, or moderation wording. "
                    f"Message: {deterministic}. Context: {context}"
                )
            else:
                message = (
                    "Help summarize this Scriptarr admin assist request in one concise sentence. "
                    f"Task: {task}. Prompt: {prompt}. Context: {context}"
                )

            persona_name = "Appa" if task == "review-noona-public-chat" else active_config.noona_persona_name
            text = await invoke_bounded(runtime, persona_name, message)
            if task == "review-noona-public-chat":
                decision = _parse_review_decision(text)
                return {
                    "ok": True,
                    "task": task,
                    "text": "",
                    "decision": decision
                }
            return {
                "ok": True,
                "task": task,
                "text": _short_string(text, 500),
                "decision": None
            }
        except Exception as error:  # noqa: BLE001
            active_logger.warning(
                "Oracle assist degraded.",
                extra={
                    "task": task,
                    "provider": runtime.provider,
                    "error": str(error)
                }
            )
            return {
                **_assist_fallback(task),
                "error": str(error)
            }

    @app.get("/api/localai/profile")
    async def localai_profile() -> dict[str, object]:
        status_payload = await embedded_runtime.status()
        return {
            "selectedProfile": status_payload.get("configuredProfile", {}).get("key", "nvidia"),
            "profiles": status_payload.get("profiles", []),
            "embedded": True
        }

    @app.get("/api/localai/status")
    async def localai_status() -> dict[str, object]:
        return await embedded_runtime.status()

    @app.post("/api/localai/probe")
    async def localai_probe() -> dict[str, object]:
        return await embedded_runtime.probe_generation(force=True)

    @app.post("/api/localai/actions/{action}")
    async def localai_action(action: str, request: Request):
        normalized_action = action if action in {"install", "start", "remove"} else ""
        if not normalized_action:
            return JSONResponse(status_code=404, content={"error": "Unknown LocalAI action."})
        try:
            body = await request.json()
        except Exception:  # noqa: BLE001
            body = {}
        requested_by = body.get("requestedBy") if isinstance(body, dict) else {}
        model_url = _normalize_string(body.get("modelUrl") or body.get("model")) if isinstance(body, dict) else ""
        job = await embedded_runtime.start_ensure_job(
            action=normalized_action,
            model_url=model_url or None,
            huggingface_token=_normalize_string(body.get("huggingfaceToken")) if isinstance(body, dict) else "",
            download_model=normalized_action == "install",
            requested_by=requested_by if isinstance(requested_by, dict) else {}
        )
        status_payload = await embedded_runtime.status()
        return {
            "ok": True,
            **status_payload,
            "job": job
        }

    active_logger.info(
        "Oracle app initialized.",
        extra={
            "persona": active_config.noona_persona_name
        }
    )
    return app

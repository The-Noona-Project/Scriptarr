from __future__ import annotations

"""Embedded LocalAI runtime manager for Oracle.

Oracle remains read-only for Scriptarr data. This module only owns Oracle's
private LocalAI process and GGUF model cache.
"""

import asyncio
import os
import shlex
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx

from .config import OracleConfig

GENERATION_PROBE_EXPECTED_TEXT = "scriptarr-ok"
GENERATION_PROBE_TTL_SECONDS = 60
GENERATION_PROBE_TIMEOUT_SECONDS = 45
GENERATION_PROBE_MAX_TOKENS = 16
GENERATION_PROBE_ATTEMPTS = 3
GENERATION_PROBE_RETRY_DELAY_SECONDS = 10
LOCALAI_READY_WAIT_SECONDS = 180
LOCALAI_READY_WAIT_INTERVAL_SECONDS = 2
LOCALAI_DOWNLOAD_JOB_HISTORY_LIMIT = 25
LOCALAI_DOWNLOAD_CONNECT_TIMEOUT_SECONDS = 20
LOCALAI_DOWNLOAD_READ_TIMEOUT_SECONDS = 120
LOCALAI_DOWNLOAD_WRITE_TIMEOUT_SECONDS = 60
LOCALAI_DOWNLOAD_POOL_TIMEOUT_SECONDS = 20


class EmbeddedLocalAiError(RuntimeError):
    """Raised when a LocalAI model or runtime operation cannot complete."""


@dataclass(frozen=True)
class HuggingFaceModelRef:
    repo_id: str
    filename: str

    @property
    def local_name(self) -> str:
        return Path(self.filename).name

    @property
    def download_url(self) -> str:
        return f"https://huggingface.co/{self.repo_id}/resolve/main/{quote(self.filename)}"


def _normalize_string(value: object, fallback: str = "") -> str:
    text = str(value or "").strip()
    return text or fallback


def _now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _safe_text(value: object, limit: int = 240) -> str:
    return _normalize_string(value)[:limit].strip()


def parse_huggingface_model(model_url: str) -> HuggingFaceModelRef:
    if not model_url.startswith("huggingface://"):
        raise EmbeddedLocalAiError("Model URL must use huggingface://owner/repo/file.gguf.")
    parts = [part for part in model_url.removeprefix("huggingface://").split("/") if part]
    if len(parts) < 3:
        raise EmbeddedLocalAiError("Model URL must include owner, repo, and filename.")
    repo_id = "/".join(parts[:2])
    filename = "/".join(parts[2:])
    if not filename.lower().endswith(".gguf"):
        raise EmbeddedLocalAiError("Model URL must point to a .gguf file.")
    return HuggingFaceModelRef(repo_id=repo_id, filename=filename)


def default_local_ai_model_name(config: OracleConfig) -> str:
    try:
        return parse_huggingface_model(config.local_ai_default_model_url).local_name
    except EmbeddedLocalAiError:
        return "Hermes-3-Llama-3.1-8B-Q4_K_S.gguf"


def normalize_local_ai_model_id(value: object, config: OracleConfig) -> str:
    model = _normalize_string(value)
    if not model or model == "gpt-4":
        return default_local_ai_model_name(config)
    if model.startswith("huggingface://"):
        return parse_huggingface_model(model).local_name
    return model


def _split_model_urls(config: OracleConfig) -> list[str]:
    urls = [config.local_ai_default_model_url]
    urls.extend(part.strip() for part in config.local_ai_alternate_model_urls.split(",") if part.strip())
    seen: set[str] = set()
    unique: list[str] = []
    for url in urls:
        if url not in seen:
            seen.add(url)
            unique.append(url)
    return unique


def _has_nvidia_device() -> bool:
    return Path("/dev/nvidia0").exists()


def _expects_nvidia_runtime() -> bool:
    profile = _normalize_string(os.getenv("SCRIPTARR_ORACLE_LOCALAI_GPU_PROFILE") or os.getenv("SCRIPTARR_GPU_HINT")).lower()
    return profile == "nvidia"


def _resolve_gpu_layers(value: str) -> int:
    text = _normalize_string(value).lower()
    if not text or text == "auto":
        return 32 if _has_nvidia_device() or _expects_nvidia_runtime() else 0
    try:
        return max(0, int(text))
    except ValueError:
        return 0


def _yaml_string(value: object) -> str:
    return "\"" + str(value).replace("\\", "\\\\").replace("\"", "\\\"") + "\""


class EmbeddedLocalAiManager:
    """Manage Oracle's best-effort embedded LocalAI process and model cache."""

    def __init__(self, *, config: OracleConfig, logger) -> None:
        self.config = config
        self.logger = logger
        self.process: asyncio.subprocess.Process | None = None
        self.last_error = ""
        self.message = "Embedded LocalAI is disabled."
        self.updated_at = _now_iso()
        self._generation_probe: dict[str, Any] | None = None
        self._generation_probe_key = ""
        self._download_jobs: dict[str, dict[str, Any]] = {}
        self._download_tasks: dict[str, asyncio.Task] = {}
        self._startup_task: asyncio.Task | None = None
        self._manual_remove_requested = False
        self._startup_state: dict[str, Any] = {
            "phase": "idle",
            "gateReason": "",
            "lastError": "",
            "lastCheckedAt": "",
            "probePassed": False,
            "model": ""
        }

    @property
    def enabled(self) -> bool:
        return bool(self.config.local_ai_embedded_enabled)

    @property
    def base_url(self) -> str:
        return self.config.local_ai_base_url.rstrip("/").removesuffix("/v1")

    def _mark(self, *, message: str = "", error: str = "") -> None:
        if message:
            self.message = message
        self.last_error = error
        self.updated_at = _now_iso()

    def _model_path(self, model_url: str | None = None) -> Path:
        selected = model_url or self.config.local_ai_default_model_url
        return Path(self.config.local_ai_models_dir) / parse_huggingface_model(selected).local_name

    def _model_url_for_id(self, model_id: str) -> str:
        for url in _split_model_urls(self.config):
            try:
                if parse_huggingface_model(url).local_name == model_id:
                    return url
            except EmbeddedLocalAiError:
                continue
        return self.config.local_ai_default_model_url

    def _write_model_config(self, model_url: str | None = None) -> str:
        model_ref = parse_huggingface_model(model_url or self.config.local_ai_default_model_url)
        models_dir = Path(self.config.local_ai_models_dir)
        models_dir.mkdir(parents=True, exist_ok=True)
        body = "\n".join([
            f"name: {_yaml_string(model_ref.local_name)}",
            f"backend: {_yaml_string(self.config.local_ai_backend)}",
            f"context_size: {self.config.local_ai_context_size}",
            f"gpu_layers: {_resolve_gpu_layers(self.config.local_ai_gpu_layers)}",
            "parameters:",
            f"  model: {_yaml_string(model_ref.local_name)}",
            "template:",
            "  chat: |",
            "    {{.Input}}",
            "    <|im_start|>assistant",
            *(["    <think>", "", "    </think>", ""] if "qwen3" in model_ref.local_name.lower() else []),
            "  chat_message: |",
            "    <|im_start|>{{if eq .RoleName \"assistant\"}}assistant{{else if eq .RoleName \"system\"}}system{{else if eq .RoleName \"tool\"}}tool{{else if eq .RoleName \"user\"}}user{{end}}",
            "    {{.Content}}<|im_end|>",
            "  completion: |",
            "    {{.Input}}",
            "  reply_prefix: \"\"",
            "stopwords:",
            "  - \"<|im_end|>\"",
            ""
        ])
        config_path = models_dir / f"{model_ref.local_name}.yaml"
        if not config_path.exists() or config_path.read_text(encoding="utf-8") != body:
            config_path.write_text(body, encoding="utf-8")
        return str(config_path)

    def _runtime_env(self) -> dict[str, str]:
        return {
            **os.environ,
            "LOCALAI_MODELS_PATH": self.config.local_ai_models_dir,
            "MODELS_PATH": self.config.local_ai_models_dir,
            "LOCALAI_DATA_PATH": self.config.local_ai_data_dir,
            "LOCALAI_BACKENDS_PATH": self.config.local_ai_backends_path,
            "BACKENDS_PATH": self.config.local_ai_backends_path,
            "LOCALAI_BACKENDS_SYSTEM_PATH": self.config.local_ai_backends_path,
            "BACKEND_SYSTEM_PATH": self.config.local_ai_backends_path,
            "LOCALAI_BACKEND_ASSETS_PATH": self.config.local_ai_backend_assets_path,
            "BACKEND_ASSETS_PATH": self.config.local_ai_backend_assets_path,
            "LOCALAI_GENERATED_CONTENT_PATH": self.config.local_ai_generated_content_path,
            "LOCALAI_UPLOAD_PATH": self.config.local_ai_upload_path,
            "LOCALAI_CONFIG_PATH": self.config.local_ai_models_dir,
            "CONFIG_PATH": self.config.local_ai_models_dir,
            "TMPDIR": self.config.local_ai_tmp_dir,
            "TMP": self.config.local_ai_tmp_dir,
            "TEMP": self.config.local_ai_tmp_dir,
            "LOCALAI_DISABLE_WEBUI": "true"
        }

    def _set_startup_state(
        self,
        *,
        phase: str,
        gate_reason: str = "",
        error: str = "",
        probe_passed: bool = False,
        model: str = ""
    ) -> None:
        self._startup_state = {
            "phase": phase,
            "gateReason": gate_reason,
            "lastError": _safe_text(error, 500),
            "lastCheckedAt": _now_iso(),
            "probePassed": bool(probe_passed),
            "model": _normalize_string(model)
        }

    def startup_status(self) -> dict[str, Any]:
        return dict(self._startup_state)

    def health_status(self) -> dict[str, Any]:
        model = self.model_status(self.config.local_ai_default_model_url)
        startup = self.startup_status()
        return {
            "embedded": True,
            "installed": bool(model["downloaded"]),
            "running": self.running(),
            "ready": bool(startup.get("probePassed")),
            "message": self.message,
            "lastError": self.last_error,
            "updatedAt": self.updated_at,
            "startup": startup,
            "job": self.latest_job()
        }

    def record_startup_gate(self, *, gate_reason: str, error: str = "", model: str = "") -> dict[str, Any]:
        self._set_startup_state(phase="skipped", gate_reason=gate_reason, error=error, model=model)
        return self.startup_status()

    def _remove_requested_or_running(self) -> bool:
        if self._manual_remove_requested:
            return True
        for job in self._download_jobs.values():
            if (job.get("payload") or {}).get("action") == "remove" and job.get("status") in {"queued", "running"}:
                return True
        return False

    def _model_url_for_startup(self, model: object) -> str:
        selected = _normalize_string(model, self.config.local_ai_default_model_url)
        return selected if selected.startswith("huggingface://") else self._model_url_for_id(selected)

    def start_startup_auto_start(self, runtime_settings: Any) -> dict[str, Any]:
        if self._startup_task and not self._startup_task.done():
            return self.startup_status()
        self._set_startup_state(phase="checking", model=_normalize_string(getattr(runtime_settings, "model", "")))
        self._startup_task = asyncio.create_task(self.run_startup_auto_start(runtime_settings))
        return self.startup_status()

    async def cancel_startup_auto_start(self) -> None:
        if not self._startup_task or self._startup_task.done():
            return
        self._startup_task.cancel()
        try:
            await self._startup_task
        except asyncio.CancelledError:
            self._set_startup_state(phase="cancelled", gate_reason="shutdown")
        finally:
            self._startup_task = None

    async def cancel_download_tasks(self) -> None:
        tasks = [(job_id, task) for job_id, task in self._download_tasks.items() if not task.done()]
        if not tasks:
            self._download_tasks.clear()
            return
        for _job_id, task in tasks:
            task.cancel()
        await asyncio.gather(*(task for _job_id, task in tasks), return_exceptions=True)
        for job_id, _task in tasks:
            self._download_tasks.pop(job_id, None)
        self._prune_download_jobs()

    async def run_startup_auto_start(self, runtime_settings: Any) -> dict[str, Any]:
        selected_model = _normalize_string(getattr(runtime_settings, "model", ""))
        try:
            if not self.enabled:
                return self.record_startup_gate(gate_reason="embedded_disabled")
            if getattr(runtime_settings, "enabled", False) is not True:
                return self.record_startup_gate(gate_reason="oracle_disabled")
            if _normalize_string(getattr(runtime_settings, "provider", "")) != "localai":
                return self.record_startup_gate(gate_reason="provider_not_localai")
            if self._remove_requested_or_running():
                return self.record_startup_gate(gate_reason="remove_requested", model=selected_model)

            model_url = self._model_url_for_startup(selected_model)
            model = self.model_status(model_url)
            if not model.get("downloaded"):
                return self.record_startup_gate(gate_reason="model_not_installed", model=model.get("id", selected_model))
            if not self.backend_present():
                return self.record_startup_gate(gate_reason="backend_not_installed", model=model.get("id", selected_model))

            self._set_startup_state(phase="starting", model=model.get("id", selected_model))
            self._write_model_config(model_url)
            if not self.running():
                await self.start(model_url=model_url)
            self._set_startup_state(phase="warming", model=model.get("id", selected_model))
            ready = await self.wait_until_ready()
            if not ready.get("ready"):
                error = _safe_text(ready.get("error") or ready.get("reason"), 500) or "LocalAI API did not become ready."
                self._set_startup_state(phase="failed", gate_reason="runtime_not_ready", error=error, model=model.get("id", selected_model))
                self._mark(message="Embedded LocalAI startup did not become ready.", error=error)
                return self.startup_status()

            probe = await self.verify_generation(model_url=model_url)
            if not probe.get("ready"):
                error = _safe_text(probe.get("error") or probe.get("reason"), 500) or "LocalAI generation probe failed."
                self._set_startup_state(phase="failed", gate_reason="generation_probe_failed", error=error, model=model.get("id", selected_model))
                self._mark(message="Embedded LocalAI startup generation probe failed.", error=error)
                return self.startup_status()

            self._manual_remove_requested = False
            self._set_startup_state(phase="ready", probe_passed=True, model=model.get("id", selected_model))
            self._mark(message="Embedded LocalAI startup probe passed.", error="")
            return self.startup_status()
        except Exception as error:  # noqa: BLE001
            self._set_startup_state(phase="failed", gate_reason="startup_error", error=str(error), model=selected_model)
            self._mark(message="Embedded LocalAI startup failed.", error=str(error))
            self.logger.warning("Embedded LocalAI startup failed.", extra={"error": str(error)})
            return self.startup_status()

    async def start(self, *, model_url: str | None = None) -> None:
        if not self.enabled:
            self._mark(message="Embedded LocalAI is disabled.")
            return
        if self.process and self.process.returncode is None:
            return
        await self.prepare()
        if model_url:
            self._write_model_config(model_url)
        args = [self.config.local_ai_bin, *shlex.split(self.config.local_ai_args)]
        try:
            self.process = await asyncio.create_subprocess_exec(
                *args,
                env=self._runtime_env(),
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL
            )
            self._mark(message="Embedded LocalAI process started.")
        except Exception as error:  # noqa: BLE001
            self.process = None
            self._mark(message="Embedded LocalAI could not start.", error=str(error))
            self.logger.warning("Embedded LocalAI could not start.", extra={"error": str(error)})

    async def prepare(self) -> None:
        if not self.enabled:
            self._mark(message="Embedded LocalAI is disabled.")
            return
        Path(self.config.local_ai_models_dir).mkdir(parents=True, exist_ok=True)
        Path(self.config.local_ai_data_dir).mkdir(parents=True, exist_ok=True)
        Path(self.config.local_ai_backends_path).mkdir(parents=True, exist_ok=True)
        Path(self.config.local_ai_tmp_dir).mkdir(parents=True, exist_ok=True)
        Path(self.config.local_ai_backend_assets_path).mkdir(parents=True, exist_ok=True)
        Path(self.config.local_ai_generated_content_path).mkdir(parents=True, exist_ok=True)
        Path(self.config.local_ai_upload_path).mkdir(parents=True, exist_ok=True)
        self._write_model_config()
        self._mark(message="Embedded LocalAI cache prepared.")

    def backend_present(self) -> bool:
        backend = _normalize_string(self.config.local_ai_backend, "llama-cpp")
        backends_path = Path(self.config.local_ai_backends_path)
        if not backends_path.exists():
            return False
        candidates = [
            backends_path / backend,
            backends_path / f"{backend}.run"
        ]
        matches = [candidate for candidate in candidates if candidate.exists()]
        matches.extend(path for path in backends_path.rglob("*") if backend in path.name)
        if not matches:
            return False
        if _has_nvidia_device() or _expects_nvidia_runtime():
            names = [str(path).lower() for path in matches]
            gpu_match = any("cuda" in name or "nvidia" in name or "gpu" in name for name in names)
            cpu_only_match = any("cpu-" in name or "avx" in name for name in names)
            if cpu_only_match and not gpu_match:
                return False
        return True

    async def ensure_backend(self) -> dict[str, Any]:
        backend = _normalize_string(self.config.local_ai_backend, "llama-cpp")
        if self.backend_present():
            return {"status": "present", "backend": backend, "path": self.config.local_ai_backends_path}
        args = [
            self.config.local_ai_bin,
            "backends",
            "install",
            backend,
            "--backends-path",
            self.config.local_ai_backends_path,
            "--backends-system-path",
            self.config.local_ai_backends_path
        ]
        process: asyncio.subprocess.Process | None = None
        try:
            process = await asyncio.create_subprocess_exec(
                *args,
                env=self._runtime_env(),
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE
            )
            stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=600)
        except asyncio.TimeoutError as error:
            if process:
                await self._terminate_subprocess(process)
            raise EmbeddedLocalAiError(f"Timed out installing LocalAI backend {backend}.") from error
        except asyncio.CancelledError:
            if process:
                await self._terminate_subprocess(process)
            raise
        if process.returncode != 0:
            detail = _safe_text((stderr or stdout).decode("utf-8", "replace"), 800)
            raise EmbeddedLocalAiError(detail or f"LocalAI backend install failed for {backend}.")
        return {
            "status": "installed",
            "backend": backend,
            "path": self.config.local_ai_backends_path,
            "message": _safe_text((stdout or stderr).decode("utf-8", "replace"), 240)
        }

    async def _terminate_subprocess(self, process: asyncio.subprocess.Process, *, timeout: float = 8) -> None:
        if process.returncode is not None:
            return
        process.terminate()
        try:
            await asyncio.wait_for(process.wait(), timeout=timeout)
        except asyncio.TimeoutError:
            process.kill()
            await process.wait()

    async def stop(self) -> None:
        if self.process and self.process.returncode is None:
            await self._terminate_subprocess(self.process)
        self.process = None
        self._generation_probe = None
        self._mark(message="Embedded LocalAI process stopped.")

    def running(self) -> bool:
        return bool(self.process and self.process.returncode is None)

    def model_status(self, model_url: str | None = None) -> dict[str, Any]:
        selected = model_url or self.config.local_ai_default_model_url
        model_ref = parse_huggingface_model(selected)
        destination = Path(self.config.local_ai_models_dir) / model_ref.local_name
        bytes_on_disk = destination.stat().st_size if destination.exists() else 0
        return {
            "modelUrl": selected,
            "id": model_ref.local_name,
            "label": model_ref.local_name,
            "downloaded": bytes_on_disk > 0,
            "bytes": bytes_on_disk,
            "path": str(destination)
        }

    def model_options_payload(self, selected_model: str = "") -> dict[str, Any]:
        models = []
        for url in _split_model_urls(self.config):
            try:
                status = self.model_status(url)
            except EmbeddedLocalAiError:
                continue
            status["default"] = url == self.config.local_ai_default_model_url
            models.append(status)
        selected = normalize_local_ai_model_id(selected_model, self.config)
        if selected not in {entry["id"] for entry in models}:
            models.insert(0, {"id": selected, "label": selected, "downloaded": False, "default": False})
        return {
            "provider": "localai",
            "selectedModel": selected,
            "models": models,
            "source": "embedded",
            "ok": True,
            "error": None
        }

    async def ensure_model_file(self, model_url: str, *, huggingface_token: str = "", job_id: str | None = None) -> dict[str, Any]:
        model_ref = parse_huggingface_model(model_url)
        models_dir = Path(self.config.local_ai_models_dir)
        models_dir.mkdir(parents=True, exist_ok=True)
        destination = models_dir / model_ref.local_name
        if destination.exists() and destination.stat().st_size > 0:
            size = destination.stat().st_size
            if job_id:
                await self._update_job(job_id, bytesDownloaded=size, totalBytes=size, percent=100)
            return {"status": "present", "path": str(destination), "bytes": size}

        token = huggingface_token.strip() or self.config.huggingface_token.strip()
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        temp_destination = destination.with_suffix(destination.suffix + ".part")
        resume_from = temp_destination.stat().st_size if temp_destination.exists() else 0
        if resume_from:
            headers["Range"] = f"bytes={resume_from}-"
        started = time.monotonic()
        timeout = httpx.Timeout(
            connect=LOCALAI_DOWNLOAD_CONNECT_TIMEOUT_SECONDS,
            read=LOCALAI_DOWNLOAD_READ_TIMEOUT_SECONDS,
            write=LOCALAI_DOWNLOAD_WRITE_TIMEOUT_SECONDS,
            pool=LOCALAI_DOWNLOAD_POOL_TIMEOUT_SECONDS
        )
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
            async with client.stream("GET", model_ref.download_url, headers=headers) as response:
                if response.status_code >= 400:
                    raise EmbeddedLocalAiError(f"HuggingFace model download failed with status {response.status_code}.")
                mode = "ab" if resume_from and response.status_code == 206 else "wb"
                downloaded = resume_from if mode == "ab" else 0
                content_length = int(response.headers.get("content-length") or 0)
                total = content_length + downloaded if content_length else 0
                if job_id:
                    await self._update_download_progress(job_id, downloaded, total, started)
                with temp_destination.open(mode) as output:
                    async for chunk in response.aiter_bytes():
                        output.write(chunk)
                        downloaded += len(chunk)
                        if job_id:
                            await self._update_download_progress(job_id, downloaded, total, started)
        temp_destination.replace(destination)
        size = destination.stat().st_size
        if job_id:
            await self._update_download_progress(job_id, size, size, started)
        return {"status": "downloaded", "path": str(destination), "bytes": size}

    async def _update_download_progress(self, job_id: str, downloaded: int, total: int, started: float) -> None:
        elapsed = max(0.001, time.monotonic() - started)
        percent = int((downloaded / total) * 100) if total else 0
        await self._update_job(
            job_id,
            bytesDownloaded=max(0, int(downloaded)),
            totalBytes=max(0, int(total)),
            percent=max(0, min(100, percent)),
            speedBytesPerSecond=int(downloaded / elapsed)
        )

    async def _update_job(self, job_id: str, **changes: Any) -> None:
        job = self._download_jobs.get(job_id)
        if not job:
            return
        job.update(changes)
        job["updatedAt"] = _now_iso()
        tasks = job.get("tasks") or []
        if tasks:
            task = tasks[0]
            task.update({
                "status": job.get("status", task.get("status")),
                "percent": job.get("percent", task.get("percent", 0)),
                "message": job.get("message", task.get("message", "")),
                "updatedAt": job["updatedAt"]
            })

    def _new_job(self, action: str, model_url: str, requested_by: dict[str, Any] | None = None) -> dict[str, Any]:
        job_id = f"embedded_localai_{int(time.time() * 1000):x}"
        model_ref = parse_huggingface_model(model_url)
        created_at = _now_iso()
        return {
            "jobId": job_id,
            "kind": "localai-lifecycle",
            "ownerService": "scriptarr-oracle",
            "status": "queued",
            "label": "Install LocalAI" if action == "install" else "Start LocalAI" if action == "start" else "Remove LocalAI",
            "requestedBy": _normalize_string((requested_by or {}).get("discordUserId"), "moon-admin"),
            "requestedServices": ["scriptarr-oracle"],
            "progressPercent": 0,
            "payload": {
                "action": action,
                "modelUrl": model_url,
                "model": model_ref.local_name,
                "requestedByDiscordId": _normalize_string((requested_by or {}).get("discordUserId")),
                "requestedByUsername": _normalize_string((requested_by or {}).get("username"), "Admin")
            },
            "tasks": [{
                "taskId": f"{job_id}_model",
                "jobId": job_id,
                "taskKey": "model",
                "label": "Download model and verify generation" if action == "install" else "Verify LocalAI generation",
                "status": "queued",
                "message": "",
                "percent": 0,
                "sortOrder": 0,
                "createdAt": created_at,
                "updatedAt": created_at
            }],
            "result": {},
            "createdAt": created_at,
            "startedAt": created_at,
            "finishedAt": None,
            "updatedAt": created_at,
            "error": None
        }

    async def start_ensure_job(
        self,
        *,
        action: str = "install",
        model_url: str | None = None,
        huggingface_token: str = "",
        download_model: bool = True,
        requested_by: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        selected_model = model_url or self.config.local_ai_default_model_url
        if not selected_model.startswith("huggingface://"):
            selected_model = self._model_url_for_id(selected_model)
        if action == "remove":
            self._manual_remove_requested = True
            self._set_startup_state(phase="skipped", gate_reason="remove_requested", model=parse_huggingface_model(selected_model).local_name)
        elif action in {"install", "start"}:
            self._manual_remove_requested = False
        job = self._new_job(action, selected_model, requested_by)
        self._download_jobs[job["jobId"]] = job
        self._prune_download_jobs()
        task = asyncio.create_task(self._run_ensure_job(job["jobId"], action, selected_model, huggingface_token, download_model))
        self._download_tasks[job["jobId"]] = task
        return dict(job)

    def _prune_download_jobs(self) -> None:
        if len(self._download_jobs) <= LOCALAI_DOWNLOAD_JOB_HISTORY_LIMIT:
            return
        removable = sorted(
            (
                job
                for job in self._download_jobs.values()
                if job.get("status") in {"completed", "failed", "cancelled"}
            ),
            key=lambda job: job.get("updatedAt") or job.get("finishedAt") or job.get("createdAt") or ""
        )
        for job in removable:
            if len(self._download_jobs) <= LOCALAI_DOWNLOAD_JOB_HISTORY_LIMIT:
                break
            self._download_jobs.pop(job.get("jobId"), None)

    async def _run_ensure_job(self, job_id: str, action: str, model_url: str, huggingface_token: str, download_model: bool) -> None:
        try:
            if action == "remove":
                await self.stop()
                await self._update_job(job_id, status="completed", progressPercent=100, percent=100, message="Embedded LocalAI stopped.")
                self._download_jobs[job_id]["finishedAt"] = _now_iso()
                return
            await self._update_job(job_id, status="running", progressPercent=5, percent=5, message="Preparing embedded LocalAI.")
            await self.prepare()
            if download_model:
                await self._update_job(job_id, message="Downloading selected GGUF model.", progressPercent=10, percent=10)
                download = await self.ensure_model_file(model_url, huggingface_token=huggingface_token, job_id=job_id)
            else:
                model = self.model_status(model_url)
                if not model["downloaded"]:
                    raise EmbeddedLocalAiError("The selected LocalAI model is not downloaded yet.")
                download = {"status": "present", "path": model["path"], "bytes": model["bytes"]}
            self._write_model_config(model_url)
            await self._update_job(job_id, message="Ensuring LocalAI llama-cpp backend.", progressPercent=82, percent=82)
            backend = await self.ensure_backend()
            await self._update_job(job_id, message="Starting embedded LocalAI.", progressPercent=85, percent=85)
            await self.start(model_url=model_url)
            await self._update_job(job_id, message="Waiting for embedded LocalAI API readiness.", progressPercent=88, percent=88)
            ready = await self.wait_until_ready()
            if not ready.get("ready"):
                raise EmbeddedLocalAiError(_safe_text(ready.get("error") or ready.get("reason"), 400) or "LocalAI API did not become ready.")
            await self._update_job(job_id, message="Verifying chat generation.", progressPercent=90, percent=90)
            probe = await self.verify_generation(model_url=model_url)
            if not probe.get("ready"):
                raise EmbeddedLocalAiError(_safe_text(probe.get("error") or probe.get("reason"), 400) or "LocalAI generation probe failed.")
            job = self._download_jobs[job_id]
            job["status"] = "completed"
            job["progressPercent"] = 100
            job["percent"] = 100
            job["finishedAt"] = _now_iso()
            job["result"] = {
                "model": self.model_status(model_url),
                "download": download,
                "backend": backend,
                "ready": probe
            }
            self._manual_remove_requested = False
            self._set_startup_state(
                phase="ready",
                probe_passed=True,
                model=parse_huggingface_model(model_url).local_name
            )
            await self._update_job(job_id, message="Embedded LocalAI model is ready.")
        except asyncio.CancelledError:
            job = self._download_jobs.get(job_id)
            if job:
                job["status"] = "cancelled"
                job["error"] = "LocalAI action cancelled."
                job["finishedAt"] = _now_iso()
                job["result"] = {"error": "LocalAI action cancelled."}
                await self._update_job(job_id, status="cancelled", message="LocalAI action cancelled.")
            self._mark(message="Embedded LocalAI action cancelled.", error="")
            raise
        except Exception as error:  # noqa: BLE001
            job = self._download_jobs[job_id]
            job["status"] = "failed"
            job["error"] = str(error)
            job["finishedAt"] = _now_iso()
            job["result"] = {"error": str(error)}
            await self._update_job(job_id, message=str(error))
            self._mark(message="Embedded LocalAI action failed.", error=str(error))
        finally:
            self._download_tasks.pop(job_id, None)
            self._prune_download_jobs()

    def latest_job(self) -> dict[str, Any] | None:
        if not self._download_jobs:
            return None
        return sorted(self._download_jobs.values(), key=lambda job: job.get("updatedAt", ""), reverse=True)[0]

    async def check_ready(self) -> dict[str, Any]:
        try:
            async with httpx.AsyncClient(timeout=2.0) as client:
                response = await client.get(f"{self.base_url}/readyz")
            return {"status": "ready" if response.status_code < 500 else "not_ready", "statusCode": response.status_code}
        except Exception as error:  # noqa: BLE001
            return {"status": "not_ready", "error": _safe_text(error)}

    async def wait_until_ready(self, *, timeout_seconds: int = LOCALAI_READY_WAIT_SECONDS) -> dict[str, Any]:
        started = time.monotonic()
        last: dict[str, Any] = {"status": "not_ready", "reason": "not_checked"}
        while time.monotonic() - started < timeout_seconds:
            last = await self.check_ready()
            if last.get("status") == "ready":
                return {
                    **last,
                    "ready": True,
                    "latencyMs": int((time.monotonic() - started) * 1000)
                }
            await asyncio.sleep(LOCALAI_READY_WAIT_INTERVAL_SECONDS)
        return {
            **last,
            "ready": False,
            "latencyMs": int((time.monotonic() - started) * 1000),
            "reason": last.get("error") or last.get("reason") or "ready_timeout"
        }

    async def probe_generation(self, *, force: bool = False, model_url: str | None = None) -> dict[str, Any]:
        selected = model_url or self.config.local_ai_default_model_url
        model_name = parse_huggingface_model(selected).local_name
        cache_key = "|".join([self.base_url, model_name, self.config.local_ai_models_dir])
        if not force and self._generation_probe and self._generation_probe_key == cache_key:
            checked_at = self._generation_probe.get("_checked_monotonic", 0)
            if time.monotonic() - checked_at < GENERATION_PROBE_TTL_SECONDS:
                return {key: value for key, value in self._generation_probe.items() if not key.startswith("_")}

        payload = {
            "model": model_name,
            "messages": [
                {"role": "system", "content": "Reply with exactly scriptarr-ok."},
                {"role": "user", "content": "generation readiness probe"}
            ],
            "temperature": 0,
            "max_tokens": GENERATION_PROBE_MAX_TOKENS,
            "stream": False
        }
        started = time.monotonic()
        try:
            async with httpx.AsyncClient(timeout=GENERATION_PROBE_TIMEOUT_SECONDS) as client:
                response = await client.post(f"{self.base_url}/v1/chat/completions", json=payload)
            latency_ms = int((time.monotonic() - started) * 1000)
            body = response.json()
            content = ""
            choices = body.get("choices") if isinstance(body, dict) else []
            if choices and isinstance(choices[0], dict):
                content = _normalize_string((choices[0].get("message") or {}).get("content"))
            expected_present = GENERATION_PROBE_EXPECTED_TEXT in content.lower()
            ready = response.status_code < 500 and expected_present
            result = {
                "ready": ready,
                "status": "ready" if ready else "not_ready",
                "model": model_name,
                "backend": self.config.local_ai_backend,
                "expectedText": GENERATION_PROBE_EXPECTED_TEXT,
                "expectedTextPresent": expected_present,
                "latencyMs": latency_ms,
                "statusCode": response.status_code,
                "reason": "generated" if ready else "unexpected_completion" if content else "empty_completion",
                "sample": _safe_text(content, 160),
                "checkedAt": _now_iso()
            }
        except Exception as error:  # noqa: BLE001
            result = {
                "ready": False,
                "status": "not_ready",
                "model": model_name,
                "backend": self.config.local_ai_backend,
                "expectedText": GENERATION_PROBE_EXPECTED_TEXT,
                "expectedTextPresent": False,
                "reason": "generation_error",
                "error": _safe_text(error),
                "checkedAt": _now_iso()
            }
        if result.get("ready"):
            self._mark(message="Embedded LocalAI model is ready.", error="")
        self._generation_probe = {**result, "_checked_monotonic": time.monotonic()}
        self._generation_probe_key = cache_key
        return result

    def generation_status(self) -> dict[str, Any]:
        if not self._generation_probe:
            return {
                "ready": False,
                "status": "unknown",
                "reason": "not_checked",
                "stale": True
            }
        checked_at = self._generation_probe.get("_checked_monotonic", 0)
        result = {key: value for key, value in self._generation_probe.items() if not key.startswith("_")}
        result["stale"] = time.monotonic() - checked_at >= GENERATION_PROBE_TTL_SECONDS
        return result

    async def is_ready(self) -> bool:
        if not self.enabled or not self.running():
            return False
        model = self.model_status(self.config.local_ai_default_model_url)
        if not model["downloaded"]:
            return False
        probe = self.generation_status()
        if probe.get("ready"):
            return True
        ready = await self.check_ready()
        return ready.get("status") == "ready" and bool(probe.get("ready"))

    async def verify_generation(
        self,
        *,
        model_url: str | None = None,
        attempts: int = GENERATION_PROBE_ATTEMPTS,
        delay_seconds: int = GENERATION_PROBE_RETRY_DELAY_SECONDS
    ) -> dict[str, Any]:
        """Probe generation with retries for first-load backend/model warmup."""

        last: dict[str, Any] = {
            "ready": False,
            "status": "not_ready",
            "reason": "not_checked"
        }
        for attempt in range(1, max(1, attempts) + 1):
            last = await self.probe_generation(force=True, model_url=model_url)
            last = {**last, "attempt": attempt, "attempts": max(1, attempts)}
            if last.get("ready"):
                return last
            if attempt < max(1, attempts):
                await asyncio.sleep(delay_seconds)
        return last

    async def status(self) -> dict[str, Any]:
        model = self.model_status(self.config.local_ai_default_model_url)
        nvidia_expected = _expects_nvidia_runtime()
        nvidia_visible = _has_nvidia_device()
        profile_key = "nvidia" if nvidia_expected or nvidia_visible else "cpu"
        probe = self.generation_status() if self.enabled and model["downloaded"] and self.running() else {
            "ready": False,
            "status": "not_ready",
            "reason": "model_missing" if not model["downloaded"] else "runtime_not_running",
            "model": model["id"]
        }
        return {
            "embedded": True,
            "phase": "idle",
            "installed": bool(model["downloaded"]),
            "running": self.running(),
            "ready": bool(probe.get("ready")),
            "message": self.message,
            "lastError": self.last_error,
            "updatedAt": self.updated_at,
            "configuredImage": "embedded-oracle-localai",
            "configuredProfile": {"key": profile_key, "image": "embedded-oracle-localai"},
            "detectedProfile": {
                "key": "nvidia" if nvidia_visible else "cpu",
                "detectedVendor": "nvidia" if nvidia_visible else "cpu",
                "detectedDetails": ["nvidia-visible"] if nvidia_visible else []
            },
            "profiles": [
                {"key": "nvidia", "image": "embedded-oracle-localai", "reason": "Embedded Oracle LocalAI with NVIDIA runtime."},
                {"key": "cpu", "image": "embedded-oracle-localai", "reason": "Embedded Oracle LocalAI without GPU runtime."}
            ],
            "containerName": "scriptarr-oracle",
            "model": model,
            "generationProbe": probe,
            "startup": self.startup_status(),
            "job": self.latest_job(),
            "models": self.model_options_payload(model["id"])["models"]
        }

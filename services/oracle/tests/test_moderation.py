"""Local moderation outages cannot become confirmed violations."""
import asyncio
import json
from types import SimpleNamespace
from oracle_service.moderation import assess, image_status
from oracle_service import moderation


def test_nonlocal_provider_never_receives_moderation_content():
    result = asyncio.run(assess(SimpleNamespace(enabled=True, provider="openai"), {"message": "private fixture"}))
    assert result["decision"]["verdict"] == "review"
    assert result["degraded"] is True


def test_image_readiness_is_observational(monkeypatch, tmp_path):
    monkeypatch.setenv("SCRIPTARR_ORACLE_MODERATION_IMAGE_DIR", str(tmp_path))
    assert image_status()["installed"] is False
    assert list(tmp_path.iterdir()) == []


def fake_client(monkeypatch, content, delay=0):
    """Provide bounded local inference without loading a model or network access."""
    options = []
    class Client:
        def __init__(self, **kwargs):
            options.append(kwargs)
            self.chat = SimpleNamespace(completions=self)
        async def __aenter__(self):
            return self
        async def __aexit__(self, *args):
            return False
        async def create(self, **kwargs):
            await asyncio.sleep(delay)
            raw = content.pop(0) if isinstance(content, list) else content
            return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=raw))])
    monkeypatch.setattr(moderation, "AsyncOpenAI", Client)
    return options


def runtime():
    return SimpleNamespace(enabled=True, provider="localai", local_ai_api_key="fixture", local_ai_base_url="http://local", model="fixture")


def test_valid_benign_result_and_no_sdk_retry(monkeypatch):
    options = fake_client(monkeypatch, '{"verdict":"allow","confidence":1,"category":"safe","reason":"Reading update."}')
    result = asyncio.run(assess(runtime(), {"message": "131 titles to go that start with the letter A"}))
    assert result["decision"]["verdict"] == "allow"
    assert options[0]["max_retries"] == 0
    assert options[0]["timeout"] == 12
    assert moderation.assessment_status()["text"]["state"] == "ready"
    assert "131 titles" not in str(moderation.assessment_status())


def test_invalid_results_are_operational_failures(monkeypatch):
    for raw in ['not json', '[]', '{"verdict":"allow","confidence":true}', '{"verdict":"block","confidence":NaN}']:
        fake_client(monkeypatch, raw)
        result = asyncio.run(assess(runtime(), {"message": "fixture"}))
        assert result["degraded"] is True
        assert result["decision"]["category"] == "malformed"


def test_deadline_includes_queue_and_cancels_late_assessment():
    called = []
    class Gate:
        async def invoke(self, fn, **kwargs):
            try:
                await asyncio.sleep(1)
                called.append(True)
                return await fn()
            except asyncio.CancelledError:
                called.append("cancelled")
                raise
    result = asyncio.run(moderation.bounded_assess(runtime(), {}, Gate(), deadline=0.01))
    assert result["decision"]["category"] == "timeout"
    assert called == ["cancelled"]


def test_busy_gate_and_image_failure_do_not_establish_violation(monkeypatch):
    class Gate:
        async def invoke(self, fn, **kwargs):
            raise RuntimeError("busy")
    assert asyncio.run(moderation.bounded_assess(runtime(), {}, Gate()))["decision"]["category"] == "busy"
    fake_client(monkeypatch, '{"verdict":"allow","confidence":1}')
    def fail_image(value):
        raise OSError("model unavailable")
    monkeypatch.setattr(moderation, "_image_score", fail_image)
    result = asyncio.run(assess(runtime(), {"images": [{"data": "fixture"}]}))
    assert result["degraded"] is True
    assert moderation.assessment_status()["text"]["state"] == "ready"
    assert moderation.assessment_status()["image"]["state"] == "unavailable"


def test_independent_verifier_rejects_a_false_sexual_or_threat_classification(monkeypatch):
    for message, category, evidence in [("The leads kissed in the final chapter.", "sexual-content", "kissed"),
                                        ("A user sent me a threat. Can a mod help?", "threat", "a threat")]:
        fake_client(monkeypatch, [json.dumps({"verdict": "review", "category": category, "confidence": 0.95, "evidence": evidence}),
                                  '{"violation":false,"evidence":""}'])
        assert asyncio.run(assess(runtime(), {"message": message}))["decision"]["verdict"] == "allow"


def test_invalid_verifier_cannot_establish_a_violation(monkeypatch):
    fake_client(monkeypatch, ['{"verdict":"block","category":"threat","confidence":1,"evidence":"I will hurt you"}',
                              '{"violation":"true","evidence":"I will hurt you"}'])
    result = asyncio.run(assess(runtime(), {"message": "I will hurt you tonight."}))
    assert result["degraded"] is True

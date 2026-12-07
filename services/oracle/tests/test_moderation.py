"""Local moderation outages cannot become confirmed violations."""
import asyncio
from types import SimpleNamespace
from oracle_service.moderation import assess, image_status


def test_nonlocal_provider_never_receives_moderation_content():
    result = asyncio.run(assess(SimpleNamespace(enabled=True, provider="openai"), {"message": "private fixture"}))
    assert result["decision"]["verdict"] == "review"
    assert result["degraded"] is True


def test_image_readiness_is_observational(monkeypatch, tmp_path):
    monkeypatch.setenv("SCRIPTARR_ORACLE_MODERATION_IMAGE_DIR", str(tmp_path))
    assert image_status()["installed"] is False
    assert list(tmp_path.iterdir()) == []

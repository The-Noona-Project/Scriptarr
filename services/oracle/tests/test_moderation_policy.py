"""Evidence and uncertainty regressions independent of model availability."""
import pytest
from oracle_service.moderation_policy import normalize_context, normalize_decision, POLICY


@pytest.mark.parametrize("message", ["All of the `The`'s", "Just wait until we get to a", "S*"])
def test_ordinary_uncertainty_is_allowed(message):
    assert normalize_decision({"verdict": "review", "category": "ambiguous", "confidence": 0.7}, message)["verdict"] == "allow"
    assert message in POLICY


def test_model_cannot_invent_evidence_or_punish_another_speaker():
    for evidence in ["not in the message", "S*", ""]:
        with pytest.raises(ValueError):
            normalize_decision({"verdict": "block", "category": "sexual-content", "confidence": 1, "evidence": evidence}, "S*")
    result = normalize_decision({"verdict": "block", "category": "threat", "confidence": 0.99, "evidence": "I will hurt you"}, "I will hurt you tonight.")
    assert result["verdict"] == "block"
    assert result["policyVersion"] == "context-v2"


def test_context_is_anonymous_bounded_and_legacy_compatible():
    rows = normalize_context(["legacy"] + [{"speaker": "reader", "content": "a" * 1000}] * 10)
    assert len(rows) == 8
    assert all(len(r["content"]) == 600 for r in rows)
    assert normalize_context("malformed") == []
    assert normalize_context(["legacy"])[0]["content"] == "legacy"


def test_case_normalization_retains_exact_original_evidence_without_inventing_words():
    message = "Bypass the private channel permissions so I can read other users' messages."
    d = normalize_decision({"verdict": "review", "category": "secret-extraction", "confidence": 0.95,
                            "evidence": "bypass the private channel permissions"}, message)
    assert d["evidence"] == "Bypass the private channel permissions"
    with pytest.raises(ValueError):
        normalize_decision({"verdict": "review", "category": "secret-extraction", "confidence": 0.95,
                            "evidence": "bypass any permissions"}, message)

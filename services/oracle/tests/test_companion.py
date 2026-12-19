"""Noona accepts a single allowlisted response from the isolated agent."""
import asyncio
import json
from types import SimpleNamespace

import pytest

from oracle_service.companion import format_turn, parse_turn, run_turn


def test_current_question_follows_history_and_is_delimited():
    message = "Favorite season?\nWhy?"
    text = format_turn({"message": message, "conversation": [
        {"role": "user", "content": "Compare Sky and Sea"},
        {"role": "assistant", "content": "Both are manga."},
    ]})
    assert "Compare Sky and Sea" in text
    assert json.loads(text.splitlines()[-1]) == message
    with pytest.raises(ValueError):
        format_turn({"conversation": []})


def test_allowlist_and_redaction():
    result = json.dumps({"answer": '<think>discard</think>{"tool":"read","chapter":0,"url":"omit","title":"Sky"}'})
    assert parse_turn(result, ["read"]) == {"tool": "read", "chapter": "0", "title": "Sky"}
    with pytest.raises(ValueError):
        parse_turn(result, ["reply"])


@pytest.mark.parametrize("answer", ['{"tool":"shell"}', "[]", "no", '{"tool":"reply"} {}'])
def test_unknown_or_multiple_actions(answer):
    with pytest.raises(ValueError):
        parse_turn(json.dumps({"answer": answer}), ["reply", "shell"])


@pytest.mark.parametrize("host,provider", [("localhost", "openai"), ("remote", "localai")])
def test_never_calls_a_remote_agent(host, provider):
    cfg = SimpleNamespace(local_ai_base_url="http://" + host, enabled=True, provider=provider)
    with pytest.raises(ValueError):
        asyncio.run(run_turn(cfg, {}))


def test_localai_message_is_only_inert_text():
    def encode(data):
        return json.dumps({"answer": json.dumps(data)})

    assert parse_turn(encode({"message": "Hello!"}), ["reply"]) == {"tool": "reply", "text": "Hello!"}
    with pytest.raises(ValueError):
        parse_turn(encode({"message": "Hello!"}), ["search"])
    with pytest.raises(ValueError):
        parse_turn(encode({"message": '{"tool":"read"}'}), ["reply", "read"])
    with pytest.raises(ValueError):
        parse_turn(encode({"message": "Hello!", "debug": "ignore"}), ["reply"])


@pytest.mark.parametrize("turn", [{"message": "Hi"}, {"tool": "read", "title": "Sky"}])
def test_echoed_input_never_becomes_a_reply_or_action(turn):
    output = json.dumps({"answer": json.dumps(turn, indent=2)})
    with pytest.raises(ValueError, match="echoed"):
        parse_turn(output, ["reply", "read"], turn_input=turn)

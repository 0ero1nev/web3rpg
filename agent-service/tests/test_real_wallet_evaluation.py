from app.evaluation.real_wallet import frames, redact


def test_sse_frame_parser_keeps_order_and_call_ids():
    body = ('event: message.started\ndata: {"sessionId":"x"}\n\n'
            'event: tool.started\ndata: {"callId":"c1","toolName":"analyze_wallet"}\n\n'
            'event: tool.completed\ndata: {"callId":"c1","toolName":"analyze_wallet"}\n\n')
    assert [(name, value.get("callId")) for name, value in frames(body)] == [
        ("message.started", None), ("tool.started", "c1"), ("tool.completed", "c1")]


def test_public_wallet_is_redacted_from_nested_artifact():
    wallet = "9qJxKGHWewt93GUk5tWHgYvyChZWuHN2P7X5toDwh8Ef"
    result = redact({"answer": wallet, "tools": [{"arguments": {"wallet": wallet}}]}, wallet)
    assert result == {"answer": "<real-public-evaluation-wallet>",
                      "tools": [{"arguments": {"wallet": "<real-public-evaluation-wallet>"}}]}

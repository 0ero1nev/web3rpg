"""Opt-in local Analyzer + real model + SSE validation; never used by unit tests."""
from __future__ import annotations

import argparse
import json
import os
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from fastapi.testclient import TestClient

from app.schemas.agent import is_solana_public_key


QUESTION = ("请根据当前钱包的实际交易分析我的 Persona，并结合项目知识库中的判定规则解释。"
            "明确说明历史覆盖、证据与无法验证的指标。")


def frames(body: str) -> list[tuple[str, dict]]:
    events = []
    for part in body.split("\n\n"):
        if not part.strip():
            continue
        lines = part.splitlines()
        event = next((line[7:] for line in lines if line.startswith("event: ")), None)
        data = next((line[6:] for line in lines if line.startswith("data: ")), None)
        if event and data:
            events.append((event, json.loads(data)))
    return events


def redact(value: object, wallet: str) -> object:
    if isinstance(value, str):
        return value.replace(wallet, "<real-public-evaluation-wallet>")
    if isinstance(value, list):
        return [redact(item, wallet) for item in value]
    if isinstance(value, dict):
        return {key: redact(item, wallet) for key, item in value.items()}
    return value


def run(wallet: str, output: Path) -> dict:
    if not is_solana_public_key(wallet):
        raise ValueError("A valid public Solana wallet address is required.")
    with tempfile.TemporaryDirectory(prefix="onchain-m641-") as directory:
        os.environ["CHAT_DB_PATH"] = str(Path(directory) / "chat.sqlite3")
        from app.core.config import get_settings
        from app.main import create_app
        get_settings.cache_clear()
        owner = uuid4().hex + uuid4().hex
        with TestClient(create_app()) as client:
            headers = {"x-chat-owner": owner}
            created = client.post("/api/v1/chat/sessions", headers=headers,
                                  json={"walletAddress": wallet})
            created.raise_for_status()
            session_id = created.json()["sessionId"]
            started = time.perf_counter()
            with client.stream("POST", f"/api/v1/chat/sessions/{session_id}/messages/stream",
                               params={"walletAddress": wallet}, headers=headers,
                               json={"content": QUESTION}) as response:
                response.raise_for_status()
                events = frames("".join(response.iter_text()))
            elapsed = round((time.perf_counter() - started) * 1000)
            saved = client.get(f"/api/v1/chat/sessions/{session_id}",
                               params={"walletAddress": wallet}, headers=headers)
            saved.raise_for_status()
            record = client.app.state.chat_history.get(session_id, wallet, owner)
            completed = next((item for name, item in events if name == "message.completed"), None)
            tool_pairs = []
            for turn in record["turns"] if record else []:
                calls = {item["call_id"]: item for item in turn if item.get("type") == "function_call"}
                outputs = {item["call_id"]: item for item in turn if item.get("type") == "function_call_output"}
                for call_id, call in calls.items():
                    raw = json.loads(outputs[call_id]["output"]) if call_id in outputs else {}
                    tool_pairs.append({"call_id": call_id, "name": call["name"],
                                       "has_output": call_id in outputs,
                                       "error_code": (raw.get("error") or {}).get("code"),
                                       "persona_id": (raw.get("personaResult") or {}).get("personaId"),
                                       "history_complete": (raw.get("dataQuality") or {}).get("historyComplete"),
                                       "analyzed_transactions": raw.get("analyzedTransactionCount"),
                                       "knowledge_chunk_ids": [item.get("chunk_id") for item in raw.get("results", [])]})
            result = {
                "run_at_utc": datetime.now(timezone.utc).isoformat(),
                "wallet_reference": "<real-public-evaluation-wallet>",
                "question": QUESTION, "latency_ms": elapsed,
                "http_status": response.status_code,
                "event_sequence": [{"event": name, "call_id": item.get("callId"),
                                    "tool_name": item.get("toolName"), "error": item.get("error")}
                                   for name, item in events],
                "completion": {"answer": (completed or {}).get("answer"),
                               "tools_used": (completed or {}).get("toolsUsed", []),
                               "analysis_used": (completed or {}).get("analysisUsed"),
                               "data_quality": (completed or {}).get("dataQuality"),
                               "knowledge_chunk_ids": [item.get("chunk_id") for item in
                                                       (completed or {}).get("knowledgeSources", [])]},
                "tool_results": tool_pairs,
                "session_restored": len(saved.json().get("messages", [])) == 2,
                "persisted_sources_match": (saved.json().get("messages", [{}])[-1].get("knowledgeSources") or [])
                                           == ((completed or {}).get("knowledgeSources") or []),
                "call_id_association_valid": all(item["has_output"] for item in tool_pairs),
            }
        # Check persistence after a real process-local store is reopened.
        from app.core.chat_history import ChatHistoryStore
        reopened = ChatHistoryStore(str(Path(directory) / "chat.sqlite3"))
        restored = reopened.get(session_id, wallet, owner) or {}
        restored_turns = [item for turn in restored.get("turns", []) for item in turn]
        result["restart_recovery"] = len(restored.get("messages", [])) == 2
        result["restart_tool_results_match"] = {
            item.get("call_id") for item in restored_turns if item.get("type") == "function_call_output"
        } == {item["call_id"] for item in tool_pairs}
        result["restart_sources_match"] = (
            (restored.get("messages", [{}])[-1].get("knowledgeSources") or [])
            == ((completed or {}).get("knowledgeSources") or [])
        )
    output.parent.mkdir(parents=True, exist_ok=True)
    safe_result = redact(result, wallet)
    output.write_text(json.dumps(safe_result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return safe_result


def main() -> None:
    parser = argparse.ArgumentParser(description="Opt-in real-wallet SSE evaluation")
    parser.add_argument("--wallet", required=True, help="Public Solana wallet; never saved in the artifact")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    result = run(args.wallet, args.output)
    print(json.dumps({"output": str(args.output), "events": len(result["event_sequence"]),
                      "tools": result["completion"]["tools_used"],
                      "analysis_used": result["completion"]["analysis_used"],
                      "session_restored": result["session_restored"],
                      "restart_recovery": result["restart_recovery"],
                      "restart_tool_results_match": result["restart_tool_results_match"],
                      "restart_sources_match": result["restart_sources_match"]}, ensure_ascii=False))


if __name__ == "__main__":
    main()

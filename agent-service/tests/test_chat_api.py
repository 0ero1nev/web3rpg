from typing import Any
from uuid import uuid4

from httpx import Request, Response
from openai import RateLimitError

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.routes.chat import router
from app.clients.openai_client import classify_model_error
from app.graph.state import ModelDecision, ToolCall
from app.graph.workflow import build_workflow
from app.schemas.wallet import WalletProfile
from conftest import make_settings, wallet_profile_payload


class Model:
    def __init__(self) -> None:
        self.calls = 0

    async def decide(self, _: list[dict[str, Any]]) -> ModelDecision:
        self.calls += 1
        if self.calls == 1:
            return ModelDecision(tool_call=ToolCall(
                call_id="api_call",
                name="analyze_wallet",
                arguments={"wallet_address": "11111111111111111111111111111111"},
            ))
        return ModelDecision(text="The result is based on a long-held losing position; pricing is incomplete.")


class Analyzer:
    async def analyze_wallet(self, _: str) -> WalletProfile:
        return WalletProfile.model_validate(wallet_profile_payload(
            history_complete=False,
            pricing_coverage=0.4,
            pricing_status="PARTIAL",
        ))


def test_chat_api_returns_structured_analysis_and_limitations() -> None:
    settings = make_settings()
    app = FastAPI()
    app.include_router(router)
    app.state.settings = settings
    app.state.workflow = build_workflow(
        model=Model(),
        analyzer=Analyzer(),
        settings=settings,
    )

    with TestClient(app) as client:
        response = client.post("/api/v1/agent/chat", json={
            "walletAddress": "11111111111111111111111111111111",
            "message": "Why this Persona?",
        })

    assert response.status_code == 200
    payload = response.json()
    assert payload["analysisUsed"] is True
    assert payload["toolCalls"] == 1
    assert payload["personaResult"]["personaId"] == "don_quixote"
    assert len(payload["limitations"]) == 3


def test_chat_api_rejects_invalid_wallet_before_model_execution() -> None:
    app = FastAPI()
    app.include_router(router)
    with TestClient(app) as client:
        response = client.post("/api/v1/agent/chat", json={
            "walletAddress": "invalid",
            "message": "Analyze this",
        })
    assert response.status_code == 422


def test_chat_session_reuses_history_and_rejects_cross_wallet_and_expired_ids() -> None:
    wallet = "11111111111111111111111111111111"
    different = "So11111111111111111111111111111111111111112"
    inputs = []

    class ConversationModel:
        async def decide(self, messages):
            inputs.append(messages)
            return ModelDecision(text="Here is my answer.")

    settings = make_settings()
    app = FastAPI()
    app.include_router(router)
    app.state.settings = settings
    app.state.workflow = build_workflow(model=ConversationModel(), analyzer=Analyzer(), settings=settings)
    with TestClient(app) as client:
        def send(address, message, session_id=None):
            data = {"walletAddress": address, "message": message}
            if session_id:
                data["sessionId"] = session_id
            return client.post("/api/v1/agent/chat", json=data)

        first = send(wallet, "First question")
        identifier = first.json()["sessionId"]
        follow_up = send(wallet, "Follow-up?", identifier)
        assert follow_up.json()["sessionId"] == identifier
        assert inputs[1][:2] == [
            {"role": "user", "content": "First question"},
            {"role": "assistant", "content": "Here is my answer."},
        ]
        mismatch = send(different, "Mix the history", identifier)
        assert mismatch.status_code == 409
        assert mismatch.json()["detail"]["code"] == "SESSION_WALLET_MISMATCH"
        expired = send(wallet, "Unknown session", str(uuid4()))
        assert expired.status_code == 409
        assert expired.json()["detail"]["code"] == "SESSION_EXPIRED"
        assert len(inputs) == 2
        new = send(different, "Other wallet")
        assert new.json()["sessionId"] != identifier
        assert len(inputs[2]) == 1


def test_model_quota_and_rate_limit_have_distinct_safe_codes() -> None:
    response = Response(429, request=Request("POST", "https://api.openai.com/v1/responses"))
    quota = RateLimitError("private upstream detail", response=response, body={"code": "credit_balance_exhausted"})
    rate = RateLimitError("private upstream detail", response=response, body={"code": "rate_limit_exceeded"})
    assert (classify_model_error(quota)[0].code, classify_model_error(quota)[1]) == ("AI_QUOTA_EXHAUSTED", False)
    assert (classify_model_error(rate)[0].code, classify_model_error(rate)[1]) == ("AI_RATE_LIMITED", True)

import asyncio
import json
import os
import sqlite3
import threading
import time
from contextlib import asynccontextmanager

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.routes.analysis_jobs import router
from app.api.routes.conversations import router as sessions_router
from app.clients.analyzer_client import AnalyzerClientError, AnalyzerErrorKind
from app.core.analysis_jobs import (AnalysisJobManager, AnalysisJobStore,
                                    AnalysisPending, JobBackedAnalyzer)
from app.core.chat_history import ChatHistoryStore
from app.graph.state import ModelDecision, ToolCall
from app.graph.workflow import build_workflow, run_workflow
from app.schemas.agent import ChatRequest
from app.schemas.wallet import WalletProfile
from conftest import make_settings, wallet_profile_payload

WALLET = "11111111111111111111111111111111"
OTHER = "So11111111111111111111111111111111111111112"
OWNER = "owner-token-with-at-least-thirty-two-characters"


def profile() -> WalletProfile:
    return WalletProfile.model_validate(wallet_profile_payload(history_complete=False))


def test_job_submit_is_idempotent_and_result_survives_store_reopen(tmp_path):
    path = str(tmp_path / "chat.sqlite3")
    store = AnalysisJobStore(path)
    assert os.stat(path).st_mode & 0o777 == 0o600
    first = store.submit(WALLET)
    assert first == store.submit(WALLET)
    assert first["status"] == "pending"
    claimed = store.claim_next(30)
    assert claimed["jobId"] == first["jobId"] and claimed["attempts"] == 1
    assert store.claim_next(30) is None
    assert store.complete(first["jobId"], profile())
    reopened = AnalysisJobStore(path)
    assert reopened.get(WALLET)["status"] == "completed"
    assert reopened.result(WALLET).data_quality.history_complete is False
    assert reopened.submit(WALLET)["jobId"] == first["jobId"]
    assert reopened.get_by_id(first["jobId"], OTHER) is None


def test_completed_result_refresh_and_stale_attempt_fencing(tmp_path):
    store = AnalysisJobStore(str(tmp_path / "jobs.sqlite3"))
    first = store.submit(WALLET)
    old = store.claim_next(30)
    with store._connect() as db:
        db.execute("UPDATE analysis_jobs SET lease_until=0 WHERE id=?", (first["jobId"],))
    current = store.claim_next(30)
    assert current["attempts"] == old["attempts"] + 1
    assert not store.complete(old["jobId"], profile(), old["attempts"])
    assert not store.fail(old["jobId"], "STALE", old["attempts"])
    assert store.complete(current["jobId"], profile(), current["attempts"])
    assert store.submit(WALLET, result_ttl=600)["status"] == "completed"
    with store._connect() as db:
        db.execute("UPDATE analysis_jobs SET updated_at=0 WHERE id=?", (first["jobId"],))
    assert store.submit(WALLET, result_ttl=600)["status"] == "pending"
    assert store.result(WALLET) is None


def test_sqlite_claim_serializes_different_wallets(tmp_path):
    store = AnalysisJobStore(str(tmp_path / "jobs.sqlite3"))
    first = store.submit(WALLET)
    store.submit(OTHER)
    active = store.claim_next(30)
    assert active["jobId"] == first["jobId"]
    assert store.claim_next(30) is None
    assert store.complete(active["jobId"], profile(), active["attempts"])
    assert store.claim_next(30)["walletAddress"] == OTHER


def test_job_failure_explicit_retry_cancel_and_expired_lease(tmp_path):
    store = AnalysisJobStore(str(tmp_path / "jobs.sqlite3"))
    first = store.submit(WALLET)
    store.claim_next(30)
    assert store.fail(first["jobId"], "PROVIDER_ERROR")
    assert store.submit(WALLET)["status"] == "failed"
    assert store.claim_next(30) is None
    assert store.submit(WALLET, retry=True)["status"] == "pending"
    second = store.claim_next(30)
    assert second["attempts"] == 2
    assert store.cancel(second["jobId"], WALLET)
    assert store.get(WALLET)["status"] == "cancelled"
    assert not store.complete(second["jobId"], profile())
    assert store.submit(WALLET, retry=True)["status"] == "pending"
    third = store.claim_next(30)
    assert third["attempts"] == 3
    with store._connect() as db:
        db.execute("UPDATE analysis_jobs SET lease_until=0 WHERE id=?", (third["jobId"],))
    assert store.claim_next(30)["attempts"] == 4


@pytest.mark.asyncio
async def test_manager_runs_once_for_duplicate_submissions_and_returns_completed_profile(tmp_path):
    started, release = asyncio.Event(), asyncio.Event()

    class Analyzer:
        calls = 0

        async def analyze_wallet(self, address):
            self.calls += 1
            started.set()
            await release.wait()
            return profile()

    analyzer = Analyzer()
    store = AnalysisJobStore(str(tmp_path / "chat.sqlite3"))
    manager = AnalysisJobManager(store, make_settings(analysis_job_timeout=2), analyzer=analyzer)
    manager.start()
    wrapper = JobBackedAnalyzer(manager)
    try:
        with pytest.raises(AnalysisPending) as pending:
            await wrapper.analyze_wallet(WALLET)
        assert pending.value.status == "pending"
        assert manager.submit(WALLET)["jobId"] == pending.value.job_id
        await asyncio.wait_for(started.wait(), timeout=2)
        with pytest.raises(AnalysisPending):
            await wrapper.analyze_wallet(WALLET)
        assert analyzer.calls == 1
        release.set()
        for _ in range(30):
            if store.get(WALLET)["status"] == "completed":
                break
            await asyncio.sleep(0.02)
        assert store.get(WALLET)["status"] == "completed"
        assert (await wrapper.analyze_wallet(WALLET)).data_quality.history_complete is False
    finally:
        await manager.close()


@pytest.mark.asyncio
async def test_pending_job_resumes_after_manager_restart(tmp_path):
    path = str(tmp_path / "chat.sqlite3")
    first_store = AnalysisJobStore(path)
    job = first_store.submit(WALLET)

    class Analyzer:
        calls = 0
        async def analyze_wallet(self, address):
            self.calls += 1
            return profile()

    analyzer = Analyzer()
    second_store = AnalysisJobStore(path)
    manager = AnalysisJobManager(second_store, make_settings(), analyzer=analyzer)
    manager.start()
    try:
        for _ in range(50):
            if second_store.get(WALLET)["status"] == "completed":
                break
            await asyncio.sleep(0.02)
        assert second_store.get(WALLET)["status"] == "completed"
        assert second_store.get(WALLET)["jobId"] == job["jobId"]
        assert analyzer.calls == 1
    finally:
        await manager.close()


@pytest.mark.asyncio
async def test_worker_recovers_from_transient_sqlite_claim_failure(tmp_path):
    store = AnalysisJobStore(str(tmp_path / "chat.sqlite3"))
    original = store.claim_next
    attempts = 0
    def flaky_claim(lease_seconds):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise sqlite3.OperationalError("temporary lock")
        return original(lease_seconds)
    store.claim_next = flaky_claim

    class Analyzer:
        async def analyze_wallet(self, address):
            return profile()

    manager = AnalysisJobManager(store, make_settings(), analyzer=Analyzer())
    manager.start()
    try:
        manager.submit(WALLET)
        for _ in range(80):
            if store.get(WALLET)["status"] == "completed":
                break
            await asyncio.sleep(0.02)
        assert store.get(WALLET)["status"] == "completed"
        assert attempts >= 2
    finally:
        await manager.close()


@pytest.mark.asyncio
async def test_manager_timeout_and_cancel_are_persisted(tmp_path):
    class SlowAnalyzer:
        async def analyze_wallet(self, address):
            await asyncio.sleep(10)
            return profile()

    store = AnalysisJobStore(str(tmp_path / "chat.sqlite3"))
    manager = AnalysisJobManager(store, make_settings(analysis_job_timeout=0.04), analyzer=SlowAnalyzer())
    manager.start()
    try:
        first = manager.submit(WALLET)
        for _ in range(50):
            if store.get(WALLET)["status"] == "failed":
                break
            await asyncio.sleep(0.02)
        assert store.get(WALLET)["errorCode"] == "ANALYSIS_JOB_TIMEOUT"
        assert manager.submit(WALLET)["status"] == "failed"
        manager.submit(WALLET, retry=True)
        assert manager.cancel(first["jobId"], WALLET)
        assert store.get(WALLET)["status"] == "cancelled"
    finally:
        await manager.close()


@pytest.mark.asyncio
async def test_provider_failure_requires_explicit_retry(tmp_path):
    class FlakyAnalyzer:
        calls = 0
        async def analyze_wallet(self, address):
            self.calls += 1
            if self.calls == 1:
                raise AnalyzerClientError(AnalyzerErrorKind.UPSTREAM, "provider failed",
                                          retryable=True, analyzer_code="PROVIDER_ERROR")
            return profile()

    analyzer = FlakyAnalyzer()
    store = AnalysisJobStore(str(tmp_path / "chat.sqlite3"))
    manager = AnalysisJobManager(store, make_settings(), analyzer=analyzer)
    manager.start()
    try:
        manager.submit(WALLET)
        for _ in range(50):
            if store.get(WALLET)["status"] == "failed":
                break
            await asyncio.sleep(0.02)
        assert store.get(WALLET)["errorCode"] == "PROVIDER_ERROR"
        with pytest.raises(AnalyzerClientError):
            await JobBackedAnalyzer(manager).analyze_wallet(WALLET)
        assert analyzer.calls == 1
        manager.submit(WALLET, retry=True)
        for _ in range(50):
            if store.get(WALLET)["status"] == "completed":
                break
            await asyncio.sleep(0.02)
        assert store.get(WALLET)["status"] == "completed"
        assert analyzer.calls == 2
    finally:
        await manager.close()


@pytest.mark.asyncio
async def test_graph_returns_pending_without_second_model_call(tmp_path):
    class Model:
        calls = 0

        async def decide(self, messages):
            self.calls += 1
            return ModelDecision(tool_call=ToolCall("job-call", "analyze_wallet", {"wallet_address": WALLET}))

    model = Model()
    store = AnalysisJobStore(str(tmp_path / "chat.sqlite3"))
    manager = AnalysisJobManager(store, make_settings(), analyzer=object())
    graph = build_workflow(model=model, analyzer=JobBackedAnalyzer(manager), settings=make_settings())
    state = await run_workflow(graph, ChatRequest(walletAddress=WALLET, message="Analyze my wallet"), maximum_steps=8)
    assert model.calls == 1
    assert state["analysis_job_pending"]["jobId"] == store.get(WALLET)["jobId"]
    assert "任务编号" in state["answer"]
    assert state["tool_events"][-1]["status"] == "completed"
    assert state["tool_calls"] == 1


def test_job_status_api_requires_wallet_bound_owner_session(tmp_path):
    path = str(tmp_path / "chat.sqlite3")
    app = FastAPI()
    app.include_router(router)
    app.state.chat_history = ChatHistoryStore(path)
    app.state.analysis_jobs = AnalysisJobStore(path)
    app.state.analysis_job_manager = AnalysisJobManager(app.state.analysis_jobs, make_settings(), analyzer=object())
    session = app.state.chat_history.create(WALLET, OWNER)["sessionId"]
    headers = {"x-chat-owner": OWNER}
    with TestClient(app) as client:
        first = client.post("/api/v1/analysis/jobs", headers=headers,
                            json={"walletAddress": WALLET, "sessionId": session})
        assert first.status_code == 200 and first.json()["status"] == "pending"
        repeated = client.post("/api/v1/analysis/jobs", headers=headers,
                               json={"walletAddress": WALLET, "sessionId": session})
        assert repeated.json()["jobId"] == first.json()["jobId"]
        identifier = first.json()["jobId"]
        params = {"walletAddress": WALLET, "sessionId": session}
        assert client.get(f"/api/v1/analysis/jobs/{identifier}", headers=headers,
                          params=params).json()["status"] == "pending"
        assert client.get(f"/api/v1/analysis/jobs/{identifier}",
                          headers={"x-chat-owner": "different-owner-with-thirty-two-characters"},
                          params=params).status_code == 404
        assert client.get(f"/api/v1/analysis/jobs/{identifier}", headers=headers,
                          params={**params, "walletAddress": OTHER}).status_code == 404
        assert client.delete(f"/api/v1/analysis/jobs/{identifier}", headers=headers,
                             params=params).json()["status"] == "cancelled"


def test_sse_returns_pending_then_completed_profile_from_same_persisted_job(tmp_path):
    release = threading.Event()

    class Analyzer:
        calls = 0

        async def analyze_wallet(self, address):
            self.calls += 1
            await asyncio.to_thread(release.wait)
            return profile()

    class Model:
        calls = 0

        async def decide(self, messages):
            if messages[-1].get("type") == "function_call_output":
                return ModelDecision(text="The Analyzer returned a partial wallet profile.")
            self.calls += 1
            return ModelDecision(tool_call=ToolCall(f"call-{self.calls}", "analyze_wallet",
                                                {"wallet_address": WALLET}))

    analyzer = Analyzer()
    settings = make_settings(agent_max_tool_calls=4, agent_max_graph_steps=16)
    path = str(tmp_path / "chat.sqlite3")
    @asynccontextmanager
    async def lifespan(app):
        app.state.chat_history = ChatHistoryStore(path)
        app.state.analysis_jobs = AnalysisJobStore(path)
        app.state.analysis_job_manager = AnalysisJobManager(app.state.analysis_jobs, settings, analyzer=analyzer)
        app.state.analysis_job_manager.start()
        app.state.settings = settings
        app.state.workflow = build_workflow(model=Model(),
                                            analyzer=JobBackedAnalyzer(app.state.analysis_job_manager),
                                            settings=settings)
        try:
            yield
        finally:
            release.set()
            await app.state.analysis_job_manager.close()

    app = FastAPI(lifespan=lifespan)
    app.include_router(sessions_router)
    app.include_router(router)
    headers = {"x-chat-owner": OWNER}
    with TestClient(app) as client:
        session = client.post("/api/v1/chat/sessions", headers=headers,
                              json={"walletAddress": WALLET}).json()["sessionId"]
        url = f"/api/v1/chat/sessions/{session}/messages/stream?walletAddress={WALLET}"

        def send():
            with client.stream("POST", url, headers=headers,
                               json={"content": "Analyze my wallet"}) as response:
                assert response.status_code == 200
                body = "".join(response.iter_text())
            return [(part.split("\n")[0][7:], json.loads(part.split("\n")[1][6:]))
                    for part in body.split("\n\n") if part]

        first = send()
        completed = first[-1][1]
        assert completed["analysisUsed"] is False
        assert completed["analysisJob"]["status"] in {"pending", "running"}
        assert "任务编号" in completed["answer"]
        assert [(name, item.get("callId")) for name, item in first[1:3]] == [
            ("tool.started", "call-1"), ("tool.completed", "call-1")]
        job_id = completed["analysisJob"]["jobId"]
        assert client.post("/api/v1/analysis/jobs", headers=headers,
                           json={"walletAddress": WALLET, "sessionId": session}).json()["jobId"] == job_id
        release.set()
        for _ in range(100):
            status = client.get(f"/api/v1/analysis/jobs/{job_id}", headers=headers,
                                params={"walletAddress": WALLET, "sessionId": session}).json()["status"]
            if status == "completed":
                break
            time.sleep(0.02)
        assert status == "completed" and analyzer.calls == 1
        second = send()
        assert second[-1][1]["analysisUsed"] is True
        assert second[-1][1]["dataQuality"]["historyComplete"] is False
        assert second[-1][1]["analysisJob"] is None
        assert analyzer.calls == 1
        saved = client.get(f"/api/v1/chat/sessions/{session}", headers=headers,
                           params={"walletAddress": WALLET}).json()
        assert len(saved["messages"]) == 4

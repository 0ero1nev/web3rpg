"""Durable SQLite analysis jobs around the existing synchronous Analyzer contract."""
from __future__ import annotations

import asyncio
import logging
import os
import sqlite3
import time
from pathlib import Path
from uuid import uuid4

from app.clients.analyzer_client import AnalyzerClient, AnalyzerClientError, AnalyzerErrorKind
from app.core.config import Settings
from app.schemas.wallet import WalletProfile

logger = logging.getLogger(__name__)


class AnalysisPending(RuntimeError):
    def __init__(self, job_id: str, status: str):
        super().__init__("Wallet analysis is running in the background.")
        self.job_id = job_id
        self.status = status


class AnalysisJobStore:
    """One current job per wallet; only explicit retry reopens failures."""

    def __init__(self, path: str):
        database = Path(path).expanduser()
        if not database.is_absolute():
            database = Path(__file__).resolve().parents[2] / database
        self.path = str(database.resolve())
        database.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with self._connect() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS analysis_jobs (
                wallet TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE,
                status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
                created_at REAL NOT NULL, updated_at REAL NOT NULL,
                lease_until REAL, result_json TEXT, error_code TEXT
            )""")
            db.execute("CREATE INDEX IF NOT EXISTS analysis_jobs_status ON analysis_jobs(status,lease_until)")
        os.chmod(self.path, 0o600)

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        return db

    @staticmethod
    def _public(row: sqlite3.Row) -> dict:
        return {"jobId": row["id"], "walletAddress": row["wallet"], "status": row["status"],
                "attempts": row["attempts"], "createdAt": row["created_at"],
                "updatedAt": row["updated_at"], "errorCode": row["error_code"]}

    def get(self, wallet: str) -> dict | None:
        with self._connect() as db:
            row = db.execute("SELECT * FROM analysis_jobs WHERE wallet=?", (wallet,)).fetchone()
        return self._public(row) if row else None

    def get_by_id(self, job_id: str, wallet: str) -> dict | None:
        row = self.get(wallet)
        return row if row and row["jobId"] == job_id else None

    def result(self, wallet: str) -> WalletProfile | None:
        with self._connect() as db:
            row = db.execute("SELECT result_json FROM analysis_jobs WHERE wallet=? AND status='completed'",
                             (wallet,)).fetchone()
        return WalletProfile.model_validate_json(row["result_json"]) if row and row["result_json"] else None

    def submit(self, wallet: str, *, retry: bool = False, result_ttl: float | None = None) -> dict:
        now = time.time()
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM analysis_jobs WHERE wallet=?", (wallet,)).fetchone()
            if row is None:
                db.execute("INSERT INTO analysis_jobs(wallet,id,status,created_at,updated_at) VALUES (?,?,?,?,?)",
                           (wallet, str(uuid4()), "pending", now, now))
            elif ((retry and row["status"] in {"failed", "cancelled"})
                  or (result_ttl is not None and row["status"] == "completed"
                      and now - row["updated_at"] >= result_ttl)):
                db.execute("UPDATE analysis_jobs SET status='pending', updated_at=?, lease_until=NULL, "
                           "result_json=NULL, error_code=NULL WHERE wallet=?", (now, wallet))
            row = db.execute("SELECT * FROM analysis_jobs WHERE wallet=?", (wallet,)).fetchone()
        return self._public(row)

    def claim_next(self, lease_seconds: float) -> dict | None:
        now = time.time()
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            # One expensive Analyzer request at a time across processes sharing
            # this SQLite file, not merely one per FastAPI worker process.
            active = db.execute("SELECT 1 FROM analysis_jobs WHERE status='running' "
                                "AND lease_until>=? LIMIT 1", (now,)).fetchone()
            if active is not None:
                return None
            row = db.execute("""SELECT * FROM analysis_jobs
                WHERE status='pending' OR (status='running' AND lease_until<?)
                ORDER BY updated_at LIMIT 1""", (now,)).fetchone()
            if row is None:
                return None
            db.execute("UPDATE analysis_jobs SET status='running', attempts=attempts+1, updated_at=?, "
                       "lease_until=? WHERE id=?", (now, now + lease_seconds, row["id"]))
            row = db.execute("SELECT * FROM analysis_jobs WHERE id=?", (row["id"],)).fetchone()
        return self._public(row)

    def heartbeat(self, job_id: str, lease_seconds: float, attempts: int | None = None) -> None:
        now = time.time()
        with self._connect() as db:
            db.execute("UPDATE analysis_jobs SET lease_until=?, updated_at=? WHERE id=? AND status='running'"
                       + (" AND attempts=?" if attempts is not None else ""),
                       (now + lease_seconds, now, job_id, *((attempts,) if attempts is not None else ())))

    def complete(self, job_id: str, profile: WalletProfile, attempts: int | None = None) -> bool:
        now = time.time()
        with self._connect() as db:
            result = db.execute("UPDATE analysis_jobs SET status='completed', result_json=?, error_code=NULL, "
                                "lease_until=NULL, updated_at=? WHERE id=? AND status='running'"
                                + (" AND attempts=?" if attempts is not None else ""),
                                (profile.model_dump_json(by_alias=True), now, job_id,
                                 *((attempts,) if attempts is not None else ())))
        return result.rowcount == 1

    def fail(self, job_id: str, code: str, attempts: int | None = None) -> bool:
        with self._connect() as db:
            result = db.execute("UPDATE analysis_jobs SET status='failed', error_code=?, lease_until=NULL, "
                                "updated_at=? WHERE id=? AND status='running'"
                                + (" AND attempts=?" if attempts is not None else ""),
                                (code, time.time(), job_id,
                                 *((attempts,) if attempts is not None else ())))
        return result.rowcount == 1

    def cancel(self, job_id: str, wallet: str) -> bool:
        with self._connect() as db:
            result = db.execute("UPDATE analysis_jobs SET status='cancelled', lease_until=NULL, "
                                "updated_at=? WHERE id=? AND wallet=? AND status IN ('pending','running')",
                                (time.time(), job_id, wallet))
        return result.rowcount == 1


class AnalysisJobManager:
    """One local worker. SQLite claim/lease prevents concurrent duplicate execution."""

    def __init__(self, store: AnalysisJobStore, settings: Settings,
                 analyzer: AnalyzerClient | None = None):
        self.store, self.settings = store, settings
        self.analyzer = analyzer or AnalyzerClient(settings, timeout=settings.analysis_job_timeout)
        self._owns_analyzer = analyzer is None
        self._runner: asyncio.Task | None = None
        self._active: asyncio.Task | None = None
        self._active_id: str | None = None
        self._wake = asyncio.Event()
        self._closing = False

    def start(self) -> None:
        if self._runner is None:
            self._runner = asyncio.create_task(self._run())

    async def close(self) -> None:
        self._closing = True
        self._wake.set()
        if self._active:
            self._active.cancel()
        if self._runner:
            self._runner.cancel()
            try:
                await self._runner
            except asyncio.CancelledError:
                pass
        if self._active:
            try:
                await self._active
            except asyncio.CancelledError:
                pass
        if self._owns_analyzer:
            await self.analyzer.aclose()

    def submit(self, wallet: str, *, retry: bool = False) -> dict:
        job = self.store.submit(wallet, retry=retry, result_ttl=self.settings.analysis_job_result_ttl)
        if job["status"] == "pending":
            self._wake.set()
        return job

    def cancel(self, job_id: str, wallet: str) -> bool:
        changed = self.store.cancel(job_id, wallet)
        if changed and self._active_id == job_id and self._active:
            self._active.cancel()
        return changed

    async def _heartbeat(self, job_id: str, attempts: int) -> None:
        while True:
            await asyncio.sleep(self.settings.analysis_job_lease_seconds / 3)
            self.store.heartbeat(job_id, self.settings.analysis_job_lease_seconds, attempts)

    async def _execute(self, job: dict) -> None:
        heartbeat = asyncio.create_task(self._heartbeat(job["jobId"], job["attempts"]))
        try:
            async with asyncio.timeout(self.settings.analysis_job_timeout):
                profile = await self.analyzer.analyze_wallet(job["walletAddress"])
            if profile.address != job["walletAddress"]:
                self.store.fail(job["jobId"], "ANALYZER_WALLET_MISMATCH", job["attempts"])
            else:
                self.store.complete(job["jobId"], profile, job["attempts"])
        except AnalyzerClientError as error:
            self.store.fail(job["jobId"], error.analyzer_code or error.kind.value, job["attempts"])
        except TimeoutError:
            self.store.fail(job["jobId"], "ANALYSIS_JOB_TIMEOUT", job["attempts"])
        except asyncio.CancelledError:
            raise
        except (OSError, sqlite3.Error):
            raise
        except Exception:
            self.store.fail(job["jobId"], "ANALYSIS_JOB_FAILED", job["attempts"])
        finally:
            heartbeat.cancel()
            try:
                await heartbeat
            except asyncio.CancelledError:
                pass

    async def _run(self) -> None:
        while not self._closing:
            try:
                job = self.store.claim_next(self.settings.analysis_job_lease_seconds)
            except (OSError, sqlite3.Error):
                logger.error("Analysis job storage unavailable; worker will retry.")
                await asyncio.sleep(1)
                continue
            if job is None:
                self._wake.clear()
                try:
                    await asyncio.wait_for(self._wake.wait(), timeout=1.0)
                except TimeoutError:
                    pass
                continue
            self._active_id = job["jobId"]
            self._active = asyncio.create_task(self._execute(job))
            try:
                await self._active
            except asyncio.CancelledError:
                if self._closing or asyncio.current_task().cancelling():
                    self._active.cancel()
                    await asyncio.gather(self._active, return_exceptions=True)
                    raise
            except (OSError, sqlite3.Error):
                logger.error("Analysis job result storage unavailable; worker will retry.")
                await asyncio.sleep(1)
            finally:
                self._active = None
                self._active_id = None


class JobBackedAnalyzer:
    """Existing tool contract: completed profile or an explicit pending/failure state."""

    def __init__(self, manager: AnalysisJobManager):
        self.manager = manager

    async def analyze_wallet(self, wallet_address: str) -> WalletProfile:
        job = self.manager.submit(wallet_address)
        if job["status"] == "completed":
            profile = self.manager.store.result(wallet_address)
            if profile is not None:
                return profile
        if job["status"] in {"pending", "running"}:
            raise AnalysisPending(job["jobId"], job["status"])
        raise AnalyzerClientError(AnalyzerErrorKind.UPSTREAM,
                                  "The persisted wallet analysis did not complete.", retryable=False,
                                  analyzer_code=job["errorCode"] or "ANALYSIS_JOB_FAILED")

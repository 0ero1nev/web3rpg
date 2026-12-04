"""Small SQLite conversation store for the Agent's owner-scoped chat UI."""
from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


class ChatHistoryStore:
    def __init__(self, path: str) -> None:
        database = Path(path).expanduser()
        # A relative path belongs to the Agent application, not the shell's
        # current directory. The existing agent-service/data file stays in place.
        if not database.is_absolute():
            database = Path(__file__).resolve().parents[2] / database
        self.path = str(database.resolve())
        database.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with self._connect() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS conversations (
                id TEXT PRIMARY KEY, wallet TEXT NOT NULL, owner_hash TEXT NOT NULL,
                title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                messages_json TEXT NOT NULL, turns_json TEXT NOT NULL
            )""")
            db.execute("CREATE INDEX IF NOT EXISTS conversations_owner_wallet ON conversations(owner_hash,wallet,updated_at)")
        try:
            # SQLite may need to create a journal beside an existing database.
            with tempfile.TemporaryFile(dir=database.parent):
                pass
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                db.execute("INSERT INTO conversations VALUES (?,?,?,?,?,?,?,?)",
                           (str(uuid4()), "write-check", "write-check", "write-check",
                            now(), now(), "[]", "[]"))
                db.rollback()
            os.chmod(self.path, 0o600)
        except (OSError, sqlite3.Error) as exc:
            raise RuntimeError("Chat database directory or file is not writable.") from exc

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.path, timeout=5)
        db.row_factory = sqlite3.Row
        return db

    @staticmethod
    def owner_hash(owner: str) -> str:
        if len(owner) < 32 or len(owner) > 256:
            raise ValueError("Invalid conversation owner token.")
        return hashlib.sha256(owner.encode()).hexdigest()

    def create(self, wallet: str, owner: str) -> dict:
        identifier, timestamp = str(uuid4()), now()
        with self._connect() as db:
            db.execute("INSERT INTO conversations VALUES (?,?,?,?,?,?,?,?)",
                       (identifier, wallet, self.owner_hash(owner), "新对话", timestamp, timestamp, "[]", "[]"))
        return {"sessionId": identifier, "walletAddress": wallet, "title": "新对话", "createdAt": timestamp}

    def list(self, wallet: str, owner: str) -> list[dict]:
        with self._connect() as db:
            rows = db.execute("SELECT * FROM conversations WHERE owner_hash=? AND wallet=? ORDER BY updated_at DESC LIMIT 100",
                              (self.owner_hash(owner), wallet)).fetchall()
        return [self._summary(row) for row in rows]

    @staticmethod
    def _summary(row: sqlite3.Row) -> dict:
        messages = json.loads(row["messages_json"])
        return {"sessionId": row["id"], "walletAddress": row["wallet"],
                "title": row["title"], "lastMessage": messages[-1]["content"] if messages else None,
                "updatedAt": row["updated_at"], "createdAt": row["created_at"]}

    def get(self, identifier: str, wallet: str, owner: str) -> dict | None:
        with self._connect() as db:
            row = db.execute("SELECT * FROM conversations WHERE id=? AND wallet=? AND owner_hash=?",
                             (identifier, wallet, self.owner_hash(owner))).fetchone()
        if row is None:
            return None
        return {**self._summary(row), "messages": json.loads(row["messages_json"]),
                "turns": json.loads(row["turns_json"])}

    def append(self, identifier: str, wallet: str, owner: str, question: str, answer: str,
               events: list[dict], turns: list[list[dict]],
               knowledge_sources: list[dict] | None = None) -> None:
        existing = self.get(identifier, wallet, owner)
        if existing is None:
            raise ValueError("Session not found.")
        messages = [*existing["messages"], {"role": "user", "content": question, "toolEvents": []},
                    {"role": "assistant", "content": answer, "toolEvents": events,
                     "knowledgeSources": knowledge_sources or []}]
        title = existing["title"] if existing["messages"] else question[:80]
        with self._connect() as db:
            db.execute("""UPDATE conversations SET title=?, updated_at=?, messages_json=?, turns_json=?
                       WHERE id=? AND wallet=? AND owner_hash=?""",
                       (title, now(), json.dumps(messages), json.dumps(turns), identifier, wallet, self.owner_hash(owner)))

    def delete(self, identifier: str, wallet: str, owner: str) -> bool:
        with self._connect() as db:
            cursor = db.execute("DELETE FROM conversations WHERE id=? AND wallet=? AND owner_hash=?",
                                (identifier, wallet, self.owner_hash(owner)))
        return cursor.rowcount > 0

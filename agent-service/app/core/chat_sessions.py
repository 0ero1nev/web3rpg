from collections import OrderedDict
from dataclasses import dataclass, field
from time import monotonic
from typing import Any
from uuid import UUID, uuid4


class SessionError(ValueError):
    pass


@dataclass
class ChatSession:
    wallet: str
    expires_at: float
    turns: list[list[dict[str, Any]]] = field(default_factory=list)
    busy: bool = False

    @property
    def history(self) -> list[dict[str, Any]]:
        return [item for turn in self.turns for item in turn]


class ChatSessions:
    """Bounded, process-local history. A session UUID is a private bearer reference."""

    def __init__(self) -> None:
        self.records: OrderedDict[UUID, ChatSession] = OrderedDict()

    def restore(self, session_id: UUID, wallet: str, turns: list[list[dict[str, Any]]]) -> None:
        existing = self.records.get(session_id)
        if existing is not None and existing.busy:
            return
        self.records[session_id] = ChatSession(wallet=wallet, expires_at=monotonic() + 1800,
                                               turns=turns[-6:])

    def begin(self, session_id: UUID | None, wallet: str) -> tuple[UUID, ChatSession]:
        now = monotonic()
        if session_id is not None:
            record = self.records.get(session_id)
            if record is None or (not record.busy and record.expires_at <= now):
                raise SessionError("SESSION_EXPIRED")
            if record.wallet != wallet:
                raise SessionError("SESSION_WALLET_MISMATCH")
            if record.busy:
                raise SessionError("SESSION_BUSY")
        else:
            if len(self.records) >= 500:
                oldest_idle = next((key for key, item in self.records.items() if not item.busy), None)
                if oldest_idle is None:
                    raise SessionError("SESSION_BUSY")
                del self.records[oldest_idle]
            session_id = uuid4()
            record = ChatSession(wallet=wallet, expires_at=now + 1800)
            self.records[session_id] = record
        self.records.move_to_end(session_id)
        record.busy = True
        return session_id, record

    def finish(
        self, session_id: UUID, record: ChatSession, message: str, answer: str | None, *,
        new: bool, tool_items: list[dict[str, Any]] | None = None,
    ) -> None:
        if answer is None and new:
            self.records.pop(session_id, None)
            return
        if answer is not None:
            record.turns.append([
                {"role": "user", "content": message},
                *(tool_items or []),
                {"role": "assistant", "content": answer[:8000]},
            ])
            record.turns = record.turns[-6:]
        record.expires_at = monotonic() + 1800
        record.busy = False

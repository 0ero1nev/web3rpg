"""Owner-session scoped status API for durable wallet analysis jobs."""
from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, Header, HTTPException, Query, Request
from pydantic import BaseModel

from app.api.routes.conversations import owner_token, valid_wallet

router = APIRouter(prefix="/api/v1/analysis/jobs", tags=["analysis-jobs"])


class SubmitJob(BaseModel):
    walletAddress: str
    sessionId: UUID
    retry: bool = False


def _authorized(request: Request, session_id: UUID, wallet: str, owner: str) -> None:
    if request.app.state.chat_history.get(str(session_id), wallet, owner) is None:
        raise HTTPException(status_code=404, detail={"code": "SESSION_NOT_FOUND"})


@router.post("")
async def submit_job(payload: SubmitJob, request: Request, x_chat_owner: str | None = Header(default=None)):
    wallet, owner = valid_wallet(payload.walletAddress), owner_token(x_chat_owner)
    _authorized(request, payload.sessionId, wallet, owner)
    return request.app.state.analysis_job_manager.submit(wallet, retry=payload.retry)


@router.get("/{job_id}")
async def get_job(job_id: UUID, request: Request, walletAddress: str = Query(...),
                  sessionId: UUID = Query(...), x_chat_owner: str | None = Header(default=None)):
    wallet, owner = valid_wallet(walletAddress), owner_token(x_chat_owner)
    _authorized(request, sessionId, wallet, owner)
    job = request.app.state.analysis_jobs.get_by_id(str(job_id), wallet)
    if job is None:
        raise HTTPException(status_code=404, detail={"code": "JOB_NOT_FOUND"})
    return job


@router.delete("/{job_id}")
async def cancel_job(job_id: UUID, request: Request, walletAddress: str = Query(...),
                     sessionId: UUID = Query(...), x_chat_owner: str | None = Header(default=None)):
    wallet, owner = valid_wallet(walletAddress), owner_token(x_chat_owner)
    _authorized(request, sessionId, wallet, owner)
    job = request.app.state.analysis_jobs.get_by_id(str(job_id), wallet)
    if job is None:
        raise HTTPException(status_code=404, detail={"code": "JOB_NOT_FOUND"})
    request.app.state.analysis_job_manager.cancel(str(job_id), wallet)
    return request.app.state.analysis_jobs.get_by_id(str(job_id), wallet)

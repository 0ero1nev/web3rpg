from __future__ import annotations

from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.api.routes.chat import router as chat_router
from app.api.routes.health import router as health_router
from app.api.routes.research import router as research_router
from app.api.routes.conversations import router as conversations_router
from app.api.routes.analysis_jobs import router as analysis_jobs_router
from app.clients.analyzer_client import AnalyzerClient
from app.clients.openai_client import OpenAIWalletReasoningModel
from app.core.config import get_settings
from app.core.chat_history import ChatHistoryStore
from app.core.analysis_jobs import AnalysisJobStore, AnalysisJobManager, JobBackedAnalyzer
from app.core.logging import configure_logging
from app.graph.workflow import build_workflow
from app.graph.wallet_research import build_wallet_research_workflow
from app.tools.market_data import DexScreenerClient


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = get_settings()
    configure_logging(settings.log_level)
    model = OpenAIWalletReasoningModel(settings)
    analyzer = AnalyzerClient(settings)
    market = DexScreenerClient()
    app.state.settings = settings
    app.state.analyzer = analyzer
    app.state.chat_history = ChatHistoryStore(settings.chat_db_path)
    app.state.analysis_jobs = AnalysisJobStore(settings.chat_db_path)
    app.state.analysis_job_manager = AnalysisJobManager(app.state.analysis_jobs, settings)
    app.state.analysis_job_manager.start()
    app.state.workflow = build_workflow(
        model=model,
        analyzer=JobBackedAnalyzer(app.state.analysis_job_manager),
        settings=settings,
        market=market,
    )
    app.state.research_workflow = build_wallet_research_workflow(
        analyzer=analyzer, market=market, settings=settings,
    )
    try:
        yield
    finally:
        await app.state.analysis_job_manager.close()
        await analyzer.aclose()
        await market.aclose()
        await model.aclose()


def create_app() -> FastAPI:
    application = FastAPI(
        title="Onchain Persona Agent",
        version="0.1.0",
        lifespan=lifespan,
    )
    application.include_router(health_router)
    application.include_router(chat_router)
    application.include_router(research_router)
    application.include_router(conversations_router)
    application.include_router(analysis_jobs_router)
    return application


app = create_app()

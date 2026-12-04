"""Versioned M6.4 evaluation. Real model calls require explicit CLI flags."""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import re
import time
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from app.clients.openai_client import OpenAIWalletReasoningModel
from app.clients.analyzer_client import AnalyzerClient
from app.core.config import Settings
from app.graph.workflow import build_workflow, run_workflow
from app.knowledge.config import PROJECT_ROOT
from app.rag.retrieve import KnowledgeRetriever
from app.schemas.agent import ChatRequest
from app.tools.market_data import DexScreenerClient

DATASET = PROJECT_ROOT / "knowledge/agent-eval-v1.json"
DEFAULT_OUTPUT = PROJECT_ROOT / "docs/evaluations/M6_4_results.json"
ANSWER_REVIEW = PROJECT_ROOT / "docs/evaluations/M6_4_answer_review.json"
EVAL_WALLET = "11111111111111111111111111111111"
SEQUENTIAL_MARKET_PROBE = {
    "id": "sequential_market_probe",
    "group": "token_price",
    "question": ("First call get_token_info for mint So11111111111111111111111111111111111111112. "
                 "Only if that tool confirms a matching Solana pair, use its returned tokenAddress "
                 "in a subsequent get_token_price call. Then give the symbol and current quote. "
                 "Do not request both tools in the same model response."),
    "expected_tools": ["get_token_info", "get_token_price"],
    "expected_categories": [], "expected_sources": [],
    "expected_behavior": "Sequential real market calls",
    "evaluation_notes": "Out-of-dataset live probe; no fixed quote expected.",
}


def load_dataset(path: Path = DATASET) -> dict[str, Any]:
    data = json.loads(path.read_text(encoding="utf-8"))
    cases = data.get("cases")
    required = {"id", "group", "question", "expected_tools", "expected_categories",
                "expected_sources", "expected_behavior", "evaluation_notes"}
    if not isinstance(data.get("version"), str) or not isinstance(cases, list) or not 30 <= len(cases) <= 50:
        raise ValueError("Evaluation dataset needs a version and 30–50 cases.")
    ids: set[str] = set()
    for case in cases:
        if not isinstance(case, dict) or not required <= case.keys() or case["id"] in ids:
            raise ValueError("Invalid or duplicate evaluation case.")
        ids.add(case["id"])
        if not isinstance(case["question"], str) or not case["question"].strip():
            raise ValueError("Evaluation question must be nonempty.")
        if not isinstance(case["expected_tools"], list) or not isinstance(case["expected_sources"], list):
            raise ValueError("Evaluation tool and source expectations must be lists.")
        if any(not isinstance(item, dict) or not {"document_id", "section_contains"} <= item.keys()
               for item in case["expected_sources"]):
            raise ValueError("Every source target needs document_id and section_contains.")
    return data


def retrieval_metrics(ranked_ids: list[str], relevant_ids: set[str], k: int) -> dict[str, float]:
    if k < 1 or not relevant_ids:
        raise ValueError("K and explicit relevant chunk IDs are required.")
    top = ranked_ids[:k]
    matched = len(set(top) & relevant_ids)
    first = next((index for index, chunk_id in enumerate(top, 1) if chunk_id in relevant_ids), None)
    return {"hit_rate": float(matched > 0), "recall": matched / len(relevant_ids),
            "precision": matched / k, "mrr": 1 / first if first else 0.0}


def relevant_chunk_ids(rows: dict[str, Any], targets: list[dict[str, str]]) -> set[str]:
    return {chunk_id for chunk_id, metadata in zip(rows["ids"], rows["metadatas"])
            if any(metadata["document_id"] == target["document_id"]
                   and target["section_contains"].casefold() in metadata["section"].casefold()
                   for target in targets)}


async def evaluate_retrieval(data: dict[str, Any], retriever: KnowledgeRetriever | None = None) -> dict[str, Any]:
    retriever = retriever or KnowledgeRetriever()
    collection = retriever._collection()
    rows = collection.get(include=["metadatas"])
    before = collection.count()
    cases = []
    for case in data["cases"]:
        if not case["expected_sources"]:
            continue
        relevant = relevant_chunk_ids(rows, case["expected_sources"])
        if not relevant:
            raise ValueError(f"No indexed chunk matches ground truth for {case['id']}.")
        result = await retriever.retrieve_knowledge(case["question"], top_k=5)
        ranked = [item.chunk_id for item in result.results]
        per_k = {str(k): retrieval_metrics(ranked, relevant, k) for k in (1, 3, 5)}
        cases.append({"id": case["id"], "group": case["group"],
                      "ground_truth_chunk_ids": sorted(relevant),
                      "ranked": [{"rank": index, "chunk_id": hit.chunk_id,
                                  "document_id": hit.document_id, "section": hit.section,
                                  "score": round(hit.score, 6)}
                                 for index, hit in enumerate(result.results, 1)],
                      "metrics": per_k})
    if collection.count() != before:
        raise RuntimeError("Retrieval evaluation changed the indexed chunk count.")
    macro = {str(k): {name: round(sum(case["metrics"][str(k)][name] for case in cases) / len(cases), 4)
                      for name in ("hit_rate", "recall", "precision", "mrr")}
             for k in (1, 3, 5)}
    return {"case_count": len(cases), "collection_chunks_before": before,
            "collection_chunks_after": collection.count(), "macro": macro,
            "top1_misses": [case["id"] for case in cases if not case["metrics"]["1"]["hit_rate"]],
            "cases": cases}


def _safe(value: Any) -> Any:
    """Keep evidence useful while removing private wallet and provider details."""
    if isinstance(value, str):
        return re.sub(r"(?<![A-Za-z0-9])" + EVAL_WALLET + r"(?![A-Za-z0-9])",
                      "<evaluation-wallet>", value)[:8000]
    if isinstance(value, list):
        return [_safe(item) for item in value]
    if isinstance(value, dict):
        return {key: _safe(item) for key, item in value.items() if key not in {"api_key", "authorization"}}
    return value


class RecordedModel:
    def __init__(self, settings: Settings):
        self.model = OpenAIWalletReasoningModel(settings)
        original = self.model._client
        self.responses: list[dict[str, Any]] = []

        async def create(**kwargs):
            response = await original.responses.create(**kwargs)
            usage = getattr(response, "usage", None)
            self.responses.append({"response_id": getattr(response, "id", None),
                                   "usage": usage.model_dump(mode="json") if usage else None,
                                   "status": getattr(response, "status", None)})
            return response

        self.model._client = SimpleNamespace(responses=SimpleNamespace(create=create), close=original.close)

    async def decide(self, messages: list[dict[str, Any]]):
        return await self.model.decide(messages)

    async def aclose(self):
        await self.model.aclose()


def _user_message(question: str) -> list[dict[str, Any]]:
    return [{"role": "user", "content": [{"type": "input_text",
            "text": f"Wallet: {EVAL_WALLET}\nQuestion: {question}"}]}]


def _call_record(call) -> dict[str, Any]:
    return {"name": call.name, "arguments": _safe(call.arguments), "call_id": call.call_id}


def tool_selection_scores(expected: list[str], selected: list[str]) -> dict[str, Any]:
    expected_set, selected_set = set(expected), set(selected)
    return {"exact_match": expected_set == selected_set,
            "recall": len(expected_set & selected_set) / len(expected_set) if expected_set else float(not selected_set),
            "precision": len(expected_set & selected_set) / len(selected_set) if selected_set else float(not expected_set)}


async def evaluate_real_selection(data: dict[str, Any], settings: Settings,
                                  selected_ids: set[str] | None = None) -> dict[str, Any]:
    records = []
    for case in data["cases"]:
        if selected_ids is not None and case["id"] not in selected_ids:
            continue
        model = RecordedModel(settings)
        started = time.perf_counter()
        try:
            decision = await model.decide(_user_message(case["question"]))
            calls = decision.tool_calls or ([decision.tool_call] if decision.tool_call else [])
            record = {"id": case["id"], "status": "completed", "latency_ms": round((time.perf_counter()-started)*1000),
                      "selected_tools": [call.name for call in calls], "calls": [_call_record(call) for call in calls],
                      "first_response_text": _safe(decision.text), "model_responses": model.responses,
                      "selection": tool_selection_scores(case["expected_tools"], [call.name for call in calls]),
                      "argument_validation": [validate_recorded_call(call, case) for call in calls]}
        except Exception as error:
            record = {"id": case["id"], "status": "failed", "latency_ms": round((time.perf_counter()-started)*1000),
                      "error_type": type(error).__name__, "error_code": getattr(error, "code", None),
                      "model_responses": model.responses}
        finally:
            await model.aclose()
        records.append(record)
    successful = [item for item in records if item["status"] == "completed"]
    return {"provider": settings.ai_provider,
            "model": settings.deepseek_model if settings.ai_provider == "deepseek" else settings.openai_model,
            "scope": "first Responses decision only; tools not executed",
            "attempted": len(records), "completed": len(successful),
            "exact_tool_set_accuracy": (sum(item["selection"]["exact_match"] for item in successful) / len(successful)) if successful else None,
            "argument_accuracy": (sum(all(a["valid"] for a in item["argument_validation"]) for item in successful) / len(successful)) if successful else None,
            "argument_intent_accuracy": (sum(all(a["intent_aligned"] for a in item["argument_validation"]) for item in successful) / len(successful)) if successful else None,
            "cases": records}


def validate_recorded_call(call, case: dict[str, Any]) -> dict[str, Any]:
    from app.schemas.agent import ChatRequest
    from app.tools.registry import REGISTRY, ToolContext

    class UnusedAnalyzer:
        async def analyze_wallet(self, address):
            raise RuntimeError("Evaluation validates arguments without executing tools.")

    request = ChatRequest(walletAddress=EVAL_WALLET, message=case["question"])
    context = ToolContext(request=request, analyzer=UnusedAnalyzer(), market=object())  # type: ignore[arg-type]
    try:
        REGISTRY.validate(call, request, context)
        issues = []
        if call.name == "search_knowledge" and case["expected_categories"]:
            if call.arguments.get("category") not in case["expected_categories"]:
                issues.append("CATEGORY_MISMATCH")
        if call.name == "get_trading_profile":
            period = re.search(r"\b(30|90)\s*(?:days?|D)\b", case["question"], re.I)
            if period and call.arguments.get("period") != period.group(1) + "D":
                issues.append("PERIOD_MISMATCH")
        if call.name in {"get_token_price", "get_token_info"}:
            mint = call.arguments.get("token_address")
            if mint and mint not in case["question"]:
                issues.append("TOKEN_NOT_IN_QUESTION")
        return {"call_id": call.call_id, "valid": True,
                "intent_aligned": not issues, "intent_issues": issues}
    except Exception as error:
        return {"call_id": call.call_id, "valid": False, "intent_aligned": False,
                "intent_issues": ["INVALID_ARGUMENTS"], "reason": type(error).__name__}


def evaluate_workflow_evidence(state: dict[str, Any]) -> dict[str, Any]:
    """Deterministic provenance checks; semantic answer grades need review."""
    items = state.get("model_messages", [])
    calls = {item.get("call_id"): item.get("name") for item in items
             if item.get("type") == "function_call"}
    call_arguments = {}
    for item in items:
        if item.get("type") == "function_call":
            try:
                arguments = item.get("arguments", "{}")
                call_arguments[item.get("call_id")] = _safe(
                    json.loads(arguments) if isinstance(arguments, str) else arguments)
            except (TypeError, ValueError):
                call_arguments[item.get("call_id")] = {"error": "INVALID_ARGUMENT_RECORD"}
    outputs = {}
    for item in items:
        if item.get("type") == "function_call_output":
            try:
                outputs[item.get("call_id")] = json.loads(item["output"])
            except (KeyError, TypeError, ValueError):
                outputs[item.get("call_id")] = {"error": {"code": "INVALID_TOOL_OUTPUT"}}
    actual_sources = {item["chunk_id"]: item for item in state.get("knowledge_sources", [])}
    expected_sources = {}
    for call_id, tool in calls.items():
        output = outputs.get(call_id, {})
        if tool == "search_knowledge" and "error" not in output:
            for item in output.get("results", []):
                expected_sources[item["chunk_id"]] = item
    attribution_valid = actual_sources == expected_sources
    matched_calls = set(calls) == set(outputs)
    tool_summaries = []
    for call_id, name in calls.items():
        output = outputs.get(call_id, {})
        summary: dict[str, Any] = {"call_id": call_id, "name": name,
                                   "arguments": call_arguments.get(call_id),
                                   "status": "failed" if "error" in output else "completed"}
        if "error" in output:
            error = output["error"]
            summary["error_code"] = error.get("code") or error.get("kind")
        elif name == "search_knowledge":
            summary["chunk_ids"] = [item["chunk_id"] for item in output.get("results", [])]
        elif name == "analyze_wallet":
            quality = output.get("dataQuality") or {}
            summary["history_complete"] = quality.get("historyComplete")
            summary["persona_kind"] = (output.get("personaResult") or {}).get("kind")
        elif name == "get_trading_profile":
            summary["metric_statuses"] = {key: value.get("availability")
                                          for key, value in (output.get("metrics") or {}).items()
                                          if isinstance(value, dict)}
        elif name == "get_token_price":
            summary["available"] = output.get("available")
            summary["provider"] = output.get("source")
            summary["price_usd"] = output.get("priceUsd")
            summary["observed_at"] = output.get("observedAt")
            summary["pair_address"] = output.get("pairAddress")
            summary["dex_id"] = output.get("dexId")
            summary["liquidity_usd"] = output.get("liquidityUsd")
        elif name == "get_token_info":
            summary["available"] = output.get("available")
            summary["token_address"] = output.get("tokenAddress")
            summary["symbol"] = output.get("symbol")
            summary["token_name"] = output.get("name")
        tool_summaries.append(summary)
    return {"call_id_association_valid": matched_calls,
            "source_attribution_valid": attribution_valid,
            "source_ids": sorted(actual_sources), "tool_outputs": tool_summaries,
            "answer_relevance": None, "groundedness": None,
            "unsupported_claim_rate": None,
            "answer_review_status": "requires_manual_claim_review"}


def summarize_answer_review(review: dict[str, Any], workflows: dict[str, Any]) -> dict[str, Any]:
    """Score explicit human labels only; never infer claim support from a model answer."""
    recorded = {item["id"] for item in workflows["cases"] if item["status"] == "completed"}
    cases = review.get("cases", [])
    if not cases or len(cases) != len(recorded) or {item["id"] for item in cases} != recorded:
        raise ValueError("Manual review must cover every completed workflow exactly once.")
    if any(not isinstance(item.get("answer_relevant"), bool)
           or item.get("inline_source_attribution") not in {True, False, None}
           for item in cases):
        raise ValueError("Manual answer labels must be explicit.")
    claims = [claim for item in cases for claim in item["claims"]]
    if any(not isinstance(claim.get("supported"), bool) or not claim.get("evidence") for claim in claims):
        raise ValueError("Each audited claim needs a support label and evidence note.")
    rag = [item for item in cases if item["inline_source_attribution"] is not None]
    unsupported = sum(not claim["supported"] for claim in claims)
    return {"reviewed_answers": len(cases), "relevant_answers": sum(item["answer_relevant"] for item in cases),
            "audited_claims": len(claims), "unsupported_claims": unsupported,
            "unsupported_claim_rate": unsupported / len(claims) if claims else None,
            "inline_attributed_rag_answers": sum(item["inline_source_attribution"] for item in rag),
            "rag_answers": len(rag)}


async def evaluate_real_workflows(data: dict[str, Any], settings: Settings,
                                  selected_ids: set[str]) -> dict[str, Any]:
    """Run the unchanged LangGraph workflow with actual configured clients."""
    results = []
    for case in data["cases"]:
        if case["id"] not in selected_ids:
            continue
        model = RecordedModel(settings)
        analyzer = AnalyzerClient(settings)
        market = DexScreenerClient()
        started = time.perf_counter()
        try:
            graph = build_workflow(model=model, analyzer=analyzer, market=market,
                                   settings=settings, knowledge_retriever=KnowledgeRetriever())
            async with asyncio.timeout(settings.agent_request_timeout):
                state = await run_workflow(
                    graph, ChatRequest(walletAddress=EVAL_WALLET, message=case["question"]),
                    maximum_steps=settings.agent_max_graph_steps,
                )
            evidence = evaluate_workflow_evidence(state)
            results.append({"id": case["id"], "status": "completed",
                            "latency_ms": round((time.perf_counter()-started)*1000),
                            "selected_tools": state.get("tools_used", []),
                            "answer": _safe(state.get("answer")),
                            "model_responses": model.responses,
                            "evidence": evidence})
        except Exception as error:
            results.append({"id": case["id"], "status": "failed",
                            "latency_ms": round((time.perf_counter()-started)*1000),
                            "error_type": type(error).__name__, "error_code": getattr(error, "code", None),
                            "model_responses": model.responses})
        finally:
            await analyzer.aclose()
            await market.aclose()
            await model.aclose()
    return {"scope": "real model + existing LangGraph + configured local Analyzer, Chroma, and market clients",
            "attempted": len(results), "completed": sum(item["status"] == "completed" for item in results),
            "cases": results}


def report_header(data: dict[str, Any]) -> dict[str, Any]:
    return {"dataset_version": data["version"],
            "dataset_sha256": hashlib.sha256(DATASET.read_bytes()).hexdigest(),
            "generated_at_utc": datetime.now(timezone.utc).isoformat(),
            "wallet_reference": "<evaluation-wallet>",
            "case_count": len(data["cases"]), "groups": dict(Counter(item["group"] for item in data["cases"]))}


def main() -> None:
    parser = argparse.ArgumentParser(description="M6.4 opt-in RAG and real-model evaluation")
    parser.add_argument("--retrieval", action="store_true", help="Run real local BGE-M3 retrieval metrics")
    parser.add_argument("--real-selection", action="store_true", help="Make real model calls for first-decision tool selection")
    parser.add_argument("--real-workflows", action="store_true", help="Run selected full LangGraph workflows with live clients")
    parser.add_argument("--sequential-market-probe", action="store_true",
                        help="Opt-in real-model, real-market sequential tool probe")
    parser.add_argument("--case-ids", help="Comma-separated subset for real model calls")
    parser.add_argument("--analyzer-timeout", type=float,
                        help="Evaluation-only Analyzer timeout in seconds for --real-workflows")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    if not args.retrieval and not args.real_selection and not args.real_workflows and not args.sequential_market_probe:
        parser.error("Choose an evaluation flag; no model calls are made by default.")
    if args.real_workflows and not args.case_ids:
        parser.error("--real-workflows requires explicit --case-ids to bound live execution.")
    data = load_dataset()
    result = report_header(data)
    if args.retrieval:
        result["retrieval"] = asyncio.run(evaluate_retrieval(data))
    if args.real_selection:
        selected = set(args.case_ids.split(",")) if args.case_ids else None
        result["real_model_selection"] = asyncio.run(evaluate_real_selection(data, Settings(), selected))
    if args.real_workflows:
        workflow_settings = Settings(analyzer_timeout=args.analyzer_timeout) if args.analyzer_timeout else Settings()
        result["real_workflows"] = asyncio.run(evaluate_real_workflows(
            data, workflow_settings, set(args.case_ids.split(","))))
    if args.sequential_market_probe:
        result["sequential_market_probe"] = asyncio.run(evaluate_real_workflows(
            {"cases": [SEQUENTIAL_MARKET_PROBE]}, Settings(), {SEQUENTIAL_MARKET_PROBE["id"]}))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps({"output": str(args.output), "case_count": result["case_count"],
                      "retrieval_macro": result.get("retrieval", {}).get("macro"),
                      "real_selection": {key: value for key, value in result.get("real_model_selection", {}).items()
                                         if key in {"attempted", "completed", "exact_tool_set_accuracy", "argument_accuracy"}},
                      "real_workflows": {key: value for key, value in result.get("real_workflows", {}).items()
                                         if key in {"attempted", "completed"}},
                      "sequential_market_probe": {key: value for key, value in result.get("sequential_market_probe", {}).items()
                                                  if key in {"attempted", "completed"}}},
                     ensure_ascii=False))


if __name__ == "__main__":
    main()

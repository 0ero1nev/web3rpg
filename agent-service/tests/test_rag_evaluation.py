import json

import pytest

from app.evaluation.rag import (ANSWER_REVIEW, EVAL_WALLET, _safe, evaluate_workflow_evidence, load_dataset,
                                relevant_chunk_ids, retrieval_metrics,
                                summarize_answer_review, tool_selection_scores, validate_recorded_call)
from app.graph.state import ToolCall


def test_versioned_dataset_is_complete_and_has_explicit_ground_truth():
    data = load_dataset()
    assert data["version"] == "1.0.0" and len(data["cases"]) == 40
    assert {item["group"] for item in data["cases"]} == {
        "persona", "trading_methodology", "solana", "project", "wallet",
        "combined", "token_price", "unrelated"}
    ids = {item["id"] for item in data["cases"]}
    assert len(ids) == 40
    assert all(item["expected_sources"] for item in data["cases"]
               if item["group"] in {"persona", "trading_methodology", "solana", "project", "combined"})
    assert all(not item["expected_sources"] for item in data["cases"]
               if item["group"] in {"wallet", "token_price", "unrelated"})


def test_dataset_rejects_duplicate_or_missing_ground_truth(tmp_path):
    data = load_dataset()
    data["cases"][1]["id"] = data["cases"][0]["id"]
    path = tmp_path / "bad.json"
    path.write_text(json.dumps(data))
    with pytest.raises(ValueError, match="duplicate"):
        load_dataset(path)


def test_retrieval_metric_formulas_and_explicit_section_matching():
    rows = {"ids": ["a", "b", "c"], "metadatas": [
        {"document_id": "personas", "section": "Persona / Newton"},
        {"document_id": "personas", "section": "Persona / Midas"},
        {"document_id": "trading", "section": "FIFO"},
    ]}
    truth = relevant_chunk_ids(rows, [{"document_id": "personas", "section_contains": "Newton"},
                                     {"document_id": "personas", "section_contains": "Midas"}])
    assert truth == {"a", "b"}
    assert retrieval_metrics(["c", "a", "b"], truth, 1) == {
        "hit_rate": 0, "recall": 0, "precision": 0, "mrr": 0}
    assert retrieval_metrics(["c", "a", "b"], truth, 3) == {
        "hit_rate": 1, "recall": 1, "precision": 2/3, "mrr": 0.5}
    with pytest.raises(ValueError):
        retrieval_metrics(["a"], set(), 5)


def test_tool_accuracy_and_argument_validation_without_model_call():
    assert tool_selection_scores(["search_knowledge", "analyze_wallet"], ["analyze_wallet"])["recall"] == 0.5
    assert tool_selection_scores([], [])["exact_match"] is True
    good = ToolCall("ok", "search_knowledge", {"query": "FIFO", "category": None, "top_k": 5})
    bad = ToolCall("bad", "get_token_price", {"token_address": "invalid"})
    case = {"question": "What is FIFO?", "expected_categories": ["trading_methodology"]}
    valid = validate_recorded_call(good, case)
    assert valid["valid"] is True and valid["intent_aligned"] is False
    assert valid["intent_issues"] == ["CATEGORY_MISMATCH"]
    assert validate_recorded_call(bad, case)["valid"] is False
    aligned = ToolCall("aligned", "search_knowledge",
                       {"query": "FIFO", "category": "trading_methodology", "top_k": 5})
    assert validate_recorded_call(aligned, case)["intent_aligned"] is True


def test_saved_evidence_redacts_evaluation_wallet():
    assert _safe({"wallet": EVAL_WALLET, "api_key": "secret", "answer": "yes"}) == {
        "wallet": "<evaluation-wallet>", "answer": "yes"}
    assert _safe("So11111111111111111111111111111111111111112") == "So11111111111111111111111111111111111111112"


def test_answer_evidence_checks_call_ids_and_server_sources():
    hit = {"chunk_id": "ck_1", "source": "knowledge/personas.md", "section": "Midas",
           "content": "Open profitable position", "category": "persona", "document_id": "personas", "score": 0.5}
    state = {"knowledge_sources": [hit], "model_messages": [
        {"type": "function_call", "call_id": "r1", "name": "search_knowledge"},
        {"type": "function_call_output", "call_id": "r1", "output": json.dumps({"results": [hit]})},
    ]}
    check = evaluate_workflow_evidence(state)
    assert check["call_id_association_valid"] is True
    assert check["source_attribution_valid"] is True
    assert check["unsupported_claim_rate"] is None
    state["knowledge_sources"] = [{**hit, "source": "invented.md"}]
    assert evaluate_workflow_evidence(state)["source_attribution_valid"] is False
    state["model_messages"].pop()
    assert evaluate_workflow_evidence(state)["call_id_association_valid"] is False


def test_sequential_market_evidence_preserves_arguments_and_call_ids():
    mint = "So11111111111111111111111111111111111111112"
    state = {"model_messages": [
        {"type": "function_call", "call_id": "info", "name": "get_token_info",
         "arguments": json.dumps({"token_address": mint})},
        {"type": "function_call_output", "call_id": "info", "output": json.dumps({
            "available": True, "tokenAddress": mint, "symbol": "SOL", "name": "Wrapped SOL"})},
        {"type": "function_call", "call_id": "price", "name": "get_token_price",
         "arguments": json.dumps({"token_address": mint})},
        {"type": "function_call_output", "call_id": "price", "output": json.dumps({
            "available": True, "priceUsd": 1.23, "source": "provider", "observedAt": "now"})},
    ]}
    evidence = evaluate_workflow_evidence(state)
    assert evidence["call_id_association_valid"] is True
    info, price = evidence["tool_outputs"]
    assert info["name"] == "get_token_info" and info["token_name"] == "Wrapped SOL"
    assert price["name"] == "get_token_price" and price["price_usd"] == 1.23
    assert info["token_address"] == price["arguments"]["token_address"] == mint


def test_manual_answer_review_has_explicit_claim_labels():
    review = json.loads(ANSWER_REVIEW.read_text())
    workflows = {"cases": [{"id": item["id"], "status": "completed"} for item in review["cases"]]}
    summary = summarize_answer_review(review, workflows)
    assert summary == {"reviewed_answers": 8, "relevant_answers": 8,
                       "audited_claims": 26, "unsupported_claims": 2,
                       "unsupported_claim_rate": 2 / 26,
                       "inline_attributed_rag_answers": 0, "rag_answers": 3}
    review["cases"][0]["claims"][0]["evidence"] = ""
    with pytest.raises(ValueError):
        summarize_answer_review(review, workflows)


@pytest.mark.skipif(__import__("os").getenv("RUN_LIVE_RAG_EVAL") != "1", reason="requires local BGE-M3 index")
@pytest.mark.asyncio
async def test_retrieval_metrics_use_existing_index():
    from app.evaluation.rag import evaluate_retrieval
    result = await evaluate_retrieval(load_dataset())
    assert result["case_count"] == 27
    assert result["collection_chunks_before"] == result["collection_chunks_after"] == 79

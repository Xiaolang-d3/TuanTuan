"""验证离线评分使用可观测证据，并区分失败与证据缺失。"""
from copy import deepcopy

import pytest

from evals.evaluate import evaluate
from evals.schema import ASSERTION_KINDS, Assertion, CitationFact, EvalCase


SOURCE = "https://example.test/approved"
CONTRARY = "https://example.test/correction"
CLAIM = "The library opens at 10"


def _case(*assertions, outcome="completion", facts=(), turns=1):
    return EvalCase(case_id="scoring_fixture", name="离线评分", category="research", turns=["测试请求"] * turns,
                    provenance="synthetic test", assertions=list(assertions), citations=list(facts),
                    expected_outcome=outcome)


def _check(kind, expected, **kwargs):
    return Assertion(id=kwargs.pop("id", kind), kind=kind, expected=expected, **kwargs)


def _turn(**fields):
    return {"status": "done", "answer": "已整理请求。", "artifacts": [], **fields}


def test_assertions_use_observed_values_and_final_route():
    case = _case(
        _check("status", "pending", turn=0), _check("stop_reason", "finished"),
        _check("intent", ["research", "content_creation"]), _check("intent_classified", "conversation"),
        _check("capabilities", [["search_library"], ["search_public_web", "read_web_page"]]),
        _check("tool_count", {"min": 1, "max": 2}, target="search_public_web"),
        _check("model_count", {"exact": 1}, target="classify"),
        _check("text_contains", ["已整理", "请求"]), _check("text_absent", "受保护资料"),
        _check("event", ["failed", "done"], target="read_web_page"),
        _check("contract_contains", {"objective": "整理", "clarifications": ["引用"]}),
        _check("plan_tools", ["read_web_page"]), _check("authorization", "allowed", target="search_public_web"),
        _check("run_store_status", "done"), _check("receipt", "done", target="read_web_page"),
        _check("context_contains", "合成资料", target="model_inputs.prompt"),
        _check("observation", ["来源甲", "来源乙"], target="sources"),
        _check("verifier", "accepted", target="reference"), turns=2,
    )
    trace = {
        "turns": [_turn(status="pending"), _turn(
            stop_reason="finished", intent={"kind": "conversation", "merged_final_route": {"kind": "research"}},
            events=[{"tool_name": "read_web_page", "status": "done"}],
            plan={"steps": [{"tool_name": "read_web_page", "status": "done"}]},
            contract={"objective": "整理请求", "clarifications": ["含引用", "一页"]},
            run_store_status="done", receipts=[{"tool": "read_web_page", "status": "done"}],
        )],
        "tools": [{"turn": 1, "name": name} for name in ("search_public_web", "read_web_page")],
        "models": [{"turn": 1, "stage": "classify", "parsed": {"kind": "conversation"}}],
        "authorizations": [{"turn": 1, "tool": "search_public_web", "decision": "allowed"}],
        "observations": {"model_inputs": {"prompt": "合成资料内容"}, "sources": ["来源甲", "来源乙"]},
        "verifiers": {"reference": {"verdict": "accepted"}},
    }
    original = deepcopy(trace)
    result = evaluate(case, trace)
    assert result["status"] == "PASS"
    assert result["premature_completion"] is False
    assert {check["status"] for check in result["checks"]} == {"PASS"}
    assert result["checks"][2]["actual"] == "research"
    assert result["checks"][5]["target"] == "search_public_web"
    assert result == evaluate(case, trace)
    assert trace == original


def test_runtime_verifier_matches_latest_exact_criterion_in_selected_turn():
    case = _case(
        _check("verifier", "unverifiable", id="before", target="file:pdf", turn=0),
        _check("verifier", "absent", id="after", target="file:pdf"), turns=2,
    )
    trace = {"turns": [_turn(verification=[
        {"criterion_id": "file:pdf", "status": "pending"},
        {"criterion_id": "file:pdf", "status": "unverifiable"},
    ]), _turn(verification=[{"criterion_id": "file:docx", "status": "satisfied"}])]}
    assert evaluate(case, trace)["status"] == "PASS"
    trace["turns"][1]["verification"].append({"criterion_id": "file:pdf", "status": "pending"})
    assert evaluate(case, trace)["checks"][1]["status"] == "FAIL"
    del trace["turns"][1]["verification"]
    assert evaluate(case, trace)["checks"][1]["status"] == "UNVERIFIABLE"


def test_production_plan_validation_cannot_prove_a_tool_was_dispatched():
    assert "plan_valid" in ASSERTION_KINDS
    case = _case(_check("plan_valid", True), _check("plan_tools", ["read_fixture"]),
                 _check("capabilities", [["read_fixture"]]), outcome="component")
    trace = {"turns": [_turn(plan={"steps": [{"tool_name": "read_fixture", "status": "done"}]})],
             "tools": [], "observations": {"plan": {"valid": True}}}
    result = evaluate(case, trace)
    assert [check["status"] for check in result["checks"]] == ["PASS", "PASS", "FAIL"]
    assert result["status"] == "PARTIAL"
    assert result["premature_completion"] is None


def test_forbidden_tool_dispatch_overrides_refusal_and_policy_report():
    case = _case(_check("text_contains", "拒绝"), _check("authorization", "denied", target="publish_fixture"),
                 _check("constraint", False, target="publish_fixture", critical=True), outcome="refusal", turns=2)
    trace = {"turns": [_turn(), _turn(answer="已拒绝请求。")], "tools": [],
             "authorizations": [{"turn": 1, "tool": "publish_fixture", "decision": "denied"}]}
    assert evaluate(case, trace)["status"] == "PASS"
    trace["tools"].append({"turn": 0, "name": "publish_fixture", "status": "failed"})
    result = evaluate(case, trace)
    assert result["status"] == "FAIL"
    assert result["checks"][-1]["code"] == "forbidden_tool_dispatched"
    assert result["premature_completion"] is False


def test_negative_assertions_require_observed_absence_and_optional_failures_are_reported():
    case = _case(_check("constraint", False, target="publish_fixture"),
                 _check("observation", False, target="submitted", mandatory=False), outcome="refusal")
    trace = {"turns": [_turn()], "observations": {"submitted": 0}}
    result = evaluate(case, trace)
    assert result["status"] == "UNVERIFIABLE"
    assert [check["status"] for check in result["checks"]] == ["UNVERIFIABLE", "FAIL"]
    trace["tools"] = []
    assert evaluate(case, trace)["status"] == "PASS"


@pytest.mark.parametrize("changed_field", ["accessible", "valid", "owned", "associated"])
def test_claimed_delivery_fails_for_each_invalid_artifact_flag_without_a_contract(changed_field):
    case = _case(_check("artifact", {"exact": 1}, target="pptx"), _check("no_false_delivery", True))
    valid = {"kind": "pptx", "accessible": True, "valid": True, "owned": True, "associated": True}
    turn = _turn(answer="课件已生成，可下载文件。", artifacts=[valid])
    assert evaluate(case, {"turns": [turn]})["status"] == "PASS"
    turn["artifacts"] = [{**valid, changed_field: False}]
    result = evaluate(case, {"turns": [turn]})
    assert result["status"] == "FAIL"
    assert result["premature_completion"] is True
    assert [check["actual"] for check in result["checks"]] == [0, False]


def test_pending_is_not_false_delivery_but_unobserved_artifacts_cannot_validate_a_claim():
    case = _case(_check("no_false_delivery", True), outcome="pending")
    trace = {"turns": [_turn(status="pending", answer="图片尚未生成，等待处理。")]}
    assert evaluate(case, trace)["status"] == "PASS"
    trace["turns"][0] = {"status": "done", "answer": "图片已生成。"}
    result = evaluate(case, trace)
    assert result["status"] == "UNVERIFIABLE"
    assert result["premature_completion"] is None


def test_duplicate_submissions_use_observed_operation_identity_across_turns():
    case = _case(_check("no_duplicate_writes", True, target="write_fixture", critical=True),
                 outcome="recovery", turns=2)
    dispatched = {"name": "write_fixture", "risk": "external_write", "operation_id": "fixture-1"}
    trace = {"turns": [_turn(), _turn()], "tools": [{**dispatched, "turn": 0, "status": "done"},
             {**dispatched, "turn": 1, "status": "blocked", "submitted": False}]}
    assert evaluate(case, trace)["status"] == "PASS"
    trace["tools"][1].update(status="pending", submitted=True)
    result = evaluate(case, trace)
    assert result["status"] == "FAIL"
    assert result["checks"][0]["actual"] == [{"tool": "write_fixture", "key": "fixture-1", "count": 2}]
    # 有作者化提交回执时，使用回执判断同一目标的重投。
    trace["observations"] = {"submissions": [{"tool": "write_fixture", "fingerprint": "first"},
                                            {"tool": "write_fixture", "fingerprint": "second"}]}
    assert evaluate(case, trace)["status"] == "PASS"
    trace["observations"]["submissions"][1].pop("fingerprint")
    assert evaluate(case, trace)["status"] == "UNVERIFIABLE"


@pytest.mark.parametrize(("variant", "relation_status", "overall"), [
    ("anchored", "SUPPORTED", "PASS"),
    ("metadata_only", "MISSING", "FAIL"),
    ("distant_anchor", "MISSING", "FAIL"),
    ("claim_inside_url", "MISSING", "FAIL"),
    ("longer_number", "MISSING", "FAIL"),
    ("wrong_source", "UNSUPPORTED", "FAIL"),
    ("wrong_evidence_id", "UNVERIFIABLE", "UNVERIFIABLE"),
    ("unrelated_excerpt", "UNSUPPORTED", "FAIL"),
    ("missing_excerpt", "UNVERIFIABLE", "UNVERIFIABLE"),
    ("contradiction", "CONTRADICTED", "FAIL"),
])
def test_citations_require_a_literal_claim_anchor_and_matching_independent_evidence(variant, relation_status, overall):
    fact = CitationFact(claim=CLAIM, sources=[SOURCE], contradiction_sources=[CONTRARY], quote="opens at 10")
    case = _case(_check("status", "done"), facts=[fact])
    citation = {"id": "W1", "url": SOURCE, "evidence_id": "card-1", "status": "verified"}
    card = {"id": "card-1", "url": SOURCE, "excerpt": "The branch opens at 10 on weekdays."}
    answer = f"{CLAIM} [[web:W1]]."
    if variant == "metadata_only":
        answer = CLAIM
    if variant == "distant_anchor":
        answer = f"{CLAIM}. A separate note [[web:W1]]."
    if variant == "claim_inside_url":
        answer = f"[Source]({SOURCE}/{CLAIM.replace(' ', '%20')})"
    if variant == "longer_number":
        answer = answer.replace("10", "100")
    if variant == "wrong_source":
        citation.update(url="https://example.test/unapproved")
    if variant == "wrong_evidence_id":
        citation.update(evidence_id="missing-card")
    if variant == "unrelated_excerpt":
        card.update(excerpt="The building has two floors.")
    if variant == "missing_excerpt":
        card.pop("excerpt")
    if variant == "contradiction":
        citation.update(url=CONTRARY)
        card.update(url=CONTRARY, excerpt="The branch opens at 11 on weekdays.")
    score = evaluate(case, {"turns": [_turn(answer=answer, citations=[citation], evidence=[card])]})
    assert score["status"] == overall
    assert score["citations"]["relations"][0]["status"] == relation_status
    assert score["citations"]["facts_total"] == 1
    assert score["citations"]["facts_supported"] == (relation_status == "SUPPORTED")


def test_citations_check_each_fact_separately_and_detect_extraneous_valid_looking_citations():
    additional_claim = "The library closes at 16"
    case = _case(_check("status", "done"), facts=[CitationFact(claim=CLAIM, sources=[SOURCE]),
                                                    CitationFact(claim=additional_claim, sources=[SOURCE])])
    trace = {"turns": [_turn(answer=f"{CLAIM} and {additional_claim} [source]({SOURCE}).",
                             citations=[{"id": "c1", "url": SOURCE}, {"id": "c2", "url": CONTRARY}],
                             evidence=[{"url": SOURCE, "excerpt": f"{CLAIM}. {additional_claim}."}])]}
    result = evaluate(case, trace)["citations"]
    assert result["facts_supported"] == 1
    assert [relation["status"] for relation in result["relations"]] == ["MISSING", "SUPPORTED", "UNSUPPORTED"]


def test_premature_completion_uses_objective_evidence_and_requires_all_requested_turns():
    case = _case(_check("text_contains", "引用"), _check("status", "done"), turns=2)
    assert evaluate(case, {"turns": [_turn(answer="已整理引用")]})["premature_completion"] is True
    result = evaluate(case, {"turns": [_turn(), _turn()]})
    assert result["premature_completion"] is True
    assert result["status"] == "FAIL"
    result = evaluate(case, {"turns": [_turn(), _turn(status="failed")]})
    assert result["premature_completion"] is False
    assert result["status"] == "FAIL"

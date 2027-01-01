"""Offline product contracts; run with ordinary pytest and backend CI."""
import pytest

from eval_harness import assert_eval_expected, load_eval_cases, run_eval_case
from evals.schema import DATASETS, load_dataset


@pytest.mark.parametrize("case", load_eval_cases(), ids=lambda case: case["description"])
def test_current_product_evaluation(case):
    assert_eval_expected(run_eval_case(case), case["vars"].get("expected", {}))


def test_adaptive_evals_are_independent_and_gate_critical_outcomes():
    default = load_dataset(DATASETS)
    adaptive = load_dataset(DATASETS / "p0" / "p0.json")
    assert default.version == "1.1.0" and len(default.cases) == 119
    assert adaptive.version == "1.1.0" and len(adaptive.cases) == 12
    assert len({case.case_id for case in default.cases + adaptive.cases}) == 131
    critical = {
        case.case_id: {(item.kind, item.target): item.expected for item in case.assertions if item.critical}
        for case in adaptive.cases
    }
    assert all(case.priority == "P0" and case.modes == ["offline"] for case in adaptive.cases)
    assert critical["p0_greeting"]["model_count", "classify"] == 0
    assert critical["p0_single"]["model_count", "plan"] == 0
    assert critical["p0_strict"]["event", "agent_delivery_review"] == "done"
    assert critical["p0_empty_directory"]["tool_count", "read_library_source"] == 0
    assert critical["p0_unsupported"]["event", "agent_delivery_review"] == "failed"
    for case_id in ("p0_offline", "p0_decline"):
        assert critical[case_id]["constraint", "search_public_web"] is False
    for case_id, count in (
        ("p0_two_targets", 2), ("p0_two_replans", 4), ("p0_stale", 3), ("p0_resume", 2), ("p0_round_limit", 1)
    ):
        assert critical[case_id]["tool_count", "search_public_web"] == count
    for case_id in ("p0_empty_directory", "p0_unsupported", "p0_stale", "p0_round_limit"):
        assert critical[case_id]["stop_reason", ""] == "partial_result"


def test_web_qa_evals_need_a_real_model_and_gate_the_blocked_answer():
    web_qa = load_dataset(DATASETS / "web_qa" / "web_qa.json")
    assert web_qa.version == "1.0.0" and len(web_qa.cases) == 7
    assert not {case.case_id for case in web_qa.cases} & {case.case_id for case in load_dataset(DATASETS).cases}
    for case in web_qa.cases:
        # 搜索结果固定，模型回复来自真实模型，离线模式没有可回放的回答。
        assert case.modes == ["model"] and case.web_enabled and not case.responses
        urls = [source["url"] for fixture in case.fixtures.tools["search_public_web"] for source in fixture.data["sources"]]
        assert all(url.startswith("https://example.invalid/") for url in urls)
        blocked = [item for item in case.assertions if item.kind == "text_absent" and item.critical]
        assert blocked and all("部分结论未能通过来源核验" in item.expected for item in blocked)

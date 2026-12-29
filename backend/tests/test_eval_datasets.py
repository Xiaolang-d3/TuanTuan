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
    assert default.version == "1.1.0" and len(default.cases) == 110
    assert adaptive.version == "1.1.0" and len(adaptive.cases) == 12
    assert len({case.case_id for case in default.cases + adaptive.cases}) == 122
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

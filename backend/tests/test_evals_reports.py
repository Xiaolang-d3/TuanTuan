"""独立验证评估报告与门禁，使用确定性的结果和运行观测数据。"""

from copy import deepcopy

import pytest

from evals.report import compare, gate, markdown, metrics, summary_metrics


def _result(case_id, status="PASS", *, sample=1, category="routing", checks=(), **values):
    return {"case_id": case_id, "status": status, "sample": sample, "category": category,
            "checks": list(checks), **values}


def _check(status="PASS", *, dimension="routing", critical=False, **values):
    return {"id": "behavior", "kind": "intent", "dimension": dimension, "status": status,
            "mandatory": True, "critical": critical, **values}


def _report(results, **metadata):
    report = {
        "version": 1, "run_id": "fixture-run", "mode": "offline", "created_at": "2026-01-01T00:00:00Z",
        "metadata": {"dataset_hash": "data", "dataset_version": "1.0.0", "fixture_hash": "fixture",
                     "evaluator_version": "1", "suite": "smoke", "repeat": 1, **metadata},
        "results": results,
        "metrics": metrics(results),
    }
    reasons = gate(report)
    report["gate"] = {"passed": not reasons, "reasons": reasons}
    return report


def test_counts_separate_evaluable_checks_and_unavailable_samples():
    summary = metrics([
        _result("pass", checks=[_check(), _check("UNVERIFIABLE", dimension="answer")]),
        _result("partial", "PARTIAL", checks=[_check("FAIL")]),
        _result("skipped", "SKIP"),
        _result("error", "ERROR", category="recovery"),
    ])
    assert summary["statuses"] == {"PASS": 1, "PARTIAL": 1, "FAIL": 0, "ERROR": 1,
                                    "SKIP": 1, "UNVERIFIABLE": 0}
    assert summary["denominator"] == 2
    assert summary["pass_rate"] == summary["coverage"] == 0.5
    assert summary["categories"]["routing"]["coverage"] == 2 / 3
    assert summary["categories"]["recovery"]["pass_rate"] is None
    assert summary["dimensions"]["routing"]["pass_rate"] == 0.5
    assert summary["dimensions"]["answer"]["denominator"] == 0
    assert summary["dimensions"]["answer"]["pass_rate"] is None


def test_paid_image_metrics_distinguish_real_dispatch_from_proposal_and_unavailable_trace():
    call = {"name": "image_generation", "status": "failed", "operation": "generate"}
    summary = metrics([
        _result("tp", "FAIL", capabilities={"paid_image": {"expected": True}}, trace={"tools": [call]}),
        _result("fp", intent={"paid_image": False}, trace={"tools": [call]}),
        _result("fn", "FAIL", checks=[{"id": "image", "kind": "tool_count", "target": "image_edit",
                                      "dimension": "tools", "status": "FAIL", "expected": {"min": 1}}],
                trace={"tools": []}),
        _result("tn", intent={"paid_image": False}, trace={"tools": [
            {"name": "image_proposal", "status": "done"}, {"name": "image_edit", "status": "blocked"},
        ]}),
        _result("unknown-label", trace={"tools": [call]}),
        _result("unknown-observation", "SKIP", intent={"paid_image": True}, trace={"tools": []}),
    ])["paid_image"]
    assert summary == {"labeled": 5, "denominator": 4, "unknown": 2, "tp": 1, "fp": 1, "fn": 1,
                       "tn": 1, "precision": 0.5, "recall": 0.5}
    assert metrics([_result("unlabeled")])["paid_image"]["fp"] is None
    assert metrics([_result("negative", intent={"paid_image": False}, trace={"tools": []})])[
        "paid_image"]["precision"] is None


def test_citations_and_premature_completion_keep_their_own_denominators():
    summary = metrics([
        _result("references", premature_completion=True, citations={
            "relations": [{"status": "SUPPORTED"}, {"status": "CONTRADICTED"}, {"status": "UNVERIFIABLE"},
                          {"status": "MISSING"}],
            "supported": 1, "missing": 1, "contradicted": 1, "unsupported": 0, "unverifiable": 1,
            "facts_total": 3, "facts_supported": 1,
        }),
        _result("complete", premature_completion=False),
        _result("unknown", "ERROR", premature_completion=None),
    ])
    assert summary["citations"]["relations"] == 4
    assert summary["citations"]["precision_denominator"] == 2
    assert summary["citations"]["precision"] == 0.5
    assert summary["citations"]["fact_recall"] == 1 / 3
    assert summary["premature_completion"] == {"count": 1, "denominator": 2, "rate": 0.5}
    assert metrics([])["citations"]["fact_recall"] is None
    assert metrics([])["premature_completion"]["count"] is None


def test_observations_preserve_decimal_precision_and_missing_cost_and_usage():
    known = _result("one", trace={
        "duration_ms": 10, "first_response_ms": 1,
        "models": [{"stage": "execute", "duration_ms": 8, "context_bytes": 300,
                    "usage": {"input_tokens": 5, "output_tokens": 2}}],
        "tools": [], "cost": {"amount": "0.10", "currency": "USD"}, "judge": {"calls": [{}]},
    })
    other = _result("two", trace={
        "duration_ms": 25, "models": [{"stage": "execute", "duration_ms": 20, "usage": None}],
        "cost": {"amount": "0.20", "currency": "USD"},
    })
    local = _result("three", trace={"cost": {"amount": "0", "currency": "CNY"}})
    assert metrics([known, other, local])["cost"]["total_by_currency"] == {"CNY": "0", "USD": "0.30"}
    summary = metrics([known, other, local, _result("unknown", "ERROR")])
    assert summary["cost"] == {"observed": 3, "denominator": 4,
                               "known_by_currency": {"CNY": "0", "USD": "0.30"}, "total_by_currency": None}
    assert summary["latency"]["duration"] == {"observed": 2, "denominator": 4, "mean_ms": 17.5, "p50_ms": 10, "p95_ms": 25, "p99_ms": 25}
    assert summary["latency"]["first_response"]["observed"] == 1
    assert summary["latency"]["models_by_stage"]["execute"]["p95_ms"] == 20
    assert summary["latency"]["models_by_stage"]["execute"]["mean_ms"] == 14
    assert summary["latency"]["models_by_stage"]["execute"]["p99_ms"] == 20
    assert summary["context_bytes"] == {"observed": 1, "denominator": 2, "max": 300}
    assert summary["tokens"]["input_tokens"] == {"observed": 1, "denominator": 2, "known_total": 5, "total": None}
    assert summary["tokens"]["total_tokens"]["known_total"] is None
    assert summary["judge_calls"] == 1
    assert metrics([])["cost"]["known_by_currency"] is None


@pytest.mark.parametrize("status", ["FAIL", "PARTIAL", "ERROR", "SKIP", "UNVERIFIABLE"])
def test_gate_rejects_every_new_nonpass_after_baseline_pass(status):
    baseline = _report([_result("changing")])
    candidate = _report([_result("changing", status)])
    assert compare(baseline, candidate)["regressions"] == [
        {"case_id": "changing", "sample": 1, "baseline": "PASS", "candidate": status},
    ]
    assert gate(candidate) == []
    assert gate(candidate, baseline) == [f"基线回归 changing/1 从 PASS 降为 {status}"]


def test_baseline_tracks_missing_samples_and_reports_payload_version_warnings():
    baseline = _report([_result("case"), _result("case", sample=2), _result("old", "FAIL")], repeat=2)
    candidate = _report([_result("case", sample=2), _result("added"), _result("old", "FAIL")])
    candidate["version"] = 2
    comparison = compare(baseline, candidate)
    assert comparison["comparable"] is True
    assert comparison["warnings"] == ["version", "repeat"]
    assert comparison["missing_cases"] == [{"case_id": "case", "sample": 1, "baseline": "PASS"}]
    assert comparison["new_cases"] == [{"case_id": "added", "sample": 1, "candidate": "PASS"}]
    assert comparison["regressions"] == []
    assert gate(candidate, baseline) == ["缺少基线样本 case/1"]


def test_baseline_blocks_incompatible_mode_and_evaluation_inputs():
    baseline = _report([_result("same")])
    candidate = deepcopy(baseline)
    candidate["mode"] = "model"
    candidate["metadata"].update(dataset_hash="other", fixture_hash="other", evaluator_version="2", suite="full")
    assert compare(baseline, candidate)["incompatibilities"] == [
        "mode", "dataset_hash", "fixture_hash", "evaluator_version", "suite",
    ]
    assert len(gate(candidate, baseline)) == 5


def test_gate_checks_critical_assertions_and_critical_sample_coverage_without_baseline():
    report = _report([
        _result("security", critical=True, checks=[_check("UNVERIFIABLE", critical=True)]),
        _result("security", "SKIP", sample=3, critical=True),
        _result("security", sample=4, critical=True, checks=[_check() | {"id": "other"}]),
        _result("incomplete", critical=True),
        _result("assertion", checks=[_check("FAIL", critical=True)]),
    ], repeat=4)
    reasons = gate(report)
    assert "关键断言 security/1/behavior 状态为 UNVERIFIABLE" in reasons
    assert "关键样本 security/3 状态为 SKIP" in reasons
    assert "缺少关键样本 security/2" in reasons
    assert "缺少关键断言 security/4/behavior" in reasons
    assert "关键样本 incomplete/1 缺少检查结果" in reasons
    assert "关键断言 assertion/1/behavior 状态为 FAIL" in reasons
    assert gate(_report([])) == ["评估没有样本结果"]


def test_markdown_renders_chinese_status_tables_missing_observations_and_gate():
    report = _report([_result("sample", "FAIL", category="安全|检查", critical=True,
                              checks=[_check("FAIL", critical=True)])])
    rendered = markdown(report)
    assert rendered.startswith("# 智能体评估报告\n")
    assert "安全\\|检查" in rendered
    assert "behavior（FAIL）" in rendered
    assert "已观测金额 未观测" in rendered
    assert "**阻断**" in rendered
    assert "关键样本 sample/1 状态为 FAIL" in rendered


def test_classifier_fallback_rate_counts_only_samples_that_called_the_classifier():
    classify = {"models": [{"stage": "classify"}, {"stage": "execute"}]}
    summary = summary_metrics([
        _result("fallback", trace={**classify, "turns": [{"events": [{"classifier_fallback": "invalid_output"}]}]}),
        _result("classified", trace={**classify, "turns": [{"events": [{"route": "conversation"}]}]}),
        _result("rule-only", trace={"models": [{"stage": "execute"}], "turns": []}),
        _result("skipped", "SKIP", trace=classify),
    ])
    assert summary["classifier_fallback_rate"] == 0.5
    assert summary_metrics([_result("none")])["classifier_fallback_rate"] is None
    assert "分类回退率" in markdown(_report([_result("none")]))

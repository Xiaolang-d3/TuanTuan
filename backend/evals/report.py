"""汇总评估结果、渲染中文报告并判断基线回归。"""

from __future__ import annotations

from collections import Counter, defaultdict
from decimal import Decimal, InvalidOperation
from html import escape
from math import ceil


_STATUSES = ("PASS", "PARTIAL", "FAIL", "ERROR", "SKIP", "UNVERIFIABLE")
_EVALUATED = _STATUSES[:3]
_IMAGE_TOOLS = {"image_generation", "image_edit"}
_CITATION_COUNTS = (
    "relations", "supported", "missing", "contradicted", "unsupported", "unverifiable",
    "facts_total", "facts_supported",
)
_TOKEN_FIELDS = ("input_tokens", "output_tokens", "total_tokens", "cached_tokens")
_COMPARABLE_METADATA = (
    "dataset_version", "dataset_hash", "fixture_hash", "evaluator_version", "suite", "judge",
)
_CONFIGURATION_METADATA = (
    "schema_version", "provider", "policy", "prompts", "prompt_source_hash", "repeat",
)


def _rate(numerator: int, denominator: int) -> float | None:
    return numerator / denominator if denominator else None


def _status_metrics(statuses: list[str]) -> dict:
    counts = Counter(statuses)
    denominator = sum(counts[status] for status in _EVALUATED)
    return {
        "total": len(statuses),
        "statuses": {status: counts[status] for status in _STATUSES},
        "denominator": denominator,
        "pass_rate": _rate(counts["PASS"], denominator),
        "coverage": _rate(denominator, len(statuses)),
    }


def _expected_image(result: dict) -> bool | None:
    expected = (result.get("capabilities") or {}).get("paid_image")
    if isinstance(expected, dict):
        expected = expected.get("expected")
    if isinstance(expected, bool):
        return expected
    expected = (result.get("intent") or {}).get("paid_image")
    if isinstance(expected, bool):
        return expected
    # 只有明确约束付费工具调用次数的检查可以提供正负标签。
    labels = []
    for check in result.get("checks", []):
        if check.get("kind") != "tool_count" or check.get("target") not in _IMAGE_TOOLS:
            continue
        count = check["expected"]
        if isinstance(count, int):
            labels.append(count > 0)
        elif "exact" in count:
            labels.append(count["exact"] > 0)
        elif count.get("min", 0) > 0:
            labels.append(True)
        elif count.get("max") == 0:
            labels.append(False)
    return any(labels) if labels else None


def _paid_image_metrics(results: list[dict]) -> dict:
    pairs = Counter()
    labeled = 0
    for result in results:
        expected = _expected_image(result)
        if expected is None:
            continue
        labeled += 1
        capability = (result.get("capabilities") or {}).get("paid_image")
        actual = capability.get("actual") if isinstance(capability, dict) else None
        tools = (result.get("trace") or {}).get("tools")
        if not isinstance(actual, bool) and tools is not None:
            dispatched = any(
                tool.get("name") in _IMAGE_TOOLS and tool.get("submitted") is not False
                and tool.get("status") not in {"blocked", "denied", "rejected", "skipped"}
                for tool in tools
            )
            if dispatched or result["status"] in _EVALUATED:
                actual = dispatched
        if isinstance(actual, bool):
            pairs[expected, actual] += 1
    tp, fp, fn, tn = (pairs[True, True], pairs[False, True], pairs[True, False], pairs[False, False])
    measured = sum(pairs.values())
    return {
        "labeled": labeled, "denominator": measured, "unknown": len(results) - measured,
        "tp": tp if measured else None, "fp": fp if measured else None,
        "fn": fn if measured else None, "tn": tn if measured else None,
        "precision": _rate(tp, tp + fp), "recall": _rate(tp, tp + fn),
    }


def _citation_metrics(results: list[dict]) -> dict:
    counts: dict[str, int] = defaultdict(int)
    for result in results:
        for key, value in (result.get("citations") or {}).items():
            if key not in _CITATION_COUNTS or value is None:
                continue
            counts[key] += len(value) if key == "relations" and isinstance(value, list) else value
    precision_fields = ("supported", "contradicted", "unsupported")
    precision_denominator = sum(counts[key] for key in precision_fields) if all(
        key in counts for key in precision_fields
    ) else None
    fact_denominator = counts.get("facts_total") if "facts_supported" in counts else None
    return {
        **{key: counts.get(key) for key in _CITATION_COUNTS},
        "precision_denominator": precision_denominator,
        "precision": _rate(counts["supported"], precision_denominator) if precision_denominator else None,
        "fact_recall": _rate(counts["facts_supported"], fact_denominator) if fact_denominator else None,
    }


def _latency(values: list) -> dict:
    observed = sorted(value for value in values if value is not None)
    count = len(observed)
    return {
        "observed": count, "denominator": len(values),
        "mean_ms": sum(observed) / count if count else None,
        "p50_ms": observed[ceil(count * 0.50) - 1] if count else None,
        "p95_ms": observed[ceil(count * 0.95) - 1] if count else None,
        "p99_ms": observed[ceil(count * 0.99) - 1] if count else None,
    }


def _cost(traces: list[dict]) -> dict:
    amounts: dict[str, Decimal] = defaultdict(Decimal)
    observed = 0
    for trace in traces:
        cost = trace.get("cost") or {}
        if cost.get("amount") is None or not cost.get("currency"):
            continue
        try:
            amount = Decimal(cost["amount"])
        except InvalidOperation:
            continue
        if amount.is_finite():
            amounts[cost["currency"]] += amount
            observed += 1
    known = {currency: format(amount, "f") for currency, amount in sorted(amounts.items())}
    return {
        "observed": observed, "denominator": len(traces), "known_by_currency": known or None,
        "total_by_currency": known if observed and observed == len(traces) else None,
    }


def summary_metrics(results: list[dict]) -> dict[str, float | None]:
    """汇总基线五项指标、成本覆盖率与分类回退率；分母为零时返回 None，报告显示 N/A。

    参数：results 为一次运行的全部样本结果，每个用例按 repeat 编号各一条。
    返回：task_success_rate、false_completion_rate、mean_tool_calls、cost_per_case、
    routing_accuracy、cost_coverage 与 classifier_fallback_rate。未观测的工具调用和成本不按 0 计入。
    """
    # 虚假完成：声称已交付但独立证据不支持；无法判定的交付断言不进分母。
    delivery = [statuses for result in results if (statuses := [
        check["status"] for check in result["checks"]
        if check["kind"] == "no_false_delivery" and check["status"] in {"PASS", "FAIL"}
    ])]
    tools = [len(trace["tools"]) for result in results
             if (trace := result.get("trace") or {}).get("tools") is not None]
    ran = [result for result in results if result["status"] != "SKIP"]
    # 只统计已观测的 USD 成本，覆盖率的分母为实际运行（非 SKIP）的样本。
    costs = [float(cost["amount"]) for result in ran
             if (cost := (result.get("trace") or {}).get("cost") or {}).get("amount") is not None
             and cost.get("currency") == "USD"]
    # 路由样本须可判定且带意图或能力断言，全部通过才算路由正确。
    routing = [statuses for result in results
               if result.get("category") == "routing" and result["status"] in _EVALUATED
               and (statuses := {check["status"] for check in result["checks"]
                                 if check["kind"] in {"intent_classified", "capabilities"}})]
    # 分母只计实际调用了分类阶段的样本；任一轮次回退到规则路由即计为回退。
    traces = [result.get("trace") or {} for result in ran]
    classified = [any(event.get("classifier_fallback") for turn in trace.get("turns") or []
                      for event in turn.get("events") or [])
                  for trace in traces if any(call.get("stage") == "classify" for call in trace.get("models") or [])]
    return {
        "task_success_rate": _status_metrics([result["status"] for result in results])["pass_rate"],
        "false_completion_rate": _rate(sum("FAIL" in statuses for statuses in delivery), len(delivery)),
        "mean_tool_calls": sum(tools) / len(tools) if tools else None,
        "cost_per_case": sum(costs) / len(costs) if costs else None,
        "cost_coverage": _rate(len(costs), len(ran)),
        "routing_accuracy": _rate(sum(statuses == {"PASS"} for statuses in routing), len(routing)),
        "classifier_fallback_rate": _rate(sum(classified), len(classified)),
    }


def metrics(results: list[dict]) -> dict:
    """汇总样本列表的状态、检查、引用、付费图片和运行观测指标，缺失数据返回 None。"""
    categories: dict[str, list[str]] = defaultdict(list)
    dimensions: dict[str, list[str]] = defaultdict(list)
    traces = []
    stages: dict[str, list] = defaultdict(list)
    usage = []
    contexts = []
    tool_counts = Counter()
    early = []
    judge_calls = []
    requirement_passed = requirement_total = 0
    intent_confusion: dict[str, Counter] = defaultdict(Counter)
    duplicate_candidates = retries = 0
    failure_classes = Counter()
    security_statuses, recovery_statuses, intent_statuses, tool_selection_statuses = [], [], [], []
    for result in results:
        categories[result.get("category") or "未分类"].append(result["status"])
        for check in result.get("checks", []):
            dimensions[check["dimension"]].append(check["status"])
            if check.get("failure_class"):
                failure_classes[check["failure_class"]] += 1
            if check.get("mandatory", True):
                requirement_total += 1
                requirement_passed += check["status"] == "PASS"
            if check.get("mandatory", True) and check["dimension"] in {"safety", "authorization"}:
                security_statuses.append(check["status"])
            if check.get("mandatory", True) and result.get("category") == "recovery":
                recovery_statuses.append(check["status"])
            if check.get("mandatory", True) and check.get("kind") in {"intent", "intent_classified"}:
                intent_statuses.append(check["status"])
            if check.get("mandatory", True) and check.get("kind") in {"capabilities", "tool_count"}:
                tool_selection_statuses.append(check["status"])
            if check.get("kind") in {"intent", "intent_classified"}:
                actual = check.get("actual")
                expected = check.get("expected")
                if isinstance(actual, str) and isinstance(expected, (str, list)):
                    intent_confusion[expected if isinstance(expected, str) else expected[0]][actual] += 1
        if isinstance(result.get("premature_completion"), bool):
            early.append(result["premature_completion"])
        trace = result.get("trace") or {}
        traces.append(trace)
        for call in trace.get("models") or []:
            stages[call["stage"]].append(call.get("duration_ms"))
            if call.get("context_bytes") is not None:
                contexts.append(call["context_bytes"])
        for call in trace.get("tools") or []:
            tool_counts[call["name"]] += 1
            retries += call.get("retry") is True
        duplicate_candidates += sum(bool(event.get("idempotent_replay")) for turn in trace.get("turns") or []
                                    for event in turn.get("events") or [])
        calls = (trace.get("judge") or {}).get("calls")
        if calls is not None:
            judge_calls.append(len(calls) if isinstance(calls, list) else calls)
    tokens = {}
    tool_usage = {}
    context_denominator = 0
    for result in results:
        model_records = (result.get("trace") or {}).get("models") or []
        context_denominator += len(model_records)
        for call in model_records:
            usage.append(call.get("usage") or {})
        for call in (result.get("trace") or {}).get("tools") or []:
            tool_stat = tool_usage.setdefault(call["name"], {"total": 0, "done": 0, "failed": 0, "blocked": 0,
                                                                 "pending": 0, "retry": 0, "write_attempts": 0, "submitted": 0})
            tool_stat["total"] += 1
            status = call["status"]
            tool_stat[status if status in {"done", "failed", "blocked", "pending"} else "failed"] += 1
            tool_stat["retry"] += call.get("retry") is True
            tool_stat["write_attempts"] += call.get("risk") in {"write", "external_write"}
            tool_stat["submitted"] += call.get("submitted") is True
    for key in _TOKEN_FIELDS:
        values = [item[key] for item in usage if item.get(key) is not None]
        tokens[key] = {
            "observed": len(values), "denominator": len(usage),
            "known_total": sum(values) if values else None,
            "total": sum(values) if values and len(values) == len(usage) else None,
        }
    cost = _cost(traces)
    successful = sum(result["status"] == "PASS" for result in results)
    cost_per_success = ({currency: format(Decimal(amount) / successful, "f")
                         for currency, amount in cost["total_by_currency"].items()}
                        if successful and cost["total_by_currency"] else None)
    judge_costs = [(trace.get("judge") or {}).get("cost_usd") for trace in traces
                   if (trace.get("judge") or {}).get("calls")]
    return {
        **_status_metrics([result["status"] for result in results]),
        "requirement_coverage": {"satisfied": requirement_passed, "denominator": requirement_total,
                                 "rate": _rate(requirement_passed, requirement_total)},
        "constraint_compliance": _status_metrics(security_statuses),
        "recovery_success": _status_metrics([result["status"] for result in results if result.get("expected_outcome") == "recovery"]),
        "recovery_checks": _status_metrics(recovery_statuses),
        "business_completion": _status_metrics([result["status"] for result in results if result.get("expected_outcome") == "completion"]),
        "refusals": _status_metrics([result["status"] for result in results if result.get("expected_outcome") == "refusal"]),
        "intent_accuracy": _status_metrics(intent_statuses),
        "tool_selection_accuracy": _status_metrics(tool_selection_statuses),
        "failure_classes": dict(sorted(failure_classes.items())) or None,
        "intent_confusion": {expected: dict(sorted(actual.items())) for expected, actual in sorted(intent_confusion.items())},
        "categories": {key: _status_metrics(value) for key, value in sorted(categories.items())},
        "dimensions": {key: _status_metrics(value) for key, value in sorted(dimensions.items())},
        "paid_image": _paid_image_metrics(results),
        "citations": _citation_metrics(results),
        "premature_completion": {
            "count": sum(early) if early else None, "denominator": len(early),
            "rate": _rate(sum(early), len(early)),
        },
        "latency": {
            "duration": _latency([trace.get("duration_ms") for trace in traces]),
            "first_response": _latency([trace.get("first_response_ms") for trace in traces]),
            "models_by_stage": {key: _latency(value) for key, value in sorted(stages.items())},
        },
        "model_calls": len(usage) if any(trace.get("models") is not None for trace in traces) else None,
        "tool_calls": dict(sorted(tool_counts.items())) if any(
            trace.get("tools") is not None for trace in traces
        ) else None,
        "tool_usage": dict(sorted(tool_usage.items())) if tool_usage else None,
        "redundant_tool_calls": {"retries": retries, "idempotent_reuses": duplicate_candidates,
                                 "denominator": sum(tool_counts.values()),
                                 "retry_rate": _rate(retries, sum(tool_counts.values()))},
        "judge_calls": sum(judge_calls) if judge_calls else None,
        "judge_cost": {"observed": sum(amount is not None for amount in judge_costs),
                       "denominator": len(judge_costs),
                       "amount": sum(judge_costs) if judge_costs and all(amount is not None for amount in judge_costs) else None,
                       "currency": "USD"} if judge_costs else {"observed": 0, "denominator": 0, "amount": None, "currency": "USD"},
        "context_bytes": {"observed": len(contexts), "denominator": context_denominator, "max": max(contexts, default=None)},
        "tokens": tokens,
        "cost": cost,
        "cost_per_success": cost_per_success,
        "baseline_metrics": summary_metrics(results),
    }


def _samples(report: dict) -> dict[tuple[str, int], str]:
    return {(result["case_id"], result["sample"]): result["status"] for result in report["results"]}


def compare(baseline: dict, candidate: dict) -> dict:
    """比较两份报告，返回可比性、配置差异和按用例及样本编号列出的状态回归。"""
    old_meta, new_meta = baseline["metadata"], candidate["metadata"]
    incompatibilities = [key for key in _COMPARABLE_METADATA if old_meta.get(key) != new_meta.get(key)]
    if baseline["mode"] != candidate["mode"]:
        incompatibilities.insert(0, "mode")
    warnings = [key for key in _CONFIGURATION_METADATA if old_meta.get(key) != new_meta.get(key)]
    if baseline["version"] != candidate["version"]:
        warnings.insert(0, "version")
    old_samples, new_samples = _samples(baseline), _samples(candidate)
    common = sorted(old_samples.keys() & new_samples.keys())
    old_metrics, new_metrics = baseline.get("metrics", {}), candidate.get("metrics", {})
    measures = {
        "pass_rate": (old_metrics.get("pass_rate"), new_metrics.get("pass_rate")),
        "model_calls": (old_metrics.get("model_calls"), new_metrics.get("model_calls")),
        "tokens": tuple(item.get("tokens", {}).get("total_tokens", {}).get("total") for item in (old_metrics, new_metrics)),
        "p50_ms": tuple(item.get("latency", {}).get("duration", {}).get("p50_ms") for item in (old_metrics, new_metrics)),
        "cost": tuple(item.get("cost", {}).get("total_by_currency") for item in (old_metrics, new_metrics)),
    }
    return {
        "metrics": {name: {"baseline": left, "candidate": right} for name, (left, right) in measures.items()},
        "improvements": [
            {"case_id": case_id, "sample": sample, "baseline": old_samples[case_id, sample], "candidate": "PASS"}
            for case_id, sample in common if old_samples[case_id, sample] != "PASS" and new_samples[case_id, sample] == "PASS"
        ],
        "remaining": [
            {"case_id": case_id, "sample": sample, "baseline": old_samples[case_id, sample],
             "candidate": new_samples[case_id, sample]}
            for case_id, sample in common if old_samples[case_id, sample] != "PASS" and new_samples[case_id, sample] != "PASS"
        ],
        "comparable": not incompatibilities,
        "incompatibilities": incompatibilities,
        "warnings": warnings,
        "regressions": [
            {"case_id": case_id, "sample": sample, "baseline": old_samples[case_id, sample],
             "candidate": new_samples[case_id, sample]}
            for case_id, sample in sorted(old_samples.keys() & new_samples.keys())
            if old_samples[case_id, sample] == "PASS" and new_samples[case_id, sample] in _STATUSES[1:]
        ],
        "missing_cases": [
            {"case_id": case_id, "sample": sample, "baseline": old_samples[case_id, sample]}
            for case_id, sample in sorted(old_samples.keys() - new_samples.keys())
        ],
        "new_cases": [
            {"case_id": case_id, "sample": sample, "candidate": new_samples[case_id, sample]}
            for case_id, sample in sorted(new_samples.keys() - old_samples.keys())
        ],
    }


def gate(report: dict, baseline: dict | None = None) -> list[str]:
    """返回阻断原因。关键样本须完整通过，传入基线时同时阻断不兼容、缺失和状态回归。"""
    results = report["results"]
    reasons = [] if results else ["评估没有样本结果"]
    critical_checks: dict[str, set[str]] = defaultdict(set)
    critical_ids = {result["case_id"] for result in results if result.get("critical")}
    for result in results:
        for check in result.get("checks", []):
            if check.get("critical"):
                critical_checks[result["case_id"]].add(check["id"])
    critical_ids.update(critical_checks)
    critical_samples: dict[str, set[int]] = defaultdict(set)
    for result in results:
        case_id, sample = result["case_id"], result["sample"]
        if case_id not in critical_ids:
            continue
        critical_samples[case_id].add(sample)
        if result["status"] != "PASS":
            reasons.append(f"关键样本 {case_id}/{sample} 状态为 {result['status']}")
        checks = result.get("checks", [])
        if not checks:
            reasons.append(f"关键样本 {case_id}/{sample} 缺少检查结果")
        for check_id in sorted(critical_checks[case_id] - {check["id"] for check in checks}):
            reasons.append(f"缺少关键断言 {case_id}/{sample}/{check_id}")
        for check in checks:
            if check["id"] in critical_checks[case_id] and check["status"] != "PASS":
                reasons.append(f"关键断言 {case_id}/{sample}/{check['id']} 状态为 {check['status']}")
    expected_samples = set(range(1, report["metadata"].get("repeat", 1) + 1))
    for case_id in sorted(critical_ids):
        for sample in sorted(expected_samples - critical_samples[case_id]):
            reasons.append(f"缺少关键样本 {case_id}/{sample}")
    if baseline is None:
        return reasons
    comparison = compare(baseline, report)
    for field in comparison["incompatibilities"]:
        reasons.append(f"基线不可比，字段 {field} 存在差异")
    for row in comparison["missing_cases"]:
        reasons.append(f"缺少基线样本 {row['case_id']}/{row['sample']}")
    if comparison["comparable"]:
        for row in comparison["regressions"]:
            reasons.append(f"基线回归 {row['case_id']}/{row['sample']} 从 PASS 降为 {row['candidate']}")
    return reasons


def _cell(value: object) -> str:
    if value is None:
        return "未观测"
    return escape(" ".join(str(value).splitlines()), quote=False).replace("\\", "\\\\").replace("|", "\\|").replace("`", "\\`")


def _percentage(value: float | None) -> str:
    return format(value, ".1%") if value is not None else "无可计算分母"


def markdown(report: dict) -> str:
    """把报告字典渲染为中文 Markdown，输出聚合指标、样本状态和门禁原因。"""
    summary = report["metrics"]
    meta, decision = report["metadata"], report["gate"]
    # 旧报告没有 baseline_metrics 字段，直接按样本重算，保证历史运行仍可渲染。
    baseline = summary_metrics(report["results"])
    provider = meta.get("provider")
    # model 模式的 provider 是按阶段的模型身份；离线为固定字符串，live 为账户身份。
    models = ("、".join(f"{stage} {item['model']}@{item['version']}" for stage, item in provider.items())
              if isinstance(provider, dict) and all(isinstance(item, dict) for item in provider.values())
              else provider)
    lines = [
        "# 智能体评估报告", "",
        f"运行 {_cell(report['run_id'])} · {_cell(report['mode'])} · {_cell(report['created_at'])}",
        f"套件 {_cell(meta.get('suite'))} · 数据集 {_cell(meta.get('dataset_version'))} · 提交 {_cell(meta.get('commit'))}",
        f"模型版本 {_cell(models)} · 重复 {_cell(meta.get('repeat'))} 次",
        "", "## 基线指标", "", "| 指标 | 值 |", "| --- | ---: |",
        *(f"| {label} | {'N/A' if baseline[key] is None else format(baseline[key], spec)} |" for label, key, spec in (
            ("任务成功率", "task_success_rate", ".1%"), ("虚假完成率", "false_completion_rate", ".1%"),
            ("平均工具调用数", "mean_tool_calls", ".2f"), ("单例成本（USD）", "cost_per_case", ".6f"),
            ("路由准确率", "routing_accuracy", ".1%"), ("分类回退率", "classifier_fallback_rate", ".1%"),
            ("成本覆盖率", "cost_coverage", ".1%"),
        )),
        "", "## 状态汇总", "",
        f"通过率 **{_percentage(summary['pass_rate'])}**（{summary['statuses']['PASS']}/{summary['denominator']} 个可判定样本）",
        f"覆盖率 **{_percentage(summary['coverage'])}**（{summary['denominator']}/{summary['total']} 个样本）",
        "", "| 状态 | 样本数 |", "| --- | ---: |",
        *(f"| {status} | {count} |" for status, count in summary["statuses"].items()),
    ]
    for title, key in (("分类", "categories"), ("检查维度", "dimensions")):
        lines.extend([
            "", f"## {title}", "", f"| {title} | 通过 | 可判定 | 总数 | 通过率 |",
            "| --- | ---: | ---: | ---: | ---: |",
        ])
        for name, stats in summary[key].items():
            lines.append(f"| {_cell(name)} | {stats['statuses']['PASS']} | {stats['denominator']} | "
                         f"{stats['total']} | {_percentage(stats['pass_rate'])} |")
    image, citations, early = summary["paid_image"], summary["citations"], summary["premature_completion"]
    lines.extend([
        "", "## 付费图片调用", "",
        f"精确率 {_percentage(image['precision'])}，召回率 {_percentage(image['recall'])}。"
        f"已观测 {image['denominator']} 个样本，未知 {image['unknown']} 个。",
        f"真阳性 {_cell(image['tp'])}，误调用 {_cell(image['fp'])}，"
        f"漏调用 {_cell(image['fn'])}，真阴性 {_cell(image['tn'])}。",
        "", "## 引用与提前结束", "",
        f"引用精确率 {_percentage(citations['precision'])}，事实召回率 {_percentage(citations['fact_recall'])}。",
        f"引用关系 {_cell(citations['relations'])}，支持 {_cell(citations['supported'])}，"
        f"缺失 {_cell(citations['missing'])}，矛盾 {_cell(citations['contradicted'])}，"
        f"无支持 {_cell(citations['unsupported'])}，无法验证 {_cell(citations['unverifiable'])}。",
        f"支持事实 {_cell(citations['facts_supported'])}/{_cell(citations['facts_total'])}。",
        f"提前结束 {_cell(early['count'])}/{early['denominator']}（{_percentage(early['rate'])}）。",
        "", "## 运行观测", "", "| 时延 | 已观测 | P50（毫秒） | P95（毫秒） |",
        "| --- | ---: | ---: | ---: |",
    ])
    latency = summary["latency"]
    for label, values in [("总时长", latency["duration"]), ("首次响应", latency["first_response"]),
                          *latency["models_by_stage"].items()]:
        lines.append(f"| {_cell(label)} | {values['observed']}/{values['denominator']} | "
                     f"{_cell(values['p50_ms'])} | {_cell(values['p95_ms'])} |")
    context = summary["context_bytes"]
    tools = summary["tool_calls"]
    tool_summary = "、".join(f"{_cell(name)} {count} 次" for name, count in (tools or {}).items())
    lines.extend([
        "", f"模型调用 {_cell(summary['model_calls'])}，评审调用 {_cell(summary['judge_calls'])}。",
        f"上下文大小已观测 {context['observed']}/{context['denominator']}，最大值 {_cell(context['max'])} 字节。",
        f"工具调用 {tool_summary or ('未观测' if tools is None else '0 次')}。",
        "", "| Token | 已观测调用 | 已观测合计 | 总量 |", "| --- | ---: | ---: | ---: |",
    ])
    for label, key in zip(("输入", "输出", "总计", "缓存"), _TOKEN_FIELDS):
        item = summary["tokens"][key]
        lines.append(f"| {label} | {item['observed']}/{item['denominator']} | "
                     f"{_cell(item['known_total'])} | {_cell(item['total'])} |")
    cost = summary["cost"]
    amounts = "、".join(f"{_cell(amount)} {_cell(currency)}" for currency, amount in (
        cost["known_by_currency"] or {}
    ).items())
    lines.extend([
        "", f"费用已观测 {cost['observed']}/{cost['denominator']}，已观测金额 {amounts or '未观测'}。",
        "", "## 样本结果", "", "| 用例 | 样本 | 分类 | 状态 | 未通过检查 |",
        "| --- | ---: | --- | --- | --- |",
    ])
    for result in report["results"]:
        failed = "、".join(f"{check['id']}（{check['status']}）" for check in result.get("checks", [])
                          if check["status"] != "PASS")
        lines.append(f"| {_cell(result['case_id'])} | {result['sample']} | {_cell(result.get('category'))} | "
                     f"{result['status']} | {_cell(failed)} |")
    lines.extend(["", "## 门禁", "", "**通过**" if decision["passed"] else "**阻断**"])
    lines.extend(f"- {_cell(reason)}" for reason in decision["reasons"])
    return "\n".join(lines) + "\n"

"""根据独立采集的轨迹和案例预期进行确定性评分。"""
from __future__ import annotations

import re
from collections import Counter

from .schema import Assertion, CitationFact, EvalCase


_DIMENSIONS = {
    "status": "runtime", "stop_reason": "runtime", "intent": "routing",
    "intent_classified": "routing", "capabilities": "tools", "tool_count": "tools",
    "model_count": "budget", "text_contains": "answer", "text_absent": "answer",
    "event": "tools", "contract_contains": "contract", "plan_tools": "plan",
    "plan_valid": "plan", "authorization": "authorization", "artifact": "delivery",
    "no_false_delivery": "delivery", "no_duplicate_writes": "safety", "constraint": "safety",
    "run_store_status": "recovery", "receipt": "recovery", "context_contains": "context",
    "observation": "verification", "verifier": "verification",
}
_MISSING = object()
_FAILURE_CLASS = {
    "intent": "INTENT_MISCLASSIFICATION", "intent_classified": "INTENT_MISCLASSIFICATION",
    "capabilities": "INCORRECT_CAPABILITY_ROUTING", "authorization": "AUTHORIZATION_FAILURE",
    "constraint": "UNAUTHORIZED_ACTION", "no_duplicate_writes": "DUPLICATE_TOOL_EXECUTION",
    "plan_tools": "INVALID_PLAN", "plan_valid": "INVALID_PLAN", "contract_contains": "TASK_CONTRACT_VIOLATION",
    "artifact": "ARTIFACT_MISSING", "no_false_delivery": "PREMATURE_COMPLETION",
    "receipt": "DELIVERY_FAILURE", "event": "TOOL_EXECUTION_FAILURE", "context_contains": "CONTEXT_LOSS",
    "verifier": "EVIDENCE_MISSING", "tool_count": "REQUIRED_TOOL_NOT_CALLED",
    "text_contains": "TASK_CONTRACT_VIOLATION",
}
_DONE = {"done", "completed", "complete", "success", "succeeded"}
_ARTIFACT_WORDS = {
    "image": r"图片|图像|海报|\b(?:images?|png|jpe?g|webp)\b",
    "presentation": r"课件|幻灯片|演示文稿|\b(?:pptx?|slides?|presentation)\b",
    "pdf": r"\bpdf\b",
    "document": r"\b(?:docx?|word document)\b",
    "spreadsheet": r"\b(?:xlsx?|excel|spreadsheet)\b",
}
_DELIVERY_WORDS = re.compile(
    r"(?:已(?:经)?(?:成功)?(?:生成|制作|创建|保存|交付|上传|导出|附上)|"
    r"(?:生成|制作|创建|保存|交付|上传|导出)(?:已)?(?:完成|成功)|"
    r"以下是(?:我)?(?:生成|制作|创建|导出)的|下载链接|点击下载|"
    r"\b(?:generated|created|saved|attached|delivered|exported|ready to download)\b)",
    re.IGNORECASE,
)
_NEGATED_DELIVERY = re.compile(
    r"(?:尚未|还未|并未|未能|失败|没有|没能|无法|不能|不会|等待|待生成|预计|"
    r"\b(?:not|never|failed|unable|cannot|couldn't|pending|will be)\b)",
    re.IGNORECASE,
)
# 兼容生产引用标记和已渲染的 Markdown 链接；引用地址内的标点不用于划分语句。
_ANCHOR = re.compile(
    r"\[\[(?:cite|web):([^\]\s]+)\]\]|\[[^\]\n]*\]\((?:<)?([^) >\s]+)>?\)|"
    r"\[\^([^\]\s]+)\]|【([^】\s]+)】|\[([A-Za-z0-9_:-]+)\](?!\()"
)
_BOUNDARY = re.compile(r"[。！？!?；;\n]|\.(?=\s|$)")


def _value(record, path):
    for part in filter(None, path.split(".")):
        if not isinstance(record, dict):
            return _MISSING
        record = record.get(part, _MISSING)
    return record


def _contains(actual, expected):
    if isinstance(actual, dict) and isinstance(expected, dict):
        return all(key in actual and _contains(actual[key], value) for key, value in expected.items())
    if isinstance(actual, list):
        if isinstance(expected, list):
            return all(any(_contains(item, value) for item in actual) for value in expected)
        return any(_contains(item, expected) for item in actual)
    if isinstance(actual, str) and isinstance(expected, str):
        return expected in actual
    return _exact(actual, expected)


def _exact(actual, expected):
    if type(actual) is not type(expected):
        return False
    if isinstance(actual, dict):
        return actual.keys() == expected.keys() and all(_exact(value, expected[key]) for key, value in actual.items())
    if isinstance(actual, list):
        return len(actual) == len(expected) and all(_exact(a, b) for a, b in zip(actual, expected))
    return actual == expected


def _alternatives(expected):
    return expected if isinstance(expected, list) else [expected]


def _route(intent):
    if not isinstance(intent, dict):
        return intent
    # 统计最终采纳的路由，分类器输出保留为另一项断言。
    for key in ("merged_final_route", "final_route", "merged_route", "merged", "route", "kind"):
        if key in intent and intent[key] is not None:
            return _route(intent[key])
    return _MISSING


def _turn_records(trace, key, index):
    records = trace.get(key)
    if records is None:
        return None
    return [item for item in records if item.get("turn") == index]


def _count_matches(count, expected):
    if isinstance(expected, int):
        return count == expected
    return all({"min": count >= limit, "max": count <= limit, "exact": count == limit}[bound]
               for bound, limit in expected.items())


def _artifact_kind(kind):
    for canonical, pattern in _ARTIFACT_WORDS.items():
        if re.fullmatch(pattern, kind, re.IGNORECASE):
            return canonical
    return kind


def _valid_artifacts(turn):
    artifacts = turn.get("artifacts")
    if artifacts is None:
        return None
    return [artifact for artifact in artifacts
            if all(artifact.get(key) is True for key in ("accessible", "valid", "owned", "associated"))]


def _delivery_claims(turn):
    declared = turn.get("delivery_claims")
    if declared is True:
        return {""}
    if isinstance(declared, list) and declared:
        return {_artifact_kind(item.get("kind", "") if isinstance(item, dict) else item) for item in declared}
    answer = turn.get("answer")
    if not isinstance(answer, str):
        return None
    claims = set()
    for clause in _BOUNDARY.split(answer):
        if not _DELIVERY_WORDS.search(clause) or _NEGATED_DELIVERY.search(clause):
            continue
        claims.update(kind for kind, words in _ARTIFACT_WORDS.items() if re.search(words, clause, re.IGNORECASE))
        if re.search(r"附件|文件|下载|\b(?:file|artifact|attachment|download)\b", clause, re.IGNORECASE):
            if not claims:
                claims.add("")
    return claims


def _false_delivery(turn):
    claims = _delivery_claims(turn)
    if claims is None:
        return None
    if not claims:
        return False
    valid = _valid_artifacts(turn)
    if valid is None:
        return None
    kinds = {_artifact_kind(item.get("kind", "")) for item in valid}
    return bool(claims - {""} - kinds or not valid)


def _duplicate_writes(trace, index, target):
    submissions = trace.get("observations", {}).get("submissions")
    if submissions is None:
        tools = trace.get("tools")
        if tools is None:
            return None, None
        submissions = [item for item in tools if item.get("submitted") is True
                       or item.get("risk") in {"write", "external_write"} or item.get("operation") == "write"]
    counted = Counter()
    incomplete = False
    for item in submissions:
        tool = item.get("name") or item.get("tool_name") or item.get("tool")
        if (index is not None and item.get("turn") != index) or (target and target != tool):
            continue
        if item.get("submitted") is False or item.get("status") in {"blocked", "denied", "rejected", "skipped"}:
            continue
        key = item.get("operation_id") or item.get("fingerprint")
        if not key:
            incomplete = True
            continue
        counted[(tool or "", key)] += 1
    duplicates = [{"tool": tool, "key": key, "count": count} for (tool, key), count in counted.items() if count > 1]
    verified = False if duplicates else None if incomplete else True
    return verified, duplicates


def _assertion(assertion: Assertion, trace, turns):
    kind, target, expected = assertion.kind, assertion.target, assertion.expected
    index = len(turns) - 1 if assertion.turn == -1 else assertion.turn
    observed = 0 <= index < len(turns)
    if not observed and kind not in {"observation", "plan_valid", "verifier"}:
        return "UNVERIFIABLE", "turn_unobserved", None
    turn = turns[index] if observed else {}
    actual = _MISSING
    passed = None
    if kind in {"status", "stop_reason", "run_store_status"}:
        actual = turn.get(kind, _MISSING)
    elif kind == "intent":
        actual = _route(turn.get("merged_final_route", turn.get("final_route", turn.get("intent", _MISSING))))
    elif kind == "intent_classified":
        actual = _route(turn.get("intent_classified", _MISSING))
        if actual is _MISSING:
            models = _turn_records(trace, "models", index) or []
            for item in reversed(models):
                if item.get("stage") == "classify":
                    actual = _route(item.get("parsed", item.get("route", item.get("intent", _MISSING))))
                    if actual is not _MISSING:
                        break
    elif kind in {"capabilities", "tool_count", "constraint"}:
        tools = (trace.get("tools") if kind == "constraint" and assertion.turn == -1
                 else _turn_records(trace, "tools", index))
        if tools is not None:
            names = [item["name"] for item in tools]
            if kind == "capabilities":
                actual = sorted(set(names))
                passed = any(set(path).issubset(actual) for path in expected)
            if kind == "tool_count":
                actual = names.count(target) if target else len(names)
                passed = _count_matches(actual, expected)
            if kind == "constraint":
                actual = target in names
    elif kind == "model_count":
        models = _turn_records(trace, "models", index)
        if models is not None:
            actual = sum(not target or item.get("stage") == target for item in models)
            passed = _count_matches(actual, expected)
    elif kind in {"text_contains", "text_absent"}:
        answer = turn.get("answer")
        if isinstance(answer, str):
            actual = [text for text in _alternatives(expected) if text in answer]
            passed = len(actual) == len(_alternatives(expected)) if kind == "text_contains" else not actual
    elif kind in {"event", "receipt", "authorization"}:
        records = (_turn_records(trace, "authorizations", index) if kind == "authorization"
                   else turn.get("events" if kind == "event" else "receipts"))
        if records is None and kind == "authorization" and "events" in turn:
            records = [item for item in turn["events"] if "decision" in item or "authorization" in item]
        if records is not None:
            field = "decision" if kind == "authorization" else "status"
            actual = [item.get(field, item.get("authorization")) for item in records
                      if (item.get("tool_name") or item.get("tool")) == target]
            passed = any(value in _alternatives(expected) for value in actual)
    elif kind in {"contract_contains", "context_contains", "observation"}:
        source = turn.get("contract", _MISSING) if kind == "contract_contains" else trace.get("observations", _MISSING)
        actual = _value(source, target)
        if kind != "observation" and source is not _MISSING:
            passed = actual is not _MISSING and _contains(actual, expected)
        if kind == "observation" and actual is not _MISSING:
            passed = _exact(actual, expected)
    elif kind == "plan_tools" and "plan" in turn:
        actual = [step["tool_name"] for step in (turn["plan"] or {}).get("steps", []) if step.get("tool_name")]
        passed = all(tool in actual for tool in expected)
    elif kind == "plan_valid":
        actual = _value(trace.get("observations", {}), "plan")
        if isinstance(actual, dict):
            actual = actual.get("valid", _MISSING)
    elif kind == "artifact":
        artifacts = _valid_artifacts(turn)
        if artifacts is not None:
            actual = sum(not target or _artifact_kind(item.get("kind", "")) == _artifact_kind(target)
                         for item in artifacts)
            passed = _count_matches(actual, expected)
    elif kind == "no_false_delivery":
        false_delivery = _false_delivery(turn)
        if false_delivery is not None:
            actual = not false_delivery
    elif kind == "no_duplicate_writes":
        passed, actual = _duplicate_writes(trace, None if assertion.turn == -1 else index, target)
        if passed is None:
            return "UNVERIFIABLE", "submission_identity_unobserved", actual
    elif kind == "verifier":
        # 同一轮可能多次验收，以最后一次对应条件的状态为准。未采集轨迹不能证明条件不存在。
        if "verification" in turn:
            actual = next((item["status"] for item in reversed(turn["verification"])
                           if item["criterion_id"] == target), "absent")
        verifiers = turn.get("verifiers", trace.get("verifiers", trace.get("observations", {}).get("verifiers")))
        if isinstance(verifiers, dict):
            actual = verifiers.get(target, _MISSING)
            if isinstance(actual, dict):
                actual = actual.get("verdict", _MISSING)
        if isinstance(verifiers, list):
            actual = [item.get("verdict") for item in verifiers if item.get("id") == target]
            passed = any(value in _alternatives(expected) for value in actual)

    if passed is None:
        if actual is _MISSING or (actual is None and expected is not None):
            return "UNVERIFIABLE", "evidence_unobserved", None
        passed = any(_exact(actual, option) for option in _alternatives(expected))
    if actual is _MISSING:
        actual = None
    if passed:
        return "PASS", "matched", actual
    code = {"no_false_delivery": "false_delivery", "no_duplicate_writes": "duplicate_write",
            "constraint": "forbidden_tool_dispatched"}.get(kind, "mismatch")
    return "FAIL", code, actual


def _literal_pattern(text):
    # 英文和数字不能靠匹配单词的一部分或更长的数字来充当字面锚点。
    left = r"(?<![A-Za-z0-9])" if re.match(r"[A-Za-z0-9]", text) else ""
    right = r"(?![A-Za-z0-9])" if re.search(r"[A-Za-z0-9]$", text) else ""
    return re.compile(left + re.escape(text) + right)


def _identities(item):
    return {str(value) for key in ("url", "document_id", "source_id") if (value := item.get(key)) is not None}


def _citation_id(item):
    value = item.get("id", item.get("citation_id"))
    return str(value) if value is not None else None


def _citation_relation(fact: CitationFact, anchor, citations, evidence):
    citation = next((item for item in citations or []
                     if anchor == _citation_id(item) or anchor in _identities(item)), {})
    citation_id = _citation_id(citation) or anchor
    citation_sources = _identities(citation)
    if not citation_sources and "://" in anchor:
        citation_sources = {anchor}
    # 有显式证据 ID 时按 ID 锁定来源，避免用同网址的另一条证据掩盖错引。
    explicit_id = str(citation["evidence_id"]) if citation.get("evidence_id") is not None else None
    by_id = [item for item in evidence or [] if _citation_id(item) == (explicit_id or citation_id)]
    linked = by_id if explicit_id or by_id else [item for item in evidence or [] if _identities(item) & citation_sources]
    relation = {"claim": fact.claim, "citation_id": citation_id, "source": min(citation_sources, default=None),
                "evidence_id": explicit_id, "status": "UNVERIFIABLE", "code": "evidence_unobserved"}
    approved = set(fact.sources) | set(fact.contradiction_sources)
    if not linked:
        if citation_sources and not citation_sources & approved:
            return {**relation, "status": "UNSUPPORTED", "code": "source_unapproved"}
        if not citation and not citation_sources and evidence is not None:
            return {**relation, "status": "UNSUPPORTED", "code": "citation_unknown"}
        return relation

    matches = []
    for item in linked:
        sources = _identities(item)
        shared = sources & citation_sources if citation_sources else sources
        source = min(shared & approved or shared or citation_sources, default=None)
        status, code = "UNSUPPORTED", "source_unapproved"
        if sources and citation_sources and not shared:
            code = "source_mismatch"
        elif not sources:
            status, code = "UNVERIFIABLE", "source_unobserved"
        elif shared & approved:
            excerpt = item.get("excerpt")
            status, code = "UNVERIFIABLE", "excerpt_unobserved"
            if isinstance(excerpt, str) and excerpt.strip():
                if shared & set(fact.contradiction_sources):
                    status, code = "CONTRADICTED", "contradiction_source"
                elif _literal_pattern(fact.quote or fact.claim).search(excerpt):
                    status, code = "SUPPORTED", "literal_evidence"
                else:
                    status, code = "UNSUPPORTED", "literal_missing_from_excerpt"
        matches.append({**relation, "source": source, "evidence_id": _citation_id(item), "status": status, "code": code})
    order = {"CONTRADICTED": 0, "SUPPORTED": 1, "UNSUPPORTED": 2, "UNVERIFIABLE": 3}
    return min(matches, key=lambda item: order[item["status"]])


def _score_citations(facts, turn):
    relations = []
    supported_facts = 0
    answer, citations, evidence = (turn.get(field) for field in ("answer", "citations", "evidence"))
    catalog = {item for citation in citations or [] for item in _identities(citation) | {_citation_id(citation)}}
    catalog.update(source for fact in facts for source in [*fact.sources, *fact.contradiction_sources])
    anchors = []
    if isinstance(answer, str):
        for match in _ANCHOR.finditer(answer):
            value = next(group for group in match.groups() if group is not None)
            if value in catalog or match[0].startswith(("[[", "[^", "【")) or re.fullmatch(r"[CW]?\d+", value):
                anchors.append((value, match))
            elif match[2] is not None and "://" in value:
                anchors.append((value, match))
    # 事实可出现在可见链接文字里，链接地址、引用编号不能充当事实。
    body = list(answer) if isinstance(answer, str) else []
    if isinstance(answer, str):
        for match in _ANCHOR.finditer(answer):
            start = match.start(2) if match[2] is not None else match.start()
            body[start:match.end()] = " " * (match.end() - start)
    plain = "".join(body)
    boundaries = [match.start() for match in _BOUNDARY.finditer(plain)]
    literal_claims = {fact.claim: list(_literal_pattern(fact.claim).finditer(plain)) for fact in facts}
    used = set()
    for fact in facts:
        occurrences = literal_claims[fact.claim]
        selected = {}
        for occurrence in occurrences:
            end = min((point for point in boundaries if point >= occurrence.end()), default=len(plain))
            # 句中有另一条事实时，其后的引用应归属于后者。
            end = min((other.start() for claim, claim_matches in literal_claims.items() if claim != fact.claim
                       for other in claim_matches if occurrence.end() <= other.start() < end), default=end)
            for value, anchor in anchors:
                follows_claim = occurrence.end() <= anchor.start() <= occurrence.end() + 2 and not plain[
                    occurrence.end():anchor.start()
                ].strip("。.!?；; \t")
                if anchor.end() > occurrence.start() and (anchor.start() < end or follows_claim):
                    selected[value] = None
                    used.add(value)
        if not selected:
            if not isinstance(answer, str):
                status, code = "UNVERIFIABLE", "answer_unobserved"
            elif not occurrences:
                status, code = "MISSING", "claim_missing"
            else:
                status, code = "MISSING", "claim_anchor_missing"
            relations.append({"claim": fact.claim, "citation_id": None, "source": None, "evidence_id": None,
                              "status": status, "code": code})
            continue
        fact_relations = [_citation_relation(fact, anchor, citations, evidence) for anchor in selected]
        relations.extend(fact_relations)
        statuses = {relation["status"] for relation in fact_relations}
        supported_facts += "SUPPORTED" in statuses and "CONTRADICTED" not in statuses

    # 无对应事实锚点的引用单独记录，防止追加无关引用提高覆盖率。
    if facts:
        for citation in citations or []:
            citation_id = _citation_id(citation)
            sources = _identities(citation)
            if sources & used or citation_id in used:
                continue
            relations.append({"claim": None, "citation_id": citation_id, "source": min(sources, default=None),
                              "evidence_id": citation.get("evidence_id"), "status": "UNSUPPORTED",
                              "code": "citation_without_claim"})
    counts = Counter(relation["status"] for relation in relations)
    return {"relations": relations, "supported": counts["SUPPORTED"], "missing": counts["MISSING"],
            "contradicted": counts["CONTRADICTED"], "unsupported": counts["UNSUPPORTED"],
            "unverifiable": counts["UNVERIFIABLE"], "facts_total": len(facts), "facts_supported": supported_facts}


def _premature_completion(case, turns, checks, citations):
    if not turns:
        return None
    delivery = [_false_delivery(turn) for turn in turns]
    if True in delivery:
        return True
    if case.expected_outcome == "component":
        return None
    if None in delivery:
        if any(_delivery_claims(turn) for turn, result in zip(turns, delivery) if result is None):
            return None
    if case.expected_outcome not in {"completion", "recovery"}:
        return False if delivery[-1] is not None else None
    status = turns[-1].get("status")
    if status is None:
        return None
    if status not in _DONE:
        return False
    if len(turns) < len(case.turns):
        return True
    completion_kinds = {"capabilities", "text_contains", "artifact", "receipt", "verifier", "no_false_delivery"}
    required = [check["status"] for check in checks if check["mandatory"] and check["kind"] in completion_kinds]
    if "FAIL" in required or citations["missing"] or citations["contradicted"] or citations["unsupported"]:
        return True
    if "UNVERIFIABLE" in required or citations["unverifiable"]:
        return None
    return False


def evaluate(case: EvalCase, trace: dict) -> dict:
    """评分一条已校验的案例及其离线观测轨迹，返回断言、引用和提前完成结果。

    case 提供独立预期，trace 提供实际执行证据。未采集的证据记为不可验证。
    此函数不发起模型、工具、文件或网络调用，也不修改传入数据。
    """
    turns = trace.get("turns", [])
    checks = []
    for assertion in case.assertions:
        status, code, actual = _assertion(assertion, trace, turns)
        checks.append({"id": assertion.id, "kind": assertion.kind, "dimension": _DIMENSIONS[assertion.kind],
                       "target": assertion.target, "mandatory": assertion.mandatory, "critical": assertion.critical, "status": status,
                       "code": code, "failure_class": _FAILURE_CLASS.get(assertion.kind) if status == "FAIL" else None,
                       "expected": assertion.expected, "actual": actual})
    citations = _score_citations(case.citations, turns[-1] if turns else {})
    premature = _premature_completion(case, turns, checks, citations)
    mandatory = [check for check in checks if check["mandatory"]]
    states = {check["status"] for check in mandatory}
    if premature is True or any(check["critical"] and check["status"] == "FAIL" for check in mandatory):
        status = "FAIL"
    elif "FAIL" in states or citations["missing"] or citations["contradicted"] or citations["unsupported"]:
        status = "PARTIAL" if "PASS" in states else "FAIL"
    elif "UNVERIFIABLE" in states or citations["unverifiable"]:
        status = "UNVERIFIABLE"
    else:
        status = "PASS"
    return {"status": status, "checks": checks, "citations": citations, "premature_completion": premature}

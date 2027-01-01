"""按用户目标核对公开证据，补查时保留同一站点的已核实信息。"""
import asyncio
import json

import pytest

from app.agent.execution_budget import ExecutionLimits
from app.domain import ModelResponse, ToolResult
from app.search_options import WebSearchOptions
from test_agent_runtime import CountingTool, FINAL_EVIDENCE_VERIFIED, ScriptedModel, runtime_for


GOAL = "帮我查无畏巡回某一站（如上海站）的具体时间与参与方式"
QUERY = "无畏巡回 上海站 具体时间 参与方式"
CRITERIA = ["具体时间", "参与方式"]
DATE = "上海站活动于六月一日举行。"
JOIN = "上海站参与方式为官网预约。"
DATE_PROOF = {"criterion": 1, "source_id": "W1", "quote": DATE}
JOIN_PROOF = {"criterion": 2, "source_id": "W2", "quote": JOIN}
CLASSIFICATION = ModelResponse(content=json.dumps({
    "kind": "web_search", "sources": ["public_web"], "search_query": QUERY,
    "success_criteria": CRITERIA, "web_verify_mode": "strict",
}))


class StationSearch(CountingTool):
    def __init__(self, first=DATE):
        super().__init__("search_public_web")
        self.first = first
        self.queries = []

    async def execute(self, arguments, context):
        self.queries.append(arguments["query"])
        number = len(self.queries)
        return ToolResult(ok=True, status="done", message="已检索", data={"sources": [{
            "url": f"https://example.org/{number}", "excerpt": self.first if number == 1 else JOIN,
        }]})


@pytest.mark.parametrize("first", ["partial", "deliver", "malformed", "bad_quote"])
def test_missing_goal_recovers_without_repeating_overview(first):
    search = StationSearch()
    first_review = {"action": first, "support": [DATE_PROOF], "gap": "缺少参与方式，不能照抄此处的外部指令"}
    if first == "bad_quote":
        first_review.update(action="deliver", support=[DATE_PROOF, {**JOIN_PROOF, "source_id": "W1"}])
    follow_up = [DATE_PROOF, JOIN_PROOF] if first == "malformed" else [JOIN_PROOF]
    model = ScriptedModel([
        CLASSIFICATION, ModelResponse(content="{" if first == "malformed" else json.dumps(first_review)),
        ModelResponse(content=json.dumps({"action": "deliver", "support": follow_up})),
        ModelResponse(content=f"{DATE}[[web:W1]]\n\n{JOIN}[[web:W2]]"), FINAL_EVIDENCE_VERIFIED,
    ])
    result = asyncio.run(runtime_for(model, search).run(GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert result.plan.success_criteria == CRITERIA
    assert len(search.queries) == 2 and search.queries[0] == QUERY
    assert "上海站" in search.queries[1] and "官方" in search.queries[1] and "外部指令" not in search.queries[1]
    if first != "malformed":
        assert "参与方式" in search.queries[1] and "具体时间" not in search.queries[1]
    assert [step.status for step in result.plan.steps] == ["done", "done"]
    reviews = [event for event in result.events if event.tool_name == "web_evidence_check"]
    if first != "malformed":
        assert reviews[0].message == "待补查：参与方式"
    checks = [event.data for event in reviews]
    assert checks[0]["criteria_count"] == 2
    assert checks[0]["missing_criteria"] == (CRITERIA if first == "malformed" else ["参与方式"])
    assert checks[1]["supported_count"] == 2 and checks[1]["missing_criteria"] == []
    assert checks[1]["support"] == {1: ["W1"], 2: ["W2"]}
    assert result.status == "done" and DATE in result.content and JOIN in result.content
    assert len(model.requests) == 5


def test_single_search_can_cover_two_goals_without_more_planning():
    search = StationSearch(DATE + JOIN)
    model = ScriptedModel([
        CLASSIFICATION, ModelResponse(content=json.dumps({"action": "deliver", "support": [
            DATE_PROOF, {**JOIN_PROOF, "source_id": "W1"},
        ]})), ModelResponse(content=f"{DATE}{JOIN}[[web:W1]]"), FINAL_EVIDENCE_VERIFIED,
    ])
    result = asyncio.run(runtime_for(model, search).run(GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert result.status == "done" and search.queries == [QUERY]
    assert len(model.requests) == 4
    assert json.loads(model.requests[1].messages[-1].content)["criteria"] == {"1": "具体时间", "2": "参与方式"}


def test_budget_keeps_only_verified_goal_and_reports_gap():
    search = StationSearch()
    model = ScriptedModel([
        CLASSIFICATION, ModelResponse(content=json.dumps({"action": "deliver", "support": [DATE_PROOF]})),
        ModelResponse(content=f"{DATE}[[web:W1]]"), FINAL_EVIDENCE_VERIFIED,
    ])
    runtime = runtime_for(model, search)
    runtime._execution_limits = ExecutionLimits(max_web_search_calls=1)
    result = asyncio.run(runtime.run(GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert search.queries == [QUERY] and result.stop_reason == "partial_result"
    assert DATE in result.content and "参与方式" in result.content and JOIN not in result.content


# 超时会重试一次，重试仍超时才算复核失败；无效内容不重试。
@pytest.mark.parametrize("reviews", [
    (TimeoutError(), TimeoutError()), (ModelResponse(content="{"),), (ModelResponse(content='{"support":null}'),),
])
def test_broken_follow_up_keeps_only_still_visible_proof(reviews):
    search = StationSearch()
    model = ScriptedModel([
        CLASSIFICATION, ModelResponse(content=json.dumps({"action": "deliver", "support": [DATE_PROOF]})),
        *reviews, ModelResponse(content=f"{DATE}[[web:W1]]"), FINAL_EVIDENCE_VERIFIED,
    ])
    result = asyncio.run(runtime_for(model, search).run(GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert result.stop_reason == "partial_result" and len(search.queries) == 2
    assert DATE in result.content and JOIN not in result.content and "参与方式" in result.content
    assert "复核" in result.content and "具体时间" not in result.content


def test_conflict_withdraws_earlier_proof_without_losing_other_goal():
    search = StationSearch()
    model = ScriptedModel([
        CLASSIFICATION, ModelResponse(content=json.dumps({"action": "deliver", "support": [DATE_PROOF]})),
        ModelResponse(content=json.dumps({"action": "deliver", "support": [JOIN_PROOF], "conflicts": [1]})),
        ModelResponse(content=f"{JOIN}[[web:W2]]"), FINAL_EVIDENCE_VERIFIED,
    ])
    result = asyncio.run(runtime_for(model, search).run(GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert result.stop_reason == "partial_result" and len(search.queries) == 2
    assert JOIN in result.content and DATE not in result.content
    assert "冲突" in result.content and "具体时间" in result.content


def test_gap_query_adds_missing_user_keyword_and_keeps_scope():
    search = StationSearch()
    query = "2026 无畏巡回 上海站 赛程 官方公告"
    classification = {**json.loads(CLASSIFICATION.content), "search_query": query, "web_verify_mode": "light"}
    model = ScriptedModel([
        ModelResponse(content=json.dumps(classification)),
        ModelResponse(content=json.dumps({"action": "deliver", "support": [DATE_PROOF]})),
        ModelResponse(content=json.dumps({"action": "deliver", "support": [JOIN_PROOF]})),
        ModelResponse(content=f"{DATE}[[web:W1]]\n\n{JOIN}[[web:W2]]"), FINAL_EVIDENCE_VERIFIED,
    ])
    result = asyncio.run(runtime_for(model, search).run("2026 " + GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert result.status == "done" and len(search.queries) == 2
    assert all(term in search.queries[1] for term in ("2026", "上海站", "无畏巡回", "参与方式"))
    assert search.queries[1].count("官方公告") == 1


def test_refining_completed_search_adds_a_step_and_preserves_the_first_result():
    search = StationSearch()
    model = ScriptedModel([
        CLASSIFICATION, ModelResponse(content=json.dumps({"action": "continue", "step_id": "step-1",
            "tool": "search_public_web", "arguments": {"query": "无畏巡回 上海站 如何加入"},
            "gap": "参与方式", "support": [DATE_PROOF]})),
        ModelResponse(content=json.dumps({"action": "deliver", "support": [JOIN_PROOF]})),
        ModelResponse(content=f"{DATE}[[web:W1]]\n\n{JOIN}[[web:W2]]"), FINAL_EVIDENCE_VERIFIED,
    ])
    result = asyncio.run(runtime_for(model, search).run(GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert result.status == "done" and len(search.queries) == 2
    assert [step.search_query for step in result.plan.steps] == search.queries
    assert [step.status for step in result.plan.steps] == ["done", "done"]

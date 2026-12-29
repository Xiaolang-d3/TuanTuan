"""外部读取工具（搜索与读取网页）共用证据编号、进展判定、上下文计数与离线验收。"""
from __future__ import annotations

from app.agent.completion import verify_contract
from app.agent.context_manager import request_text_breakdown
from app.agent.execution_budget import ExecutionBudget
from app.agent.research_context import web_context_messages, web_reference_urls
from app.agent.runtime import _drop_web_from_route, _web_source_urls
from app.agent.capability_resolver import TaskRoute
from app.domain import AgentMessage, ModelRequest, ToolEvent, ToolResult
from app.domain.agent import CompletionCriterion, TaskContract
from app.tooling import TOOL_SPECS, WEB_EVIDENCE_TOOLS

URL = "https://example.com/guide"
EXCERPT = "星港图书馆每周一闭馆，其余日期上午九点开放。"


def _fetched(url=URL, excerpt=EXCERPT):
    return AgentMessage(role="tool", tool_call_id="read-page", content="已读取网页正文", payload={
        "tool_name": "fetch_url", "status": "done", "query": url,
        "sources": [{"url": url, "title": "开放指南", "content": excerpt}],
        "evidence": [{"url": url, "excerpt": excerpt}],
    })


def test_external_read_tools_are_derived_from_risk():
    assert WEB_EVIDENCE_TOOLS == {"search_public_web", "fetch_url"}
    assert all(TOOL_SPECS[name].risk == "external_read" for name in WEB_EVIDENCE_TOOLS)


def test_fetched_page_gets_a_citable_web_id():
    projected = web_context_messages([AgentMessage(role="user", content="读一下"), _fetched()], cite_by_id=True)
    assert projected[1].payload["tool_name"] == "fetch_url"
    assert web_reference_urls(projected) == {"W1": URL}
    assert _web_source_urls([_fetched()]) == {URL}


def test_rereading_the_same_page_is_not_progress():
    budget = ExecutionBudget()
    result = ToolResult(ok=True, status="done", message="", data=_fetched().payload)
    budget.record_result("fetch_url", result)
    assert budget.state.searches_without_progress == 0
    budget.record_result("fetch_url", result)
    assert budget.state.searches_without_progress == 1


def test_fetched_page_counts_as_web_context():
    request = ModelRequest(messages=[AgentMessage(role="user", content="读一下"), _fetched()])
    breakdown = request_text_breakdown(request)
    assert breakdown["web"] > 0 and "tools" not in breakdown


def test_offline_contract_rejects_page_fetch():
    contract = TaskContract(objective="不要联网，读一下", offline=True,
                            criteria=(CompletionCriterion(id="offline", kind="offline", requirement="不联网"),))
    events = [ToolEvent(round=1, tool_call_id="read-page", tool_name="fetch_url", status="done", message="")]
    (result,) = verify_contract(contract, events, [], {"fetch_url"}, TOOL_SPECS)
    assert result.status == "unsatisfied"


def test_dropping_web_removes_every_external_read_tool():
    route = TaskRoute("web_search", False, ("search_library", "search_public_web", "fetch_url"),
                      ("search_public_web", "fetch_url"))
    dropped = _drop_web_from_route(route)
    assert dropped.allowed_tools == ("search_library",) and dropped.required_tools == ()

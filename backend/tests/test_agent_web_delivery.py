"""联网任务的部分结果只能来自独立核实的段落或有出处的原文。"""
import asyncio
import json

import pytest

from app.agent.answer_delivery import UNVERIFIED_DRAFT_RULES, unverified_delivery
from app.agent.execution_budget import ExecutionLimits
from app.domain import ModelResponse, ToolResult
from app.models import ModelProviderError
from app.search_options import WebSearchOptions
from test_agent_runtime import CountingTool, ScriptedModel, runtime_for


DATE = "上海站将于 6 月 8 日举行。"
URL = "https://example.com/schedule"
CRITERIA = ["上海站具体时间", "上海站参与方式"]
SUPPORT = {"criterion": 1, "source_id": "W1", "quote": DATE}
PARTIAL = ModelResponse(content=json.dumps({"action": "partial", "gap": "尚无公告", "support": [SUPPORT]}))


def run_delivery(*replies, excerpt=DATE):
    class Schedule(CountingTool):
        async def execute(self, arguments, context):
            return ToolResult(ok=True, status="done", message="已取得结果", data={"sources": [
                {"url": URL, "title": "赛事公告", "excerpt": excerpt},
                {"url": "file:///other", "excerpt": "不可公开的来源"},
            ]})

    plan = ModelResponse(content=json.dumps({
        "success_criteria": CRITERIA,
        "steps": [{"tool_name": "search_public_web", "title": "查公告", "search_query": "无畏巡回上海站公告"}],
    }))
    model = ScriptedModel([plan, *replies])
    runtime = runtime_for(model, Schedule("search_public_web"))
    runtime._execution_limits = ExecutionLimits(max_web_search_calls=1)
    result = asyncio.run(runtime.run("帮我联网搜索无畏巡回上海站的具体时间和参与方式", web_search_options=WebSearchOptions(enabled=True)))
    assert result.status == "failed" and result.stop_reason == "partial_result"
    assert "不可公开的来源" not in result.content and "免费入场" not in result.content
    return result, model


# 超时会重试一次，重试仍超时才算复核失败；无效内容不重试。
@pytest.mark.parametrize("reviews", [(ModelResponse(content="invalid"),), (TimeoutError(), TimeoutError())])
def test_invalid_evidence_review_lists_unchecked_goals_without_synthesis(reviews):
    result, model = run_delivery(*reviews, ModelResponse(content="免费入场。[[web:W1]]"))
    assert len(model.requests) == 1 + len(reviews)
    assert all(item in result.content for item in CRITERIA)
    assert "复核" in result.content and "未通过引用校验" not in result.content
    assert "来源摘录" in result.content and DATE in result.content and URL in result.content


def test_no_citable_excerpt_lists_goals_without_suggesting_a_source():
    result, model = run_delivery(ModelResponse(content='{"action":"partial","gap":"没有正文"}'), excerpt="")
    assert len(model.requests) == 2
    assert all(item in result.content for item in CRITERIA)
    assert "没有可引用的公开证据" in result.content and URL not in result.content


@pytest.mark.parametrize(("verdict", "issue"), [
    (ModelResponse(content="invalid"), "invalid_review_response"),
    (ModelProviderError("provider_error", "内部服务错误"), "review_provider_error"),
])
def test_delivery_review_errors_keep_the_matched_passage_and_missing_goal(verdict, issue):
    result, _ = run_delivery(PARTIAL, ModelResponse(content="免费入场。[[web:W1]]"), verdict,
                             excerpt="往期赛事介绍。" * 40 + DATE)
    event = next(item for item in result.events if item.tool_name == "agent_delivery_review")
    assert event.status == "failed" and event.data["review_issue"] == issue
    assert CRITERIA[1] in result.content and "内部服务错误" not in result.content
    assert "来源摘录" in result.content and DATE in result.content and URL in result.content


def test_unsupported_fact_keeps_only_independently_verified_cited_blocks():
    draft = "比赛时间为 6 月 8 日。[[web:W1]]\n\n免费入场。[[web:W1]]\n\n没有来源的猜测。"
    verdict = ModelResponse(content=json.dumps({
        "verified": False, "reason": "unsupported_fact", "verified_blocks": [1, 3], "gap": "免费入场",
    }))
    result, _ = run_delivery(PARTIAL, ModelResponse(content=draft), verdict)
    assert "比赛时间为 6 月 8 日" in result.content and URL in result.content
    assert CRITERIA[1] in result.content and "猜测" not in result.content


def test_contradictory_rejection_cannot_pass_every_block():
    verdict = ModelResponse(content='{"verified":false,"reason":"unsupported_fact","verified_blocks":[1]}')
    result, _ = run_delivery(PARTIAL, ModelResponse(content="免费入场。[[web:W1]]"), verdict)
    assert "来源摘录" in result.content and DATE in result.content and URL in result.content


def test_delivery_review_receives_the_entire_matched_web_excerpt():
    result, model = run_delivery(PARTIAL, ModelResponse(content=f"{DATE}[[web:W1]]"),
                                 ModelResponse(content='{"verified":true}'), excerpt="赛事历史资料。" * 120 + DATE)
    assert DATE in json.loads(model.requests[-1].messages[-1].content)["excerpts"]["W1"]
    assert DATE in result.content and URL in result.content


@pytest.mark.parametrize(("scene", "review_error", "attached"), [
    ("brief", False, True), ("brief", True, True),
    ("draft", False, False), ("draft", True, True),
    ("citation", False, False), ("citation", True, False),
])
def test_unverified_draft_rules_decide_each_scene(scene, review_error, attached):
    content = unverified_delivery(scene, "缺口说明。", "草稿正文", review_error=review_error)
    assert content.startswith("缺口说明。") and ("草稿正文" in content) is attached
    assert unverified_delivery(scene, "缺口说明。", None, review_error=review_error) == "缺口说明。"
    assert set(UNVERIFIED_DRAFT_RULES) == {"brief", "draft", "citation"}

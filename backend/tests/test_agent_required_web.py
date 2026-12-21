"""强制联网必须获得本轮搜索回执，且不得跳过外发确认。"""
import asyncio

import pytest

from app.agent.egress_policy import APPROVE_OPTION_LABEL, DECLINE_OPTION_LABEL, SEARCH_TOOL_NAME
from app.agent.kernels.dsh.adapter import DshKernelRuntime
from app.domain import AgentMessage, AgentRunSnapshot, ModelResponse, ToolCall, ToolError, ToolResult
from app.search_options import WebSearchOptions
from test_agent_runtime import CountingTool, FINAL_EVIDENCE_VERIFIED, ScriptedModel, runtime_for, web_evidence_ready


def required_options():
    return WebSearchOptions(enabled=True, strategy="required", time_range="week", include_domains=["example.com"])


class Search(CountingTool):
    def __init__(self, failure=None):
        super().__init__(SEARCH_TOOL_NAME)
        self.failure = failure
        self.sent = []

    async def execute(self, arguments, context):
        self.sent.append((arguments["query"], context.web_search_options))
        if self.failure == "empty":
            return ToolResult(ok=True, status="done", message="搜索结束", data={"sources": []})
        if self.failure:
            error = ToolError(code=self.failure, message="搜索超时")
            return ToolResult(ok=False, status="failed", message=error.message, error=error)
        return await super().execute(arguments, context)


def test_required_search_before_direct_answer():
    search = Search()
    model = ScriptedModel([web_evidence_ready(), ModelResponse(content="示例信息[[web:W1]]"), FINAL_EVIDENCE_VERIFIED])
    result = asyncio.run(runtime_for(model, search).run("你好", web_search_options=required_options(), pause_memory=True))
    assert search.sent == [("你好", required_options())]
    assert result.status == "done" and "https://example.com/source" in result.content


@pytest.mark.parametrize("failure,reason", [("empty", "来源"), ("tool_timeout", "超时"), (None, "不可用")])
def test_required_stream_never_presents_unverified_answer(failure, reason):
    search = Search(failure)
    model = ScriptedModel([ModelResponse(content="已经联网查证")])
    runtime = runtime_for(model, search) if failure else runtime_for(model)

    async def collect():
        return [event async for event in runtime.run_stream("你好", web_search_options=required_options(), pause_memory=True)]

    events = asyncio.run(collect())
    result = events[-1].result
    assert result.status == "failed" and reason in result.content and "未核实" in result.content
    assert not any(event.type == "text_delta" and "已经联网查证" in event.delta for event in events)
    assert not model.requests
    if failure:
        assert [event.status for event in result.events if event.tool_name == SEARCH_TOOL_NAME] == ["failed"]


@pytest.mark.parametrize("reply", [APPROVE_OPTION_LABEL, DECLINE_OPTION_LABEL, "公开关键词"])
def test_required_mixed_approval_uses_only_confirmed_query(reply):
    search = Search()
    model = ScriptedModel([ModelResponse(content='{"steps":[{"tool_name":"search_library"}]}'),
                           ModelResponse(content="已有材料")])
    runtime = runtime_for(model, search, CountingTool("search_library"))
    paused = asyncio.run(runtime.run("查我的资料库里的项目", web_search_options=required_options(), pause_memory=True))
    assert paused.status == "waiting_user" and not search.sent
    assert paused.snapshot.web_search_options == required_options()
    pending = paused.snapshot.pending_search_queries[0]
    asyncio.run(runtime.run(reply, resume=paused.snapshot, pause_memory=True))
    expected = pending if reply == APPROVE_OPTION_LABEL else reply
    assert search.sent == ([] if reply == DECLINE_OPTION_LABEL else [(expected, required_options())])


@pytest.mark.parametrize("registered", [True, False])
def test_checkpoint_keeps_original_authorization_when_service_changes(registered):
    options = required_options()
    snapshot = AgentRunSnapshot(
        route_kind="web_search", needs_plan=False, resume_mode="checkpoint", web_search_options=options,
        allowed_tools=[SEARCH_TOOL_NAME], required_tools=[SEARCH_TOOL_NAME],
        messages=[AgentMessage(role="user", content="原问题")],
        task_initial_call=ToolCall(id="pending", name=SEARCH_TOOL_NAME, arguments={"query": "原问题"}),
    )
    search = Search("empty")
    model = ScriptedModel([ModelResponse(content="已核实")])
    runtime = runtime_for(model, search) if registered else runtime_for(model)
    result = asyncio.run(runtime.run("你好", resume=snapshot, web_search_options=WebSearchOptions(), pause_memory=True))
    assert search.sent == ([("原问题", options)] if registered else [])
    assert result.status == "failed" and "未核实" in result.content
    assert not model.requests


@pytest.mark.parametrize("completed", [False, True])
def test_checkpoint_uses_historical_conditions_without_repeating_completed_search(completed):
    options = required_options()
    original = AgentMessage(role="user", content="原问题", payload={"web_search_options": options.model_dump(mode="json")})
    receipt = AgentMessage(role="tool", tool_call_id="first", content="公开资料", payload={
        "tool_name": SEARCH_TOOL_NAME, "status": "done",
        "sources": [{"url": "https://example.com/source", "excerpt": "示例信息"}],
    })
    snapshot = AgentRunSnapshot(
        route_kind="web_search", needs_plan=False, resume_mode="checkpoint",
        allowed_tools=[SEARCH_TOOL_NAME], required_tools=[SEARCH_TOOL_NAME],
        messages=[original, receipt] if completed else [original], completed_tools=[SEARCH_TOOL_NAME] if completed else [],
    )
    search = Search()
    runtime = runtime_for(ScriptedModel([ModelResponse(content="示例信息[[web:W1]]")]), search)
    result = asyncio.run(runtime.run("继续", resume=snapshot, web_search_options=WebSearchOptions(), pause_memory=True))
    assert search.sent == ([] if completed else [("原问题", options)])
    assert result.status == "done"


@pytest.mark.parametrize("classification", [
    '{"kind":"conversation","sources":[],"web_verify_mode":"light","search_query":"公开关键词"}',
    '{"kind":"content_creation","expects_draft":true,"sources":[],"search_query":"公开关键词"}',
])
def test_required_search_survives_classifier_omission(classification):
    search = Search("empty")
    model = ScriptedModel([ModelResponse(content=classification), ModelResponse(content="直接回答")])
    result = asyncio.run(runtime_for(model, search).run(
        "怎样安排苏州两日游比较合理？", web_search_options=required_options(), pause_memory=True,
    ))
    assert search.sent == [("公开关键词", required_options())]
    assert result.status == "failed" and "未核实" in result.content


def test_required_single_character_cannot_be_silently_skipped():
    search = Search()
    model = ScriptedModel([ModelResponse(content='{"kind":"conversation","sources":[]}'), ModelResponse(content="直接回答")])
    result = asyncio.run(runtime_for(model, search).run("茶", web_search_options=required_options(), pause_memory=True))
    assert not search.sent and result.status == "failed" and "关键词" in result.content


def test_required_search_budget_cannot_fall_through_to_synthesis():
    search = Search()
    model = ScriptedModel([ModelResponse(content="已核实")])
    runtime = runtime_for(model, search, max_rounds=0)
    result = asyncio.run(runtime.run("你好", web_search_options=required_options(), pause_memory=True))
    assert not search.sent and not model.requests
    assert result.status == "failed" and "未核实" in result.content and "预算" in result.content


def test_required_unsupported_kernel_never_dispatches():
    async def collect():
        class Manager:
            def acquire(self, *args):
                pytest.fail("不支持强制联网时不应启动会话")

        kernel = DshKernelRuntime(Manager(), {})
        return [event async for event in kernel.run_stream("你好", web_search_options=required_options())]

    result = asyncio.run(collect())[-1].result
    assert result.status == "failed" and "强制联网" in result.content


@pytest.mark.parametrize("prompt", ["你好", "不要联网，直接回答"])
def test_auto_and_explicit_offline_remain_local(prompt):
    search = Search()
    model = ScriptedModel([ModelResponse(content="本地回答")] * 2)
    options = WebSearchOptions(enabled=True) if prompt == "你好" else required_options()
    result = asyncio.run(runtime_for(model, search).run(prompt, web_search_options=options, pause_memory=True))
    assert not search.sent and result.content == "本地回答"

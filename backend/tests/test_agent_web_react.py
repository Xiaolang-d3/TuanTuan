"""Replay web planning, bounded search and evidence decisions through the runtime."""
from __future__ import annotations

import asyncio
import json

import pytest

from app.agent.execution_budget import ExecutionLimits
from app.domain import AgentRunSnapshot, ModelResponse, ToolCall, ToolResult
from app.search_options import WebSearchOptions
from test_agent_runtime import FINAL_EVIDENCE_VERIFIED, CountingTool, ScriptedModel, WEB_PLAN, runtime_for, web_evidence_ready


GOAL = "帮我联网搜索可直接操作 SketchUp 模型的 AI 工具"
FIRST_QUERY = "SketchUp AI 生成功能"
FOLLOW_UP = "SketchUp AI 是否能修改现有模型 官方文档"
GAP = "还需核实是否能直接修改现有模型"
QUOTES = ("首份文档只说明可从描述生成示例模型。", "官方说明确认可以修改已打开模型中的几何体。")


class WebTool(CountingTool):
    def __init__(self):
        super().__init__("search_public_web")
        self.queries = []

    async def execute(self, arguments, context):
        self.queries.append(arguments["query"])
        number = len(self.queries)
        return ToolResult(ok=True, status="done", message="找到公开资料", data={
            "sources": [{"url": f"https://example.com/source-{number}", "excerpt": QUOTES[number - 1]}],
        })


@pytest.mark.parametrize("case", ["ready", "refine", "budget", "unsupported", "duplicate"])
def test_observations_drive_the_next_operation(case):
    search = WebTool()
    first = ModelResponse(tool_calls=[
        ToolCall(id="first", name="search_public_web", arguments={"query": FIRST_QUERY}),
        ToolCall(id="speculative", name="search_public_web", arguments={"query": "尚未检查就提出的补查"}),
    ])
    gap = ModelResponse(content=json.dumps({"action": "search", "gap": GAP,
                                           "query": FIRST_QUERY if case == "duplicate" else FOLLOW_UP}))
    reviews = {
        "ready": [web_evidence_ready(QUOTES[0])],
        "refine": [gap, web_evidence_ready(QUOTES[1], "W2")],
        "budget": [gap],
        "unsupported": [web_evidence_ready("证据里从未出现过的段落")],
        "duplicate": [gap],
    }[case]
    citation = "W2" if case == "refine" else "W1"
    model = ScriptedModel([WEB_PLAN, first, *reviews, ModelResponse(content=f"已查到公开说明。[[web:{citation}]]"),
                           FINAL_EVIDENCE_VERIFIED])
    runtime = runtime_for(model, search)
    if case == "budget":
        runtime._execution_limits = ExecutionLimits(max_web_search_calls=1)
    progress = []

    async def capture(item):
        if item.event:
            progress.append((item.event.tool_name, item.event.status))

    result = asyncio.run(runtime.run(GOAL, event_callback=capture, web_search_options=WebSearchOptions(enabled=True)))
    assert result.plan.expected_output and result.plan.success_criteria
    checks = [event for event in result.events if event.tool_name == "web_evidence_check"]
    assert [item.data["decision"] for item in checks] == {
        "ready": ["answer"], "refine": ["search", "answer"], "budget": ["partial"],
        "unsupported": ["partial"], "duplicate": ["partial"],
    }[case]
    assert search.queries == ([FIRST_QUERY, FOLLOW_UP] if case == "refine" else [FIRST_QUERY])
    assert progress.index(("agent_planner", "done")) < progress.index(("search_public_web", "running"))
    assert progress.index(("search_public_web", "done")) < progress.index(("web_evidence_check", "running"))
    assert progress.index(("web_evidence_check", "done")) < progress.index(("agent_finalizer", "running"))
    if case in {"ready", "refine"}:
        assert progress.index(("agent_finalizer", "running")) < progress.index(("agent_delivery_review", "running"))
        assert progress.index(("agent_delivery_review", "done")) < progress.index(("agent_finalizer", "done"))
        assert [event.status for event in result.events if event.tool_name == "agent_delivery_review"] == ["done"]
    else:
        assert not any(tool == "agent_delivery_review" for tool, _ in progress)
    assert all(not request.tools for request in model.requests[2:])
    assert f"https://example.com/source-{2 if case == 'refine' else 1}" in result.content
    if case in {"ready", "refine"}:
        assert result.status == "done"
    else:
        assert result.status == "failed" and result.stop_reason == "partial_result"
        assert "仍待核实" in result.content
        if case in {"budget", "duplicate"}:
            assert GAP in result.content


@pytest.mark.parametrize(("case", "issue"), [
    ("invalid", "invalid_review_response"),
    ("citation", "invalid_review_citation"),
    ("rejected", "review_action_rejected"),
    ("budget", "invalid_review_response"),
    ("duplicate", "invalid_review_response"),
    ("partial", None),
])
def test_planned_search_recovers_from_unusable_review(case, issue):
    plan = ModelResponse(content=json.dumps({
        "success_criteria": ["核实能否修改模型"],
        "steps": [
            {"id": "overview", "tool_name": "search_public_web", "title": "查基础功能"},
            {"id": "impact", "tool_name": "search_public_web", "title": "查修改能力", "depends_on": ["overview"],
             "search_query": FIRST_QUERY if case == "duplicate" else FOLLOW_UP},
            {"id": "optional", "tool_name": "search_public_web", "title": "有冲突时再补查"},
        ],
    }))
    first = ModelResponse(tool_calls=[ToolCall(id="first", name="search_public_web", arguments={"query": FIRST_QUERY})])
    continue_review = {"action": "continue", "step_id": "impact", "tool": "search_public_web",
                       "arguments": {"query": "另一条补查查询"}, "gap": GAP}
    review = {
        "citation": json.dumps({**continue_review, "support": [{"criterion": 1, "source_id": "W1", "quote": "无效原文"}]}),
        "rejected": json.dumps({**continue_review, "step_id": "unknown"}),
        "partial": json.dumps({"action": "partial", "gap": GAP}),
    }.get(case, "invalid")
    recovers = case in {"invalid", "citation", "rejected"}
    replies = [plan, first, ModelResponse(content=review)]
    if recovers:
        replies.append(web_evidence_ready(QUOTES[1], "W2"))
    replies.append(ModelResponse(content=f"核对结果。[[web:{'W2' if recovers else 'W1'}]]"))
    if recovers:
        replies.append(FINAL_EVIDENCE_VERIFIED)
    search = WebTool()
    runtime = runtime_for(ScriptedModel(replies), search)
    if case == "budget":
        runtime._execution_limits = ExecutionLimits(max_web_search_calls=1)
    result = asyncio.run(runtime.run(GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert search.queries == ([FIRST_QUERY, FOLLOW_UP] if recovers else [FIRST_QUERY])
    assert result.status == ("done" if recovers else "failed")
    assert [step.status for step in result.plan.steps] == ["done", "done" if recovers else "pending", "pending"]
    checks = [event.data for event in result.events if event.tool_name == "web_evidence_check"]
    assert checks[0].get("review_issue") == issue
    assert [check["decision"] for check in checks] == (["search", "answer"] if recovers else ["partial"])


@pytest.mark.parametrize("verdict", ['{"verified":false}', '{"verified":1}', 'invalid'])
def test_real_citation_does_not_clear_unsupported_final_facts(verdict):
    invented = "验收期限是周一，签收人是张三。[[web:W1]]"
    plan = ModelResponse(content=json.dumps({
        "expected_output": "验收结果", "success_criteria": ["核对期限", "核对签收人"],
        "steps": [{"tool_name": "search_public_web", "title": "查公告"}],
    }))
    misleading_review = ModelResponse(content=json.dumps({"action": "deliver", "support": [
        {"criterion": index, "source_id": "W1", "quote": QUOTES[0]} for index in (1, 2)
    ]}))
    first = ModelResponse(tool_calls=[ToolCall(id="first", name="search_public_web", arguments={"query": FIRST_QUERY})])
    model = ScriptedModel([plan, first, misleading_review, ModelResponse(content=invented), ModelResponse(content=verdict)])
    streamed = []

    async def capture(event):
        if event.type == "text_delta":
            streamed.append(event.delta)

    result = asyncio.run(runtime_for(model, WebTool()).run(
        GOAL, event_callback=capture, web_search_options=WebSearchOptions(enabled=True),
    ))
    audit = model.requests[-1]
    assert not audit.tools
    payload = json.loads(audit.messages[-1].content)
    assert payload["answer"] == invented and payload["excerpts"] == {"W1": QUOTES[0]}
    assert len(payload["criteria"]) == 2
    assert result.status == "failed" and result.stop_reason == "partial_result"
    assert QUOTES[0] in result.content and "张三" not in "".join(streamed)
    assert "张三" not in result.content and "未能通过证据核对" in result.content
    assert [event.status for event in result.events if event.tool_name == "agent_delivery_review"] == ["failed"]


def test_no_citable_excerpt_returns_a_limitation_without_synthesis():
    class EmptyEvidenceTool(CountingTool):
        async def execute(self, arguments, context):
            return ToolResult(ok=True, status="done", message="只取得来源名单", data={
                "sources": [{"url": "https://example.com/source-1", "title": "暂无原文"}],
            })

    search = EmptyEvidenceTool("search_public_web")
    first = ModelResponse(tool_calls=[ToolCall(id="first", name="search_public_web", arguments={"query": FIRST_QUERY})])
    model = ScriptedModel([WEB_PLAN, first, web_evidence_ready(QUOTES[0])])
    result = asyncio.run(runtime_for(model, search).run(GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert result.stop_reason == "partial_result"
    assert "没有可引用的公开证据" in result.content
    assert len(model.requests) == 3


@pytest.mark.parametrize("legacy_snapshot", [False, True])
def test_recovery_reuses_checkpointed_decision_and_sends_only_the_follow_up(monkeypatch, legacy_snapshot):
    search = WebTool()
    first = ModelResponse(tool_calls=[ToolCall(id="first", name="search_public_web", arguments={"query": FIRST_QUERY})])
    gap = ModelResponse(content=json.dumps({"action": "search", "gap": GAP, "query": FOLLOW_UP}))
    runtime = runtime_for(ScriptedModel([WEB_PLAN, first, gap]), search)
    snapshots = []

    class Interrupted(Exception):
        pass

    def interrupt_at_checkpoint(ctx, *, rounds_used):
        if ctx.events and ctx.events[-1].data.get("decision") == "search":
            snapshots.append(runtime._build_snapshot(ctx, rounds_used=rounds_used).model_dump_json())
            raise Interrupted

    monkeypatch.setattr(runtime, "_checkpoint_run", interrupt_at_checkpoint)
    asyncio.run(runtime.run(GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert search.queries == [FIRST_QUERY]
    data = json.loads(snapshots[0])
    if legacy_snapshot:
        data["plan"].pop("review_task_evidence", None)
        check = next(event for event in data.pop("task_review_events") if event["tool_name"] == "web_evidence_check")
        check["data"].pop("next_call")
        check["data"]["query"] = FOLLOW_UP
        data["web_evidence_checks"] = [check]
        observation = next(item["payload"] for item in data["messages"] if item["role"] == "tool")
        observation["query"] = observation.pop("observed_arguments")["query"]
        observation.pop("task_observation")
    snapshot = AgentRunSnapshot.model_validate(data)
    resumed_model = ScriptedModel([web_evidence_ready(QUOTES[1], "W2"), ModelResponse(content="已核实。[[web:W2]]"),
                                   FINAL_EVIDENCE_VERIFIED])
    result = asyncio.run(runtime_for(resumed_model, search).run(GOAL, resume=snapshot))
    assert result.status == "done" and "https://example.com/source-2" in result.content
    assert search.queries == [FIRST_QUERY, FOLLOW_UP]
    assert len(resumed_model.requests) == 3
    assert [event.data["decision"] for event in result.events if event.tool_name == "web_evidence_check"] == ["search", "answer"]


def test_planned_search_query_skips_first_round_model_dispatch():
    search = WebTool()
    planned = ModelResponse(content=json.dumps({
        "expected_output": "交付公开信息及来源",
        "success_criteria": ["来源支持核心问题"],
        "steps": [{"tool_name": "search_public_web", "title": "查找公开证据", "search_query": FIRST_QUERY}],
    }))
    model = ScriptedModel([planned, web_evidence_ready(QUOTES[0]), ModelResponse(content="已查到公开说明。[[web:W1]]"),
                           FINAL_EVIDENCE_VERIFIED])
    result = asyncio.run(runtime_for(model, search).run(GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert result.status == "done" and "https://example.com/source-1" in result.content
    assert search.queries == [FIRST_QUERY]
    assert len(model.requests) == 4


@pytest.mark.parametrize("bad_query", ["", "a"])
def test_planned_search_without_valid_query_falls_back_to_model_dispatch(bad_query):
    search = WebTool()
    planned = ModelResponse(content=json.dumps({
        "expected_output": "交付公开信息及来源",
        "success_criteria": ["来源支持核心问题"],
        "steps": [{"tool_name": "search_public_web", "title": "查找公开证据", "search_query": bad_query}],
    }))
    first = ModelResponse(tool_calls=[ToolCall(id="first", name="search_public_web", arguments={"query": FIRST_QUERY})])
    model = ScriptedModel([planned, first, web_evidence_ready(QUOTES[0]), ModelResponse(content="已查到公开说明。[[web:W1]]"),
                           FINAL_EVIDENCE_VERIFIED])
    result = asyncio.run(runtime_for(model, search).run(GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert result.status == "done"
    assert search.queries == [FIRST_QUERY]
    assert len(model.requests) == 5


def test_planned_initial_search_resume_does_not_duplicate_first_query(monkeypatch):
    search = WebTool()
    planned = ModelResponse(content=json.dumps({
        "expected_output": "交付公开信息及来源",
        "success_criteria": ["来源支持核心问题"],
        "steps": [{"tool_name": "search_public_web", "title": "查找公开证据", "search_query": FIRST_QUERY}],
    }))
    gap = ModelResponse(content=json.dumps({"action": "search", "gap": GAP, "query": FOLLOW_UP}))
    runtime = runtime_for(ScriptedModel([planned, gap]), search)
    snapshots = []

    class Interrupted(Exception):
        pass

    def interrupt_at_checkpoint(ctx, *, rounds_used):
        if ctx.events and ctx.events[-1].data.get("decision") == "search":
            snapshots.append(runtime._build_snapshot(ctx, rounds_used=rounds_used).model_dump_json())
            raise Interrupted

    monkeypatch.setattr(runtime, "_checkpoint_run", interrupt_at_checkpoint)
    asyncio.run(runtime.run(GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert search.queries == [FIRST_QUERY]
    snapshot = AgentRunSnapshot.model_validate_json(snapshots[0])
    resumed_model = ScriptedModel([web_evidence_ready(QUOTES[1], "W2"), ModelResponse(content="已核实。[[web:W2]]"),
                                   FINAL_EVIDENCE_VERIFIED])
    result = asyncio.run(runtime_for(resumed_model, search).run(GOAL, resume=snapshot))
    assert result.status == "done" and "https://example.com/source-2" in result.content
    assert search.queries == [FIRST_QUERY, FOLLOW_UP]
    assert len(resumed_model.requests) == 3
    assert [event.data["decision"] for event in result.events if event.tool_name == "web_evidence_check"] == ["search", "answer"]


def test_evidence_decision_allows_whitespace_normalized_quote():
    from app.agent.web_react import parse_evidence_decision
    from app.domain import AgentPlan, AgentPlanStep

    plan = AgentPlan(
        goal="查询门票",
        route="web_research",
        expected_output="门票价格",
        success_criteria=["确认门票价格"],
        steps=[AgentPlanStep(id="step-1", tool_name="search_public_web", risk="external_read", title="搜索")],
    )
    raw = json.dumps({
        "action": "deliver",
        "support": [{"criterion": 1, "source_id": "W1", "quote": "常规日 门票 475 元起"}],
    }, ensure_ascii=False)
    decision = parse_evidence_decision(raw, {"W1": "常规日\n门票   475 元起，提前购票更省心。"}, plan, legacy_web=False)
    assert decision.action == "deliver"
    assert decision.support == {1: ["W1"]}


def test_delivery_review_strips_plain_fence_and_cleans_fallback_excerpt():
    class CrawledWebTool(CountingTool):
        def __init__(self):
            super().__init__("search_public_web")

        async def execute(self, arguments, context):
            return ToolResult(ok=True, status="done", message="找到公开资料", data={
                "sources": [{
                    "url": "https://example.com/guide",
                    "title": "上海迪士尼攻略",
                    "excerpt": "Title: 上海迪士尼攻略 . ### 01 景区概览 . 常规日门票约 475 元起。",
                }],
            })

    plan = ModelResponse(content=json.dumps({
        "expected_output": "攻略",
        "success_criteria": ["核对门票价格"],
        "steps": [{"tool_name": "search_public_web", "title": "查攻略"}],
    }))
    first = ModelResponse(tool_calls=[ToolCall(id="first", name="search_public_web", arguments={"query": "迪士尼攻略"})])
    review = ModelResponse(content=json.dumps({
        "action": "deliver",
        "support": [{"criterion": 1, "source_id": "W1", "quote": "常规日门票约 475 元起"}],
    }))
    model = ScriptedModel([
        plan,
        first,
        review,
        ModelResponse(content="门票约 475 元起。[[web:W1]]"),
        ModelResponse(content="```\n{\"verified\": false}\n```"),
    ])
    result = asyncio.run(runtime_for(model, CrawledWebTool()).run(
        "帮我联网搜索迪士尼攻略", web_search_options=WebSearchOptions(enabled=True),
    ))
    assert result.status == "failed" and result.stop_reason == "partial_result"
    assert "**上海迪士尼攻略**：01 景区概览 常规日门票约 475 元起。" in result.content
    assert "Title:" not in result.content
    assert "###" not in result.content


def test_multi_source_fallback_renders_structured_cards_with_citations():
    class MultiSourceWebTool(CountingTool):
        def __init__(self):
            super().__init__("search_public_web")

        async def execute(self, arguments, context):
            return ToolResult(ok=True, status="done", message="找到公开资料", data={
                "sources": [
                    {
                        "url": "https://example.com/tickets",
                        "title": "上海迪士尼门票攻略",
                        "excerpt": "Title: 上海迪士尼门票攻略 . ### 01 票价 . 常规日门票约 475 元起。",
                    },
                    {
                        "url": "https://example.com/zootopia",
                        "title": "疯狂动物城热力追踪实测",
                        "excerpt": "Title: 疯狂动物城热力追踪实测 . ### 02 项目 . 建议开园后第一时间前往。",
                    },
                ],
            })

    plan = ModelResponse(content=json.dumps({
        "expected_output": "攻略",
        "success_criteria": ["核对门票与热力追踪"],
        "steps": [{"tool_name": "search_public_web", "title": "查攻略"}],
    }))
    first = ModelResponse(tool_calls=[ToolCall(id="first", name="search_public_web", arguments={"query": "迪士尼攻略"})])
    review = ModelResponse(content=json.dumps({
        "action": "deliver",
        "support": [
            {"criterion": 1, "source_id": "W1", "quote": "常规日门票约 475 元起"},
            {"criterion": 1, "source_id": "W2", "quote": "建议开园后第一时间前往"},
        ],
    }))
    model = ScriptedModel([
        plan,
        first,
        review,
        ModelResponse(content="综合门票与项目建议。[[web:W1]][[web:W2]]"),
        ModelResponse(content='{"verified": false}'),
    ])
    result = asyncio.run(runtime_for(model, MultiSourceWebTool()).run(
        "帮我联网搜索迪士尼攻略", web_search_options=WebSearchOptions(enabled=True),
    ))
    assert result.status == "failed" and result.stop_reason == "partial_result"
    assert "```cards" in result.content
    assert "已核对来源摘要" in result.content
    assert "https://example.com/tickets" in result.content
    assert "https://example.com/zootopia" in result.content

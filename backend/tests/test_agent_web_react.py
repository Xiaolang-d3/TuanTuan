"""Replay web planning, bounded search and evidence decisions through the runtime."""
from __future__ import annotations

import asyncio
import json

import pytest

from app.agent.execution_budget import ExecutionLimits
from app.agent.run_cancellation import RunCancellationRequested
from app.agent.run_store import AgentRunStore, RunClaimConflict
from app.db import init_db
from app.domain import AgentMessage, AgentRunSnapshot, ModelResponse, ToolCall, ToolResult
from app.models import ModelProviderError
from app.search_options import WebSearchOptions
from test_agent_runtime import FINAL_EVIDENCE_VERIFIED, CountingTool, ScriptedModel, WEB_PLAN, runtime_for, web_evidence_ready


GOAL = "帮我联网搜索可直接操作 SketchUp 模型的 AI 工具"
FIRST_QUERY = "SketchUp AI 生成功能"
FOLLOW_UP = "SketchUp AI 是否能修改现有模型 官方文档"
GAP = "还需核实是否能直接修改现有模型"
QUOTES = ("首份文档只说明可从描述生成示例模型。", "官方说明确认可以修改已打开模型中的几何体。")


class WebTool(CountingTool):
    def __init__(self, quotes=QUOTES):
        super().__init__("search_public_web")
        self.quotes = quotes
        self.queries = []

    async def execute(self, arguments, context):
        self.queries.append(arguments["query"])
        number = len(self.queries)
        return ToolResult(ok=True, status="done", message="找到公开资料", data={
            "sources": [{"url": f"https://example.com/source-{number}", "excerpt": self.quotes[number - 1]}],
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
    searches = [event for event in result.events if event.tool_name == "search_public_web"]
    assert searches[-1].data["step_id"] == result.plan.steps[1].id
    assert [step.status for step in result.plan.steps] == ["done", "done"]
    assert result.status == "done" and "https://example.com/source-2" in result.content
    assert search.queries == [FIRST_QUERY, FOLLOW_UP]
    assert len(resumed_model.requests) == 3
    assert [event.data["decision"] for event in result.events if event.tool_name == "web_evidence_check"] == ["search", "answer"]


@pytest.mark.parametrize("beta_verified", [True, False])
def test_two_revisions_keep_verified_alpha_and_stop_after_four_queries(beta_verified):
    queries = ["Alpha 手册", "Beta 手册", "Alpha 条款", "Beta 条款"]
    quotes = ["Alpha 提到离线模式", "Beta 提到阅读模式", "Alpha 支持离线编辑",
              "Beta 仅能离线阅读" if beta_verified else "Beta 未提供条款"]
    search = WebTool(quotes)
    planned = {"success_criteria": ["Alpha 编辑能力", "Beta 编辑能力"], "steps": [
        {"id": name, "criterion_id": f"evidence:{i + 1}", "tool_name": "search_public_web",
         "title": query, "search_query": query}
        for i, (name, query) in enumerate(zip(("alpha", "beta"), queries[:2], strict=True))
    ]}
    # 首轮两条独立检索并行执行，共用一次复核。
    decisions = [{"action": "replan", "step_id": target, "tool": "search_public_web",
                  "arguments": {"query": query}, "gap": f"待核实 {target}"}
                 for target, query in zip(("alpha", "beta"), queries[2:], strict=True)]
    decisions[-1]["support"] = [{"criterion": 1, "source_id": "W3", "quote": quotes[2]}]
    # 第四轮只给新增的依据，已通过复核的 Alpha 仍应保留。
    decisions.append({"action": "deliver", "support": [{"criterion": 2, "source_id": "W4", "quote": quotes[3]}]}
                     if beta_verified else {"action": "partial", "gap": "Beta 未核实"})
    answer = quotes[2] + "[[web:W3]]" + (quotes[3] + "[[web:W4]]" if beta_verified else "")
    model = ScriptedModel([*(ModelResponse(content=json.dumps(item)) for item in [planned, *decisions]),
                           ModelResponse(content=answer), FINAL_EVIDENCE_VERIFIED])
    result = asyncio.run(runtime_for(model, search).run(GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert search.queries == queries
    assert result.plan.revision == 2
    calls = [event for event in result.events if event.tool_name == "search_public_web" and event.status == "done"]
    assert [event.data["step_id"] for event in calls] == [step.id for step in result.plan.steps]
    assert len({event.tool_call_id for event in calls}) == 4
    assert [step.criterion_id for step in result.plan.steps] == ["evidence:1", "evidence:2"] * 2
    assert result.status == ("done" if beta_verified else "failed")
    assert "https://example.com/source-3" in result.content
    if not beta_verified:
        assert result.stop_reason == "partial_result" and "Beta 未核实" in result.content


def test_review_with_complete_support_stops_unnecessary_follow_up():
    search = WebTool()
    review = ModelResponse(content=json.dumps({"action": "search", "gap": "再查一次", "query": FOLLOW_UP,
        "support": [{"criterion": 1, "source_id": "W1", "quote": QUOTES[0]}]}))
    model = ScriptedModel([WEB_PLAN, ModelResponse(tool_calls=[ToolCall(id="first", name="search_public_web",
                            arguments={"query": FIRST_QUERY})]), review,
                           ModelResponse(content="仅能生成示例。[[web:W1]]"), FINAL_EVIDENCE_VERIFIED])
    result = asyncio.run(runtime_for(model, search).run(GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert search.queries == [FIRST_QUERY]
    assert result.status == "done" and result.plan.revision == 0


@pytest.fixture
def replan_run(tmp_path):
    db_path = tmp_path / "replan.db"
    init_db(db_path)
    planned = ModelResponse(content=json.dumps({
        "success_criteria": ["核实能否修改现有模型"],
        "steps": [
            {"id": "overview", "tool_name": "search_public_web", "title": "查基础功能", "search_query": FIRST_QUERY},
            {"id": "edit", "tool_name": "search_public_web", "title": "查修改能力", "depends_on": ["overview"]},
        ],
    }))
    replan = ModelResponse(content=json.dumps({
        "action": "replan", "step_id": "edit", "criterion_id": "evidence:1", "title": "查官方编辑说明",
        "tool": "search_public_web", "arguments": {"query": FOLLOW_UP}, "gap": GAP,
    }))
    search = WebTool()
    runtime = runtime_for(ScriptedModel([planned, replan]), search)
    store = AgentRunStore(db_path)
    runtime._run_store = store
    return runtime, store, search


async def _stream_replan(runtime, published, *, reconnect=False):
    async for item in runtime.run_stream(
        GOAL, run_id="replan", web_search_options=WebSearchOptions(enabled=True), expect_interrupted=reconnect,
    ):
        if item.event:
            published.append(item.event)
        if item.result:
            return item.result


@pytest.mark.parametrize("interruption", ["checkpoint", "receipt"])
def test_replan_reconnect_executes_follow_up_once(replan_run, monkeypatch, interruption):
    runtime, store, search = replan_run
    checkpoint = store.checkpoint
    record = store.record_tool_result

    # 模拟写入已提交但调用方尚未收到返回值时断流，不能提前发布修订或重复派发补查。
    def disconnect_after_checkpoint(run_id, snapshot):
        saved = checkpoint(run_id, snapshot)
        if saved and snapshot.plan.revision == 1:
            raise asyncio.CancelledError
        return saved

    def disconnect_after_receipt(run_id, fingerprint, result, *, attempt):
        saved = record(run_id, fingerprint, result, attempt=attempt)
        if saved and len(search.queries) == 2:
            raise asyncio.CancelledError
        return saved

    if interruption == "checkpoint":
        monkeypatch.setattr(store, "checkpoint", disconnect_after_checkpoint)
    if interruption == "receipt":
        monkeypatch.setattr(store, "record_tool_result", disconnect_after_receipt)
    published = []
    assert asyncio.run(_stream_replan(runtime, published)) is None
    assert store.get_run("replan")["status"] == "interrupted"
    if interruption == "checkpoint":
        assert search.queries == [FIRST_QUERY]
        assert not any(event.data.get("plan", {}).get("revision") for event in published)
    if interruption == "receipt":
        assert search.queries == [FIRST_QUERY, FOLLOW_UP]
        assert [row["status"] for row in store.list_tool_executions("replan")] == ["done", "done"]

    reopened = AgentRunStore(store.db_path)
    snapshot = reopened.load_checkpoint("replan")
    assert snapshot.plan.revision == snapshot.execution_budget.revision_attempts == 1
    assert snapshot.execution_budget.tool_calls == snapshot.execution_budget.web_search_calls == 1
    check = next(item for item in snapshot.task_review_events if item.tool_name == "web_evidence_check")
    assert check.data["decision"] == "replan"
    pending = check.data["next_call"]
    assert pending["arguments"]["query"] == FOLLOW_UP
    model = ScriptedModel([web_evidence_ready(QUOTES[1], "W2"), ModelResponse(content="已核实。[[web:W2]]"),
                           FINAL_EVIDENCE_VERIFIED])
    resumed = runtime_for(model, search)
    resumed._run_store = reopened
    budgets = []
    save = reopened.checkpoint

    def track_budget(run_id, snapshot):
        budgets.append(snapshot.execution_budget)
        return save(run_id, snapshot)

    monkeypatch.setattr(reopened, "checkpoint", track_budget)
    result = asyncio.run(_stream_replan(resumed, [], reconnect=True))
    assert result.status == "done" and "https://example.com/source-2" in result.content
    assert len(model.requests) == 3
    assert search.queries == [FIRST_QUERY, FOLLOW_UP]
    assert result.plan.revision == budgets[-1].revision_attempts == 1
    assert budgets[-1].tool_calls == budgets[-1].web_search_calls == 2
    assert [step.status for step in result.plan.steps] == ["done", "done"]
    receipts = reopened.list_tool_executions("replan")
    assert [item["attempt_count"] for item in receipts] == [1, 1]
    assert receipts[1]["tool_call_id"] == pending["id"]


@pytest.mark.parametrize("stop", ["cancel", "lost_claim"])
def test_replan_stop_prevents_follow_up(replan_run, monkeypatch, stop):
    runtime, store, search = replan_run
    checkpoint = store.checkpoint
    saved = []

    def stop_at_revision(run_id, snapshot):
        if not snapshot.plan.revision:
            return checkpoint(run_id, snapshot)
        if stop == "lost_claim":
            store.interrupt_run(run_id)
        saved.append(checkpoint(run_id, snapshot))
        if stop == "cancel":
            store.request_cancel(run_id)
        return saved[-1]

    monkeypatch.setattr(store, "checkpoint", stop_at_revision)
    published = []
    if stop == "lost_claim":
        with pytest.raises(RunClaimConflict):
            asyncio.run(_stream_replan(runtime, published))
        assert saved == [False]
        assert not any(event.data.get("plan", {}).get("revision") for event in published)
        assert store.load_checkpoint("replan").plan.revision == 0
    if stop == "cancel":
        result = asyncio.run(_stream_replan(runtime, published))
        assert saved == [True]
        assert result.status == "cancelled"
    assert search.queries == [FIRST_QUERY]
    assert len(store.list_tool_executions("replan")) == 1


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
    # 复核模型把中文引号和全角逗号写成半角时，原文仍可定位。
    raw = json.dumps({
        "action": "deliver",
        "support": [{"criterion": 1, "source_id": "W1", "quote": '反派"毁灭博士",罗素兄弟执导'}],
    }, ensure_ascii=False)
    decision = parse_evidence_decision(raw, {"W1": "唐尼出演终极反派“毁灭博士”，罗素兄弟执导。"}, plan, legacy_web=False)
    assert decision.support == {1: ["W1"]} and not decision.issue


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
    assert '"title": "上海迪士尼攻略"' in result.content
    assert '"summary": "01 景区概览 常规日门票约 475 元起。"' in result.content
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
    payload = json.loads(result.content.split("```cards\n")[1].split("\n```")[0])
    assert payload["title"] == "来源摘录" and payload["layout"] == "sources"
    assert [item["sourceUrl"] for item in payload["items"]] == [
        "https://example.com/tickets", "https://example.com/zootopia",
    ]
    assert "来源链接" not in result.content


@pytest.mark.parametrize("draft", [
    "首份文档说明可从描述生成示例模型。[W1]",
    "首份文档说明可从描述生成示例模型。[官方说明](https://example.com/source-1)",
])
def test_delivery_citation_normalizes_bracket_variants_and_direct_source_links(draft):
    model = ScriptedModel([
        WEB_PLAN,
        ModelResponse(tool_calls=[ToolCall(id="first", name="search_public_web", arguments={"query": FIRST_QUERY})]),
        web_evidence_ready(QUOTES[0]),
        ModelResponse(content=draft),
        FINAL_EVIDENCE_VERIFIED,
    ])
    result = asyncio.run(runtime_for(model, WebTool()).run(GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert result.status == "done"
    assert "https://example.com/source-1" in result.content


def test_delivery_citation_repairs_missing_citation_once_before_review():
    draft = "首份文档说明可从描述生成示例模型。"
    patch = json.dumps({
        "verified": True,
        "patches": [{"action": "cite_after", "target": draft, "source_id": "C1", "quote": QUOTES[0]}],
    }, ensure_ascii=False)
    model = ScriptedModel([
        WEB_PLAN,
        ModelResponse(tool_calls=[ToolCall(id="first", name="search_public_web", arguments={"query": FIRST_QUERY})]),
        web_evidence_ready(QUOTES[0]),
        ModelResponse(content=draft),
        ModelResponse(content=patch),
        FINAL_EVIDENCE_VERIFIED,
    ])
    result = asyncio.run(runtime_for(model, WebTool()).run(GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert result.status == "done"
    assert draft in result.content
    assert "https://example.com/source-1" in result.content
    assert len(model.requests) == 6


def test_delivery_review_distinguishes_incomplete_and_timeout_from_unsupported_fact():
    # 1. incomplete：剥离未核实段落并保留已核实结论与缺口提示。
    incomplete_verdict = json.dumps({
        "verified": False,
        "reason": "incomplete",
        "gap": "未核实具体售价",
        "verified_blocks": [1],
    }, ensure_ascii=False)
    draft = "首份文档说明可从描述生成示例模型。[[web:W1]]\n\n目前官方活动价为 199 元。"
    model_incomplete = ScriptedModel([
        WEB_PLAN,
        ModelResponse(tool_calls=[ToolCall(id="first", name="search_public_web", arguments={"query": FIRST_QUERY})]),
        web_evidence_ready(QUOTES[0]),
        ModelResponse(content=draft),
        ModelResponse(content=incomplete_verdict),
    ])
    res_incomplete = asyncio.run(runtime_for(model_incomplete, WebTool()).run(
        GOAL, web_search_options=WebSearchOptions(enabled=True),
    ))
    assert res_incomplete.status == "failed" and res_incomplete.stop_reason == "partial_result"
    assert "首份文档说明可从描述生成示例模型" in res_incomplete.content
    assert "199 元" not in res_incomplete.content
    assert "仍待核实：未核实具体售价" in res_incomplete.content

    # 2. 超时只能回到可追溯的来源摘录。
    model_timeout = ScriptedModel([
        WEB_PLAN,
        ModelResponse(tool_calls=[ToolCall(id="first", name="search_public_web", arguments={"query": FIRST_QUERY})]),
        web_evidence_ready(QUOTES[0]),
        ModelResponse(content="签收人是张三。[[web:W1]]\n\n没有引用的猜测段落。"),
        TimeoutError("delivery review timeout"),
    ])
    res_timeout = asyncio.run(runtime_for(model_timeout, WebTool()).run(
        GOAL, web_search_options=WebSearchOptions(enabled=True),
    ))
    assert res_timeout.status == "failed" and res_timeout.stop_reason == "partial_result"
    assert QUOTES[0] in res_timeout.content
    assert "张三" not in res_timeout.content
    assert "没有引用的猜测段落" not in res_timeout.content
    assert "核验超时" in res_timeout.content

    # 3. unsupported_fact：明确编造继续坚决拦截并回退为原文摘录。
    fabricated = json.dumps({
        "verified": False,
        "reason": "unsupported_fact",
        "gap": "虚构签收人张三",
    }, ensure_ascii=False)
    model_fabricated = ScriptedModel([
        WEB_PLAN,
        ModelResponse(tool_calls=[ToolCall(id="first", name="search_public_web", arguments={"query": FIRST_QUERY})]),
        web_evidence_ready(QUOTES[0]),
        ModelResponse(content="签收人是张三。[[web:W1]]"),
        ModelResponse(content=fabricated),
    ])
    res_fabricated = asyncio.run(runtime_for(model_fabricated, WebTool()).run(
        GOAL, web_search_options=WebSearchOptions(enabled=True),
    ))
    assert res_fabricated.status == "failed" and res_fabricated.stop_reason == "partial_result"
    assert "张三" not in res_fabricated.content
    assert QUOTES[0] in res_fabricated.content


@pytest.mark.parametrize("failure", [
    TimeoutError("evidence review timeout"), ModelProviderError("service_unavailable", "暂时不可用", retryable=True),
])
def test_transient_evidence_review_failure_is_retried_once_before_drafting(failure):
    draft = "首份文档说明可从描述生成示例模型。[[web:W1]]"
    model = ScriptedModel([
        WEB_PLAN,
        ModelResponse(tool_calls=[ToolCall(id="first", name="search_public_web", arguments={"query": FIRST_QUERY})]),
        failure,
        web_evidence_ready(QUOTES[0]),
        ModelResponse(content=draft),
        FINAL_EVIDENCE_VERIFIED,
    ])
    result = asyncio.run(runtime_for(model, WebTool()).run(GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert result.status == "done" and "首份文档说明可从描述生成示例模型" in result.content


@pytest.mark.parametrize("failures,gap", [
    ([TimeoutError("evidence review timeout"), TimeoutError("evidence review timeout")], "来源复核超时"),
    ([ModelProviderError("invalid_request", "请求无效")], "来源复核服务暂时不可用"),
])
def test_unrecoverable_evidence_review_keeps_source_excerpts_without_extra_attempts(failures, gap):
    model = ScriptedModel([
        WEB_PLAN,
        ModelResponse(tool_calls=[ToolCall(id="first", name="search_public_web", arguments={"query": FIRST_QUERY})]),
        *failures,
    ])
    result = asyncio.run(runtime_for(model, WebTool()).run(GOAL, web_search_options=WebSearchOptions(enabled=True)))
    assert result.status == "failed" and result.stop_reason == "partial_result"
    assert gap in result.content and QUOTES[0] in result.content
    assert not model.responses


GAP_FOLLOW_UP = "继续核实上次未确认的信息"
GAP_HISTORY = [
    AgentMessage(role="user", content=GOAL),
    AgentMessage(role="assistant", content="> 仍待核实：来源支持核心问题。来源复核超时。",
                 payload={"optional_history": True, "previous_web_query": FIRST_QUERY}),
]
GAP_CLASSIFICATION = ModelResponse(content=json.dumps(
    {"kind": "web_search", "sources": ["public_web"], "web_verify_mode": "light", "search_query": "可修改现有模型"},
    ensure_ascii=False,
))


def test_gap_follow_up_reviews_evidence_without_strict_citation_rewrite():
    model = ScriptedModel([
        GAP_CLASSIFICATION, web_evidence_ready(QUOTES[0]),
        ModelResponse(content="首份文档说明可从描述生成示例模型。[[web:W1]]"), FINAL_EVIDENCE_VERIFIED,
    ])
    tool = WebTool()
    result = asyncio.run(runtime_for(model, tool).run(
        GAP_FOLLOW_UP, history=GAP_HISTORY, web_search_options=WebSearchOptions(enabled=True),
    ))
    assert result.status == "done", result.error
    assert FIRST_QUERY.split()[0] in tool.queries[0]
    assert not any(event.tool_name == "citation_validator" for event in result.events)
    assert not any(message.payload.get("citation_repair") for request in model.requests for message in request.messages)


def test_resumed_gap_follow_up_keeps_evidence_review_mode():
    snapshots = []
    first = ScriptedModel([GAP_CLASSIFICATION, RunCancellationRequested()])
    runtime = runtime_for(first, WebTool())
    runtime._checkpoint_run = lambda ctx, rounds_used: snapshots.append(runtime._build_snapshot(ctx, rounds_used=rounds_used))
    asyncio.run(runtime.run(GAP_FOLLOW_UP, history=GAP_HISTORY, web_search_options=WebSearchOptions(enabled=True)))
    restored = AgentRunSnapshot.model_validate_json(snapshots[-1].model_dump_json())
    assert restored.verify_web_claims is False
    model = ScriptedModel([
        web_evidence_ready(QUOTES[0]), ModelResponse(content="首份文档说明可从描述生成示例模型。[[web:W1]]"),
        FINAL_EVIDENCE_VERIFIED,
    ])
    result = asyncio.run(runtime_for(model, WebTool()).run(GAP_FOLLOW_UP, resume=restored))
    assert result.status == "done", result.error
    assert not any(event.tool_name == "citation_validator" for event in result.events)


def test_streaming_web_citation_buffer_resolves_split_tokens_and_preserves_code():
    from app.agent.citations import StreamingWebCitationBuffer

    sources = {"W1": "https://example.com/a", "W2": "https://example.com/b"}
    buf = StreamingWebCitationBuffer(sources)
    chunks = [
        "推荐方案[[web:",
        "W1]]，补充[W",
        "2]与[保留](https://example.com/a)，",
        "以及\n```\ncode [W1]\n```\n结束",
    ]
    out = "".join(buf.push(chunk) for chunk in chunks) + buf.flush()
    assert out == (
        "推荐方案[来源](<https://example.com/a>)，补充[来源](<https://example.com/b>)与[保留](https://example.com/a)，"
        "以及\n```\ncode [W1]\n```\n结束"
    )


def test_streaming_web_links_are_filtered_in_every_chunk():
    from app.agent.citations import StreamingWebCitationBuffer, render_light_web_answer

    sources = {"W1": "https://example.com/guide?x=1&y=2"}
    text = (
        "已找到公开资料。[[web:W1]]\n\n"
        "[伪造官网](https://fake.example/guide) <https://fake.example/other>\n\n"
        "裸地址 https://fake.example/bare 和 www.fake.example\n\n"
        "[参考][fake]\n\n[fake]: https://fake.example/reference\n\n"
        "[其他站点](//fake.example/relative) [https://fake.example/label](https://fake.example/target)\n\n"
        "[实体链接](\nhttps&#58;&#47;&#47;fake.example/entity\n)\n\n"
        "[真实页面](https://example.com/guide?x=1&amp;y=2)"
    )
    buffer = StreamingWebCitationBuffer(sources)
    fragments = [buffer.push(char) for char in text]
    fragments.append(buffer.flush())
    emitted = "".join(fragments)
    assert "fake.example" not in emitted
    assert any("已找到公开资料" in fragment for fragment in fragments[:-1])
    assert "伪造官网" in emitted
    assert "[来源](<https://example.com/guide?x=1&amp;y=2>)" in emitted
    assert emitted == render_light_web_answer(text, sources)


@pytest.mark.parametrize("goal", [
    "帮我推荐一款便携喂食器，同时查准今天的到手价",
    "推荐一家上市公司，给我最新财报的营收数据",
    "推荐办理方案，列出最新政策和生效日期",
])
def test_strict_evidence_signals_override_light_classification(goal):
    classified = ModelResponse(content=json.dumps({
        "kind": "web_search", "sources": ["public_web"], "web_verify_mode": "light",
        "search_query": FIRST_QUERY,
    }))
    model = ScriptedModel([
        classified, web_evidence_ready(QUOTES[0]),
        ModelResponse(content=f"{QUOTES[0]}[[web:W1]]"), FINAL_EVIDENCE_VERIFIED,
    ])
    search = WebTool()
    result = asyncio.run(runtime_for(model, search).run(goal, web_search_options=WebSearchOptions(enabled=True)))
    assert result.status == "done"
    assert search.queries == [FIRST_QUERY]
    assert any(event.tool_name == "web_evidence_check" for event in result.events)
    assert any(event.tool_name == "agent_delivery_review" and event.status == "done" for event in result.events)

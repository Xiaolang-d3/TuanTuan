"""公开检索只并发派发计划已明确的独立步骤。"""
import asyncio
import json

import pytest

from app.agent.egress_policy import SEARCH_TOOL_NAME
from app.agent.execution_budget import ExecutionLimits
from app.agent.run_store import AgentRunStore
from app.agent.runtime import _tool_call_fingerprint
from app.db import init_db
from app.domain import AgentRunSnapshot, ModelResponse, ToolCall, ToolResult
from app.search_options import WebSearchOptions
from test_agent_runtime import CountingTool, FINAL_EVIDENCE_VERIFIED, ScriptedModel, runtime_for, web_evidence_ready


GOAL = "帮我联网搜索可直接操作 SketchUp 模型的 AI 工具"
FIRST = "SketchUp Alpha 官方说明"
SECOND = "SketchUp Beta 官方说明"
OPTIONS = WebSearchOptions(enabled=True)


def _plan(*, second=SECOND, depends=False, third=False):
    steps = [
        {"id": "alpha", "tool_name": SEARCH_TOOL_NAME, "title": "查 Alpha", "search_query": FIRST},
        {"id": "beta", "tool_name": SEARCH_TOOL_NAME, "title": "查 Beta", "search_query": second,
         "depends_on": ["alpha"] if depends else []},
    ]
    if third:
        steps.append({"id": "gamma", "tool_name": SEARCH_TOOL_NAME, "title": "查 Gamma", "search_query": "Gamma 官方说明"})
    return ModelResponse(content=json.dumps({"steps": steps, "success_criteria": ["核实工具能力"]}))


class _Search(CountingTool):
    def __init__(self):
        super().__init__(SEARCH_TOOL_NAME)
        self.queries = []

    async def execute(self, arguments, context):
        query = arguments["query"]
        self.queries.append(query)
        return ToolResult(ok=True, status="done", message=query, data={"sources": [{
            "url": "https://example.com/" + query.split()[1], "excerpt": query,
        }]})


class _Interrupted(Exception):
    pass


def _stop_at_checkpoint(runtime, monkeypatch, *, after=1):
    def checkpoint(ctx, *, rounds_used):
        if rounds_used == after:
            raise _Interrupted(runtime._build_snapshot(ctx, rounds_used=after).model_dump_json())

    monkeypatch.setattr(runtime, "_checkpoint_run", checkpoint)
    with pytest.raises(_Interrupted) as interrupted:
        asyncio.run(runtime.run(GOAL, web_search_options=OPTIONS))
    return AgentRunSnapshot.model_validate_json(interrupted.value.args[0])


def test_independent_queries_overlap_but_receipts_and_resume_keep_plan_order(monkeypatch):
    beta_finished = asyncio.Event()

    class Reversed(_Search):
        async def execute(self, arguments, context):
            if arguments["query"] == FIRST:
                await asyncio.wait_for(beta_finished.wait(), timeout=1)
            result = await super().execute(arguments, context)
            beta_finished.set()
            return result

    search = Reversed()
    runtime = runtime_for(ScriptedModel([_plan()]), search)
    snapshot = _stop_at_checkpoint(runtime, monkeypatch)
    assert search.queries == [SECOND, FIRST]
    assert snapshot.execution_budget.tool_calls == snapshot.execution_budget.web_search_calls == 2
    assert [step.status for step in snapshot.plan.steps] == ["done", "done"]
    receipts = [message for message in snapshot.messages if message.role == "tool"]
    assert [(item.payload["step_id"], item.content) for item in receipts] == [("alpha", FIRST), ("beta", SECOND)]
    assert len({item.tool_call_id for item in receipts}) == 2
    declared = next(item.payload["tool_calls"] for item in snapshot.messages if item.payload.get("tool_calls"))
    assert [call["id"] for call in declared] == [item.tool_call_id for item in receipts]
    model = ScriptedModel([web_evidence_ready(SECOND, "W2"), ModelResponse(content="Beta 官方说明。[[web:W2]]"),
                           FINAL_EVIDENCE_VERIFIED])
    result = asyncio.run(runtime_for(model, search).run(GOAL, resume=snapshot))
    assert result.status == "done" and "https://example.com/Beta" in result.content
    assert search.queries == [SECOND, FIRST]


@pytest.mark.parametrize("plan,limits,count", [
    (_plan(third=True), ExecutionLimits(), 2),
    (_plan(second="  SKETCHUP  alpha 官方说明 "), ExecutionLimits(), 1),
    (_plan(), ExecutionLimits(max_web_search_calls=1), 1),
    (_plan(), ExecutionLimits(max_tool_calls=1), 1),
    (_plan(), ExecutionLimits(max_searches_without_progress=1), 1),
])
def test_first_batch_respects_query_identity_and_remaining_budget(monkeypatch, plan, limits, count):
    search = _Search()
    runtime = runtime_for(ScriptedModel([plan]), search)
    runtime._execution_limits = limits
    snapshot = _stop_at_checkpoint(runtime, monkeypatch)
    assert search.queries == [FIRST, SECOND][:count]
    assert snapshot.execution_budget.web_search_calls == count
    assert snapshot.plan.steps[-1].status == "pending"


def test_dependency_requires_review_before_second_query():
    search = _Search()
    review = ModelResponse(content=json.dumps({"action": "continue", "step_id": "beta", "tool": SEARCH_TOOL_NAME,
                                               "arguments": {"query": SECOND}, "gap": "需要查 Beta"}))
    model = ScriptedModel([_plan(depends=True), review, web_evidence_ready(SECOND, "W2"),
                           ModelResponse(content="Beta 官方说明。[[web:W2]]"), FINAL_EVIDENCE_VERIFIED])
    result = asyncio.run(runtime_for(model, search).run(GOAL, web_search_options=OPTIONS))
    assert search.queries == [FIRST, SECOND]
    assert [event.tool_name for event in result.events if event.tool_name in {SEARCH_TOOL_NAME, "web_evidence_check"}] == [
        SEARCH_TOOL_NAME, "web_evidence_check", SEARCH_TOOL_NAME, "web_evidence_check",
    ]


def test_search_timeout_keeps_other_receipt(monkeypatch):
    class Timeout(_Search):
        async def execute(self, arguments, context):
            if arguments["query"] == FIRST:
                raise asyncio.TimeoutError
            return await super().execute(arguments, context)

    runtime = runtime_for(ScriptedModel([_plan()]), Timeout())
    snapshot = _stop_at_checkpoint(runtime, monkeypatch)
    assert [step.status for step in snapshot.plan.steps] == ["failed", "done"]
    receipts = [message for message in snapshot.messages if message.role == "tool"]
    assert receipts[0].payload["error"]["code"] == "tool_timeout"
    assert receipts[1].payload["sources"][0]["excerpt"] == SECOND


def test_resume_with_query_approval_never_dispatches_the_pair(monkeypatch):
    search = _Search()
    snapshot = _stop_at_checkpoint(runtime_for(ScriptedModel([_plan()]), search), monkeypatch, after=0)
    snapshot.requires_query_approval = True
    result = asyncio.run(runtime_for(ScriptedModel([]), search).run(GOAL, resume=snapshot))
    assert result.status == "waiting_user" and not search.queries
    assert result.snapshot.pending_search_queries == [FIRST]


def test_required_pair_rejects_empty_sources(monkeypatch):
    class Empty(_Search):
        async def execute(self, arguments, context):
            self.queries.append(arguments["query"])
            return ToolResult(ok=True, status="done", message="无来源", data={"sources": []})

    search = Empty()
    snapshot = _stop_at_checkpoint(runtime_for(ScriptedModel([_plan()]), search), monkeypatch, after=0)
    snapshot.web_search_options = WebSearchOptions(enabled=True, strategy="required")
    result = asyncio.run(runtime_for(ScriptedModel([]), search).run(GOAL, resume=snapshot))
    assert search.queries == [FIRST, SECOND]
    assert result.status == "failed" and result.error.code == "web_sources_not_found"
    assert [step.status for step in result.plan.steps] == ["failed", "failed"]


def test_resume_reuses_second_receipt_written_before_interruption(tmp_path, monkeypatch):
    search = _Search()
    snapshot = _stop_at_checkpoint(runtime_for(ScriptedModel([_plan()]), search), monkeypatch, after=0)
    model = ScriptedModel([web_evidence_ready(SECOND, "W2"), ModelResponse(content="Beta 官方说明。[[web:W2]]"),
                           FINAL_EVIDENCE_VERIFIED])
    runtime = runtime_for(model, search)
    db = tmp_path / "receipts.db"
    init_db(db)
    store = AgentRunStore(db)
    store.start_run("pair", conversation_id=None, task_id=None, user_content=GOAL)
    runtime._run_store = store
    # 模拟第二项已先写入回执，运行在首项返回及整批存档前被中断。
    call = ToolCall(id="planned-initial-beta", name=SEARCH_TOOL_NAME, arguments={"query": SECOND})
    fingerprint = _tool_call_fingerprint(call.name, call.arguments)
    store.prepare_tool_call("pair", fingerprint, call, runtime._tools.spec(call.name))
    assert store.record_tool_result("pair", fingerprint, asyncio.run(search.execute(call.arguments, None)))
    result = asyncio.run(runtime.run(GOAL, resume=snapshot, run_id="pair"))
    assert result.status == "done" and "https://example.com/Beta" in result.content
    assert search.queries == [SECOND, FIRST]


def test_cancel_stops_both_searches():
    async def scenario():
        started = {query: asyncio.Event() for query in (FIRST, SECOND)}
        stopped = set()

        class Blocking(_Search):
            async def execute(self, arguments, context):
                query = arguments["query"]
                started[query].set()
                try:
                    await asyncio.Future()
                finally:
                    stopped.add(query)

        runtime = runtime_for(ScriptedModel([_plan()]), Blocking())
        task = asyncio.create_task(runtime.run(GOAL, web_search_options=OPTIONS))
        try:
            await asyncio.wait_for(asyncio.gather(*(event.wait() for event in started.values())), timeout=2)
        finally:
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        assert stopped == {FIRST, SECOND}

    asyncio.run(scenario())

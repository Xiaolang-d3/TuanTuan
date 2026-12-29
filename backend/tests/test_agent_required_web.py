"""强制联网必须获得本轮搜索回执，且不得跳过外发确认。"""
import asyncio

import pytest

from fastapi import HTTPException

from app import db
from app.agent.egress_policy import APPROVE_OPTION_LABEL, DECLINE_OPTION_LABEL, SEARCH_TOOL_NAME
from app.agent.run_store import AgentRunStore
from app.agent.snapshots import clear_run_snapshot, load_run_snapshot
from app.chat import execution
from app.chat.contracts import ChatMessageIn
from app.chat.conversations import create_conversation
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


@pytest.fixture
def mixed_search():
    search = Search()
    model = ScriptedModel([ModelResponse(content='{"steps":[{"tool_name":"search_library"}]}'),
                           ModelResponse(content="已有材料")])
    runtime = runtime_for(model, search, CountingTool("search_library"))
    paused = asyncio.run(runtime.run("查我的资料库里的项目", web_search_options=required_options(), pause_memory=True))
    assert paused.status == "waiting_user" and not search.sent
    assert paused.snapshot.web_search_options == required_options()
    return runtime, search, paused.snapshot


@pytest.mark.parametrize("reply", [
    "先等等", "为什么要发送？", "", "公开关键词", "先别问", APPROVE_OPTION_LABEL, "改为：", "改为：茶", "改为：" + "字" * 501,
])
def test_unconfirmed_reply_keeps_the_original_query(mixed_search, reply):
    runtime, search, snapshot = mixed_search
    result = asyncio.run(runtime.run(reply, resume=snapshot, pause_memory=True))
    assert search.sent == []
    assert result.status == "waiting_user"
    assert result.snapshot.pending_search_queries == snapshot.pending_search_queries
    assert not result.snapshot.approved_search_queries
    assert snapshot.pending_search_queries[0] in result.snapshot.clarification.question
    assert "公开搜索服务" in result.snapshot.clarification.question
    assert "改为：" in result.snapshot.clarification.question


@pytest.mark.parametrize("reply", [DECLINE_OPTION_LABEL, "取消", "不要联网", "拒绝发送"])
def test_decline_continues_locally(mixed_search, reply):
    runtime, search, snapshot = mixed_search
    result = asyncio.run(runtime.run(reply, resume=snapshot, pause_memory=True))
    assert search.sent == []
    assert result.status != "waiting_user" and result.status != "cancelled"
    assert all(step.tool_name != SEARCH_TOOL_NAME for step in result.plan.steps)


def test_cancel_entire_task_stops_before_dispatch(mixed_search):
    runtime, search, snapshot = mixed_search
    result = asyncio.run(runtime.run("取消整个任务", resume=snapshot, pause_memory=True))
    assert search.sent == []
    assert result.status == "cancelled" and result.error.code == "user_cancelled"


@pytest.mark.parametrize("edit", [False, True])
def test_required_mixed_approval_uses_only_confirmed_query(mixed_search, edit):
    runtime, search, snapshot = mixed_search
    expected = "公开关键词" if edit else snapshot.pending_search_queries[0]
    if edit:
        old = snapshot.clarification.options[0].send
        edited = asyncio.run(runtime.run("改为：公开关键词", resume=snapshot, pause_memory=True))
        assert search.sent == [] and edited.status == "waiting_user"
        assert edited.snapshot.pending_search_queries == [expected]
        assert expected in edited.snapshot.clarification.question
        assert edited.events[-1].data["arguments"] == {"query": expected}
        held = asyncio.run(runtime.run(old, resume=edited.snapshot, pause_memory=True))
        assert search.sent == [] and held.status == "waiting_user"
        snapshot = held.snapshot
    restored = AgentRunSnapshot.model_validate_json(snapshot.model_dump_json())
    reply = restored.clarification.options[0].send
    asyncio.run(runtime.run(reply, resume=restored, pause_memory=True))
    assert search.sent == [(expected, required_options())]
    # 已完成的对话不再有等待快照，第二次点击不能成为新的强制检索。
    asyncio.run(runtime.run(reply, web_search_options=required_options(), pause_memory=True))
    assert search.sent == [(expected, required_options())]


@pytest.mark.parametrize("proposed", ["新版 AI 趋势", "新版   ai 趋势", "最新 AI 趋势"])
def test_optional_search_only_dispatches_approved_edit(proposed):
    search = Search()
    options = WebSearchOptions(enabled=True)
    model = ScriptedModel([
        ModelResponse(content='{"goal":"查资料并联网","steps":[{"tool_name":"get_library_context","title":"读取知识库"},'
                              '{"tool_name":"search_public_web","title":"联网检索"}]}'),
        ModelResponse(tool_calls=[ToolCall(id="read", name="get_library_context", arguments={})]),
        ModelResponse(tool_calls=[ToolCall(id="first", name=SEARCH_TOOL_NAME, arguments={"query": "最新 AI 趋势"})]),
        ModelResponse(tool_calls=[ToolCall(id="second", name=SEARCH_TOOL_NAME, arguments={"query": proposed})]),
        ModelResponse(content="示例信息。[来源](https://example.com/source)"), FINAL_EVIDENCE_VERIFIED,
    ])
    runtime = runtime_for(model, search, CountingTool("get_library_context"))
    paused = asyncio.run(runtime.run("根据我的笔记并搜索最新技术写报告", web_search_options=options, pause_memory=True))
    edited = asyncio.run(runtime.run("改为：新版 AI 趋势", resume=paused.snapshot, pause_memory=True))
    assert edited.snapshot.pending_search_queries == ["新版 AI 趋势"] and not search.sent
    approval = edited.snapshot.clarification.options[0].send
    result = asyncio.run(runtime.run(approval, resume=edited.snapshot, pause_memory=True))
    if proposed == "最新 AI 趋势":
        assert not search.sent and result.snapshot.pending_search_queries == [proposed]
        return
    assert search.sent == [("新版 AI 趋势", options)]


def test_unavailable_original_tool_cannot_turn_pause_into_search(mixed_search):
    _, search, snapshot = mixed_search
    runtime = runtime_for(ScriptedModel([ModelResponse(content="直接回答")]), search)
    result = asyncio.run(runtime.run("先等等", resume=snapshot, web_search_options=required_options(), pause_memory=True))
    assert not search.sent and result.status == "failed"


def test_edit_replaces_pending_initial_call_in_auto_mode(mixed_search):
    runtime, search, snapshot = mixed_search
    options = WebSearchOptions(enabled=True)
    updated = asyncio.run(runtime.run("改为：公开关键词", resume=snapshot, web_search_options=options, pause_memory=True))
    assert not search.sent and updated.snapshot.pending_search_queries == ["公开关键词"]
    asyncio.run(runtime.run(updated.snapshot.clarification.options[0].send, resume=updated.snapshot, pause_memory=True))
    assert search.sent == [("公开关键词", options)]


@pytest.mark.parametrize("scenario", ["normal", "interrupted", "cleared", "changed_skill"])
def test_double_submission_and_stream_replay_send_once(tmp_path, monkeypatch, scenario):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "egress.sqlite")
    db.init_db()
    cid = create_conversation("测试联网确认")["id"]
    search = Search()
    model = ScriptedModel([ModelResponse(content='{"steps":[{"tool_name":"search_library"}]}'),
                           ModelResponse(content="已有材料")])
    runtime = runtime_for(model, search, CountingTool("search_library"))
    runtime._run_store = AgentRunStore()
    monkeypatch.setattr(execution, "get_agent_runtime", lambda *args, **kwargs: runtime)
    prompt = ChatMessageIn(content="查我的资料库里的项目", conversation_id=cid, web_search=True,
                           web_search_strategy="required")

    async def exercise():
        key = execution._chat_run_key(cid)
        await execution._execute_run(execution._prepare_run(prompt, "start", False), asyncio.Queue(), key)
        snapshot = load_run_snapshot(cid)
        assert snapshot.pending_search_queries and not search.sent
        approval = prompt.model_copy(update={"content": snapshot.clarification.options[0].send})
        if scenario == "changed_skill":
            from app.agent.snapshots import save_run_snapshot

            save_run_snapshot(cid, snapshot.model_copy(update={"skill_binding": {"id": "research"}}))
            changed = prompt.model_copy(update={"content": "先等等", "skill_id": None})
            with pytest.raises(HTTPException) as conflict:
                execution._prepare_run(changed, "changed", False)
            assert conflict.value.status_code == 409 and runtime._run_store.get_run("changed") is None
            assert load_run_snapshot(cid).clarification == snapshot.clarification
            return
        if scenario == "cleared":
            prepare = execution.prepare_run_messages

            def clear_before_write(*args, **kwargs):
                clear_run_snapshot(cid)
                return prepare(*args, **kwargs)

            monkeypatch.setattr(execution, "prepare_run_messages", clear_before_write)
            with pytest.raises(HTTPException) as stale:
                execution._prepare_run(approval, "reply", False)
            assert stale.value.status_code == 409 and runtime._run_store.get_run("reply") is None
            return
        first = execution._prepare_run(approval, "reply", False)
        # 第一次请求已经落库，执行器尚未启动。另一个运行 ID 不能再次领取同一确认。
        with pytest.raises(HTTPException) as conflict:
            execution._prepare_run(approval, "double", False)
        assert conflict.value.status_code == 409
        assert runtime._run_store.get_run("double") is None
        with db.connect() as conn:
            assert conn.execute("SELECT COUNT(*) FROM chat_messages WHERE conversation_id=? AND role='user'", (cid,)).fetchone()[0] == 2
        if scenario == "interrupted":
            assert runtime._run_store.interrupt_run("reply")
            first = execution._prepare_run(prompt, "reply", False)
            assert first.messages.agent_input == approval.content
        await execution._execute_run(first, asyncio.Queue(), key)
        assert search.sent == [(snapshot.pending_search_queries[0], snapshot.web_search_options)]
        replay = execution._prepare_run(approval, "reply", False)
        assert replay.recovery.cached_execution is not None
        await execution._execute_run(replay, asyncio.Queue(), key)
        assert len(search.sent) == 1

    asyncio.run(exercise())


def test_reconnect_does_not_consume_replayed_approval(mixed_search):
    runtime, search, snapshot = mixed_search
    checkpoint = snapshot.model_copy(update={"resume_mode": "checkpoint"})
    approval = snapshot.clarification.options[0].send
    result = asyncio.run(runtime.run(approval, resume=checkpoint, pause_memory=True))
    assert not search.sent and result.status == "waiting_user"
    assert result.snapshot.pending_search_queries == snapshot.pending_search_queries
    assert result.snapshot.clarification.options[0].send != approval


def test_changed_search_scope_requires_new_confirmation(mixed_search):
    runtime, search, snapshot = mixed_search
    options = required_options().model_copy(update={"time_range": "month"})
    old = snapshot.clarification.options[0].send
    result = asyncio.run(runtime.run(old, resume=snapshot, web_search_options=options, pause_memory=True))
    assert not search.sent and result.status == "waiting_user"
    assert result.snapshot.pending_search_queries == snapshot.pending_search_queries
    assert result.snapshot.clarification.options[0].send != old
    assert result.snapshot.web_search_options == options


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

"""智能体编排与并发提速回归测试：单跳合并规划、免分类直通、入口/收尾/台账异步卸载与运行时版本化热路径缓存。"""
from __future__ import annotations

import asyncio
import json
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest
from ag_ui.core import RunAgentInput

from app import db, platform_ops
from app.agent import bootstrap
from app.agent.model_catalog import create_model_connection, ensure_service_model_profile, get_model_catalog, set_default_model_profile
from app.agent.model_router import get_routing_policy, save_routing_policy
from app.agent.orchestration import route_task, should_classify_kind
from app.agent.run_store import AgentRunStore
from app.agent.tool_executor import ToolExecutor
from app.chat import execution
from app.chat.service import _history_message
from app.chat.contracts import ChatMessageIn
from app.chat.conversations import create_conversation
from app.domain import AgentRunResult, ModelResponse, ToolCall, ToolDefinition, ToolResult
from app.extensions.contracts import ExtensionContext
from app.extensions.repository import ExtensionRepository
from app.extensions.skills import SkillService
from app.platform_ops import PlatformQuotaExceeded
from app.search_options import WebSearchOptions
from app.tooling import TOOL_SPECS, ToolSpec
from app.tools import ToolContext, ToolRegistry
from app.workspace import use_workspace
from test_agent_runtime import (
    FINAL_EVIDENCE_VERIFIED,
    WEB_PLAN,
    CountingTool,
    ScriptedModel,
    evidence_review,
    runtime_for,
    web_evidence_ready,
)


def test_single_hop_web_search_merges_classify_and_plan_with_low_reasoning_synthesis() -> None:
    goal = "帮我查一下上海迪士尼周末入园有哪些注意事项"
    search = CountingTool("search_public_web")
    classified = ModelResponse(content=json.dumps({
        "kind": "web_search",
        "goal": "查询上海迪士尼周末入园注意事项",
        "sources": ["public_web"],
        "needs_planning": False,
        "search_query": "上海迪士尼 周末入园 注意事项",
        "expects_draft": False,
        "image_request": "none",
    }))
    model = ScriptedModel([
        classified,
        web_evidence_ready(),
        ModelResponse(content="公开资料显示注意事项如下。[[web:W1]]"),
        FINAL_EVIDENCE_VERIFIED,
    ])
    runtime = runtime_for(model, search)
    result = asyncio.run(runtime.run(goal, web_search_options=WebSearchOptions(enabled=True)))

    assert result.status == "done"
    assert search.calls == 1
    planner_event = next(event for event in result.events if event.tool_name == "agent_planner")
    assert planner_event.data["mode"] == "classified"
    assert result.plan is not None and result.plan.steps[0].search_query == "上海迪士尼 周末入园 注意事项"
    # 只消耗 4 次模型调用（分类、证据审查、低推理汇总、终稿核对），跳过独立规划与首轮工具派发。
    assert len(model.requests) == 4
    synthesis_request = model.requests[2]
    assert synthesis_request.reasoning_effort == "low"
    assert synthesis_request.tool_choice == "none"


def test_multi_step_or_empty_classified_query_keeps_llm_planning() -> None:
    goal = "帮我对比一下三款主流笔记软件的离线能力与导出格式"
    search = CountingTool("search_public_web")
    classified = ModelResponse(content=json.dumps({
        "kind": "web_search",
        "goal": goal,
        "sources": ["public_web"],
        "needs_planning": True,
        "search_query": "笔记软件 离线 导出",
        "expects_draft": False,
    }))
    model = ScriptedModel([
        classified,
        WEB_PLAN,
        ModelResponse(tool_calls=[ToolCall(id="w1", name="search_public_web", arguments={"query": "笔记软件 离线能力 对比"})]),
        web_evidence_ready(),
        ModelResponse(content="对比结果如下。[[web:W1]]"),
        FINAL_EVIDENCE_VERIFIED,
    ])
    runtime = runtime_for(model, search)
    result = asyncio.run(runtime.run(goal, web_search_options=WebSearchOptions(enabled=True)))

    assert result.status == "done"
    planner_event = next(event for event in result.events if event.tool_name == "agent_planner")
    assert planner_event.data["mode"] == "llm"
    assert len(model.requests) == 6


@pytest.mark.parametrize("prompt", [
    "帮我规划一份上海迪士尼亲子一日高效游玩攻略，优先用时间轴",
    "制定一个四周零基础 Python 学习计划",
    "润色这段话：项目上线顺利，感谢大家配合。",
    "提炼要点：第一条是加快响应，第二条是保证准确率。",
])
def test_direct_planning_and_polish_skip_classifier_single_call(prompt: str) -> None:
    route = route_task(prompt, set(TOOL_SPECS))
    assert route.kind == "conversation"
    assert should_classify_kind(route, prompt) is False

    model = ScriptedModel([ModelResponse(content="已按要求完成")])
    result = asyncio.run(runtime_for(model).run(prompt))
    assert result.status == "done"
    assert len(model.requests) == 1


@pytest.mark.parametrize("prompt", [
    "帮我规划一份上海迪士尼今日最新票价与客流攻略",
    "润色一下这段最新财报摘要",
    "润色一下这封发给客户的邮件",
    "帮我规划一个活动海报设计方案",
])
def test_planning_or_polish_with_excluded_signals_keeps_classifier(prompt: str) -> None:
    route = route_task(prompt, set(TOOL_SPECS))
    assert should_classify_kind(route, prompt) is True


def test_stream_chat_response_and_persist_run_result_offload_sqlite_to_threads(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    db_path = tmp_path / "stream_offload.db"
    monkeypatch.setattr(db, "DB_PATH", db_path)
    db.init_db()
    cid = create_conversation("线程卸载测试", db_path=db_path)["id"]

    prepare_threads: list[int] = []
    persist_threads: list[int] = []
    orig_prepare = execution._prepare_run
    orig_persist = execution._persist_run_result

    def tracked_prepare(*args, **kwargs):
        prepare_threads.append(threading.get_ident())
        return orig_prepare(*args, **kwargs)

    def tracked_persist(*args, **kwargs):
        persist_threads.append(threading.get_ident())
        return orig_persist(*args, **kwargs)

    class _DoneRuntime:
        async def run_stream(self, *args, **kwargs):
            from app.domain import AgentStreamEvent

            yield AgentStreamEvent(type="text_delta", delta="你好")
            yield AgentStreamEvent(
                type="completed",
                result=AgentRunResult(content="你好", provider="test", platform="manual", rounds=1, status="done"),
            )

    monkeypatch.setattr(execution, "_prepare_run", tracked_prepare)
    monkeypatch.setattr(execution, "_persist_run_result", tracked_persist)
    monkeypatch.setattr(execution, "require_configured_runtime", lambda *args, **kwargs: _DoneRuntime())
    monkeypatch.setattr(execution, "resolve_kernel_runtime", lambda kernel, rt: rt)

    async def exercise() -> list[bytes]:
        loop_thread = threading.get_ident()
        response = await execution.stream_chat_response(
            ChatMessageIn(content="你好", conversation_id=cid),
            ag_ui_input=RunAgentInput(
                thread_id=str(cid),
                run_id="run-offload-1",
                state={},
                messages=[],
                tools=[],
                context=[],
                forwarded_props={},
            ),
        )
        chunks = [chunk async for chunk in response.body_iterator]
        assert prepare_threads and all(tid != loop_thread for tid in prepare_threads)
        assert persist_threads and all(tid != loop_thread for tid in persist_threads)
        return chunks

    asyncio.run(exercise())

    # 同步调用 _prepare_run 仍保持直接兼容。
    sync_ctx = orig_prepare(ChatMessageIn(content="同步检查", conversation_id=cid), "run-sync-check", False)
    assert sync_ctx.conversation_id == cid


def test_tool_executor_offloads_ledger_and_audit_to_threads(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    db_path = tmp_path / "tool_executor.db"
    db.init_db(db_path)
    with db.connect(db_path) as conn:
        cid = conn.execute("INSERT INTO conversations (title) VALUES ('工具台账')").lastrowid
        tid = conn.execute("INSERT INTO conversation_tasks (conversation_id) VALUES (?)", (cid,)).lastrowid
    store = AgentRunStore(db_path)
    store.start_run("run-tool-offload", conversation_id=cid, task_id=tid, user_content="测试")

    class _ReadTool:
        definition = ToolDefinition(name="demo_read", description="只读", input_schema={"type": "object"})
        spec = ToolSpec(name="demo_read", title="只读", risk="read_only", capabilities=frozenset({"library.search"}), priority=1)

        async def execute(self, arguments, context):
            return ToolResult(ok=True, status="done", message="ok")

    registry = ToolRegistry()
    registry.register_handler(_ReadTool())
    executor = ToolExecutor(registry, 10.0, run_store=store)

    prepare_threads: list[int] = []
    record_threads: list[int] = []
    audit_threads: list[int] = []
    orig_prepare = store.prepare_tool_call
    orig_record = store.record_tool_result
    orig_audit = executor._record

    monkeypatch.setattr(store, "prepare_tool_call", lambda *a, **kw: (prepare_threads.append(threading.get_ident()), orig_prepare(*a, **kw))[1])
    monkeypatch.setattr(store, "record_tool_result", lambda *a, **kw: (record_threads.append(threading.get_ident()), orig_record(*a, **kw))[1])
    monkeypatch.setattr(executor, "_record", lambda **kw: (audit_threads.append(threading.get_ident()), orig_audit(**kw))[1])

    async def exercise() -> None:
        loop_thread = threading.get_ident()
        res = await executor.execute_with_retry(
            ToolCall(id="call-1", name="demo_read", arguments={}),
            ToolContext(platform_name="test"),
            round_number=1,
            conversation_id=cid,
            run_id="run-tool-offload",
            fingerprint="fp-1",
            on_retry=lambda *_: asyncio.sleep(0),
        )
        assert res.ok
        assert prepare_threads and all(tid != loop_thread for tid in prepare_threads)
        assert record_threads and all(tid != loop_thread for tid in record_threads)
        assert audit_threads and all(tid != loop_thread for tid in audit_threads)
        assert len(store.list_tool_executions("run-tool-offload")) == 1

    asyncio.run(exercise())


def test_get_agent_runtime_versioned_hot_path_cache_and_platform_quota(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "auth.db")
    monkeypatch.setenv("TUANTUAN_DATA_DIR", str(tmp_path / "data"))
    db.init_db()
    platform_ops.reset_runtime_state()
    bootstrap.reload_agent_components()

    try:
        with use_workspace(7, tmp_path / "ws"):
            db.init_db()
            conn = create_model_connection({
                "name": "主服务",
                "model_base_url": "https://api.example.test/v1",
                "model_protocol": "openai",
                "api_key": "sk-test-1",
                "model_name": "model-main",
            })
            p1 = get_model_catalog()["profiles"][0]
            p2 = ensure_service_model_profile(conn["id"], {"model_name": "model-fast"})
            set_default_model_profile(p1["id"])

            resolve_calls = 0
            orig_catalog = __import__("app.agent.model_purposes", fromlist=["selection_catalog"]).selection_catalog

            def counting_catalog(*args, **kwargs):
                nonlocal resolve_calls
                resolve_calls += 1
                return orig_catalog(*args, **kwargs)

            monkeypatch.setattr("app.agent.model_purposes.selection_catalog", counting_catalog)

            rt1 = bootstrap.get_agent_runtime()
            rt2 = bootstrap.get_agent_runtime()
            assert rt1 is rt2
            assert resolve_calls == 1

            # 修改阶段路由政策后，settings 域版本递增，缓存自动失效重建。
            policy = get_routing_policy()
            save_routing_policy({"expected_version": policy["version"], "roles": {"classify": p2["id"]}})
            rt3 = bootstrap.get_agent_runtime()
            assert rt3 is not rt1
            assert resolve_calls == 2

            # 启停技能后，extensions 域版本递增，缓存自动失效重建。
            ext_ctx = ExtensionContext.current()
            skill = SkillService().import_text("---\nname: cache-test\ndescription: 缓存测试技能\n---\n步骤一", ext_ctx)
            ExtensionRepository().set_enabled(skill["id"], True, ext_ctx)
            rt4 = bootstrap.get_agent_runtime()
            assert rt4 is not rt3
            assert resolve_calls == 3

            # 命中缓存的平台模型仍须实时经过平台配额检查。
            monkeypatch.setattr(bootstrap, "_uses_platform_model", lambda _conn: True)
            monkeypatch.setattr(platform_ops, "check_platform_quota", lambda user_id: None)
            bootstrap.reload_agent_components()
            rt_plat = bootstrap.get_agent_runtime()
            assert bootstrap.get_agent_runtime() is rt_plat
            assert resolve_calls == 4

            def deny_quota(user_id):
                raise PlatformQuotaExceeded("rate_limited", "额度已用尽")

            monkeypatch.setattr(platform_ops, "check_platform_quota", deny_quota)
            with pytest.raises(PlatformQuotaExceeded):
                bootstrap.get_agent_runtime()
            # 配额检查拦截于命中缓存分支，未触发额外目录解析。
            assert resolve_calls == 4
    finally:
        platform_ops.reset_runtime_state()
        bootstrap.reload_agent_components()


def test_light_web_recommendation_skips_heavy_reviews_streams_and_sanitizes_unknown_links() -> None:
    from app.domain import ModelStreamEvent

    class StreamingLightModel(ScriptedModel):
        async def stream(self, request):
            response = await self.generate(request)
            if response.content:
                mid = response.content.find("W1")
                yield ModelStreamEvent(type="text_delta", delta=response.content[:mid])
                yield ModelStreamEvent(type="text_delta", delta=response.content[mid:])
            yield ModelStreamEvent(type="completed", response=response)

    goal = "预算 300 元以内，帮我推荐基础款猫粮自动喂食器"
    search = CountingTool("search_public_web")
    classified = ModelResponse(content=json.dumps({
        "kind": "web_search",
        "goal": "推荐 300 元以内的基础款猫粮自动喂食器",
        "sources": ["public_web"],
        "needs_planning": False,
        "search_query": "300元以内 猫粮自动喂食器 推荐",
        "web_verify_mode": "light",
        "expects_draft": False,
    }))
    answer = ModelResponse(content="推荐米家基础款，双路供电更稳。[[web:W1]] 避开[假官网](https://evil.example/fake)。")
    model = StreamingLightModel([classified, answer])
    deltas: list[str] = []
    event_names: list[str] = []
    synthesis = []

    async def capture(event) -> None:
        if event.type == "text_delta":
            deltas.append(event.delta)
        elif event.type == "agent_event" and event.event is not None:
            event_names.append(event.event.tool_name)
            if event.event.data.get("streaming_answer"):
                synthesis.append(event.event)

    result = asyncio.run(runtime_for(model, search).run(
        goal, event_callback=capture, web_search_options=WebSearchOptions(enabled=True),
    ))

    assert result.status == "done"
    assert search.calls == 1
    assert len(model.requests) == 2
    assert [event.status for event in synthesis] == ["running", "done"]
    assert synthesis[0].data["source_count"] == 1
    assert synthesis[0].message == "正在整理 1 个来源"
    prompt = "\n".join(message.content for message in model.requests[-1].messages if message.role == "system")
    assert "结论先行" in prompt and "Markdown 对比表" in prompt
    assert "比较项" in prompt and "单元格内用 [[web:W1]]" in prompt
    assert "不得断言符合预算" in prompt
    assert "web_evidence_check" not in event_names
    assert "agent_delivery_review" not in event_names
    assert "https://example.com/source" in result.content
    assert "https://evil.example/fake" not in result.content
    assert "假官网" in result.content
    assert "商品详情页为准" in result.content
    # 流式过程中不会出现原始 [[web:W1]] 占位符，且最终已把未核实外链清理为文本。
    assert not any("[[web:" in item for item in deltas)
    assert deltas[-1] == result.content


@pytest.mark.parametrize("allowed, expected", [(["search_public_web"], "公开产品"), (["search_public_web", "search_library"], None)])
def test_partial_history_only_reuses_completed_public_search(allowed, expected) -> None:
    events = [
        {"tool_name": "agent_thinking", "data": {"allowed_tools": allowed}},
        {"tool_name": "search_public_web", "status": "done"},
        {"tool_name": "search_public_web", "status": "blocked", "data": {"arguments": {"query": "待批准"}}},
        {"tool_name": "search_public_web", "status": "done", "data": {"arguments": {"query": "公开产品"}}},
    ]
    row = {"role": "assistant", "content": "未确认", "payload_json": json.dumps({
        "agent": {"status": "failed", "stop_reason": "partial_result", "events": events},
    })}
    assert _history_message(row, 1).payload.get("previous_web_query") == expected


def test_web_followup_reuses_public_query_and_overrides_budget_without_extra_calls() -> None:
    history = []
    search = CountingTool("search_public_web")
    for text, query, expected, forbidden in [
        ("推荐300元以内猫咪自动喂食器", "猫咪自动喂食器 300元以内", ["猫咪自动喂食器", "300"], "京东"),
        ("只看京东的，最好还有摄像头", "淘宝 摄像头", ["猫咪自动喂食器", "300", "京东", "摄像头"], "淘宝"),
        ("那预算提高到400", "400元以内", ["猫咪自动喂食器", "400", "京东", "摄像头"], "300"),
        ("预算200元推荐一款儿童书包", "儿童书包 200元 推荐", ["儿童书包", "200"], "喂食器"),
    ]:
        model = ScriptedModel([
            ModelResponse(content=json.dumps({"kind": "web_search", "sources": ["public_web"],
                                              "web_verify_mode": "light", "search_query": query})),
            ModelResponse(content="推荐示例款。[[web:W1]]"),
        ])
        result = asyncio.run(runtime_for(model, search).run(
            text, history=history, web_search_options=WebSearchOptions(enabled=True),
        ))
        assert result.status == "done" and len(model.requests) == 2
        sent = next(event.data["arguments"]["query"] for event in result.events if event.tool_name == "search_public_web")
        assert all(term in sent for term in expected) and forbidden not in sent, sent
        history.extend([
            _history_message({"role": "user", "content": text, "payload_json": "{}"}, 1),
            _history_message({"role": "assistant", "content": result.content,
                              "payload_json": json.dumps({"agent": result.model_dump(mode="json")})}, 1),
        ])
    checked = ScriptedModel([
        ModelResponse(content=json.dumps({"kind": "web_search", "sources": ["public_web"],
                                          "web_verify_mode": "light", "search_query": "价格 购买链接"})),
        ModelResponse(content="示例信息。[来源](https://example.com/source)"), evidence_review(),
    ])
    verified = asyncio.run(runtime_for(checked, search).run(
        "继续核实同款价格和购买链接", history=history, web_search_options=WebSearchOptions(enabled=True),
    ))
    assert verified.status == "done", verified.error
    assert any(event.tool_name == "citation_validator" and event.status == "done" for event in verified.events)
    assert "儿童书包" in next(event.data["arguments"]["query"] for event in verified.events if event.tool_name == "search_public_web")
    offline = ScriptedModel([ModelResponse(content='{"kind":"web_search","sources":["public_web"],"search_query":"京东"}'),
                             ModelResponse(content="当前没有联网。")])
    asyncio.run(runtime_for(offline, search).run(
        "只看京东的", history=history, web_search_options=WebSearchOptions(enabled=False),
    ))
    assert search.calls == 5


def test_needs_planning_true_keeps_strict_web_verification_even_if_classifier_says_light() -> None:
    goal = "帮我对比一下三款主流笔记软件的离线能力与导出格式"
    search = CountingTool("search_public_web")
    classified = ModelResponse(content=json.dumps({
        "kind": "web_search",
        "goal": goal,
        "sources": ["public_web"],
        "needs_planning": True,
        "web_verify_mode": "light",
        "expects_draft": False,
    }))
    model = ScriptedModel([
        classified,
        WEB_PLAN,
        ModelResponse(tool_calls=[ToolCall(id="w1", name="search_public_web", arguments={"query": "笔记软件 离线能力 对比"})]),
        web_evidence_ready(),
        ModelResponse(content="对比结果如下。[[web:W1]]"),
        FINAL_EVIDENCE_VERIFIED,
    ])
    result = asyncio.run(runtime_for(model, search).run(goal, web_search_options=WebSearchOptions(enabled=True)))

    assert result.status == "done"
    assert len(model.requests) == 6
    assert any(event.tool_name == "web_evidence_check" for event in result.events)
    assert any(event.tool_name == "agent_delivery_review" and event.status == "done" for event in result.events)

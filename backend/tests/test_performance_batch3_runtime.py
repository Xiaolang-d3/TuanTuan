"""M4 性能与并发回归测试：worker offload、只读工具并行批处理、DSH 并发等待与 R4 问候快速通道。"""
from __future__ import annotations

import asyncio
import json
import tempfile
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from app.agent.capability_resolver import TaskRoute
from app.agent.execution_budget import ExecutionBudget, ExecutionLimits
from app.agent.kernels.dsh import manager as dsh_manager_module
from app.agent.kernels.dsh.adapter import DshKernelRuntime
from app.agent.kernels.dsh.client import DshTimeoutError, Notification
from app.agent.kernels.dsh.manager import DshRuntimeManager, DshSession
from app.agent.orchestration import route_task, should_classify_kind
from app.agent.run_store import AgentRunStore
from app.agent.runtime import AgentRuntime, RunContext
from app.db import connect, init_db
from app.domain import (
    AgentMessage,
    AgentPlan,
    AgentPlanStep,
    ModelResponse,
    ToolCall,
    ToolDefinition,
    ToolError,
    ToolResult,
)
from app.observability.first_token import FirstTokenTiming, current_timing
from app.models import ModelProviderRegistry
from app.tooling import TOOL_SPECS, ToolSpec
from app.tools import AskUserTool, ToolContext, ToolRegistry
from test_agent_runtime import ScriptedModel, runtime_for


class _ReadOnlyTool:
    def __init__(self, name: str, handler) -> None:
        self.definition = ToolDefinition(
            name=name,
            description=f"只读测试工具 {name}",
            input_schema={"type": "object", "additionalProperties": True},
        )
        self.spec = ToolSpec(
            name=name,
            title=name,
            risk="read_only",
            capabilities=frozenset({"library.search"}),
            priority=1,
        )
        self._handler = handler

    async def execute(self, arguments: dict, context: ToolContext) -> ToolResult:
        return await self._handler(arguments, context)


class _WriteTool:
    def __init__(self, name: str, *, requires_confirmation: bool = False) -> None:
        self.definition = ToolDefinition(
            name=name,
            description=f"写入测试工具 {name}",
            input_schema={"type": "object", "additionalProperties": True},
        )
        self.spec = ToolSpec(
            name=name,
            title=name,
            risk="confirmed_local_write" if requires_confirmation else "local_pending_write",
            capabilities=frozenset({"library.propose"}),
            priority=1,
        )
        self.in_flight = 0
        self.max_in_flight = 0

    async def execute(self, arguments: dict, context: ToolContext) -> ToolResult:
        self.in_flight += 1
        self.max_in_flight = max(self.max_in_flight, self.in_flight)
        await asyncio.sleep(0.01)
        self.in_flight -= 1
        return ToolResult(ok=True, status="done", message=f"{self.definition.name} ok")


def _make_ctx(
    runtime: AgentRuntime,
    *,
    executable_tools: set[str],
    route_kind: str = "library_search",
    needs_plan: bool = True,
    steps: list[AgentPlanStep] | None = None,
    budget: ExecutionBudget | None = None,
    completed_tool_calls: set[str] | None = None,
    events_sink: list | None = None,
    run_id: str | None = None,
) -> RunContext:
    plan = AgentPlan(
        goal="测试并行工具批处理",
        route=route_kind,
        steps=steps or [
            AgentPlanStep(
                id=f"step-{idx + 1}",
                title=name,
                tool_name=name,
                risk="read_only",
            )
            for idx, name in enumerate(sorted(executable_tools))
        ],
    )

    async def capture(event) -> None:
        if events_sink is not None:
            events_sink.append(event)

    return RunContext(
        provider=runtime._models.get("scripted"),
        platform="test",
        run_id=run_id,
        user_content="查询资料",
        conversation_id=None,
        task_id=None,
        event_callback=capture if events_sink is not None else None,
        web_search_mode="auto",
        route=TaskRoute(
            kind=route_kind,
            needs_plan=needs_plan,
            allowed_tools=tuple(sorted(executable_tools)),
            required_tools=(),
        ),
        plan=plan,
        messages=[AgentMessage(role="user", content="查询资料")],
        events=[],
        interrupt_tools={"ask_user"},
        executable_tools=set(executable_tools),
        completed_tool_calls=set(completed_tool_calls or ()),
        budget=budget or ExecutionBudget(),
    )


def test_memory_context_messages_runs_off_event_loop() -> None:
    async def scenario() -> None:
        entered = threading.Event()
        release = threading.Event()
        observed_threads: list[tuple[int, int]] = []
        main_thread_id = threading.get_ident()
        ticks = 0

        def slow_memory_context(user_content: str, *, db_path=None):
            observed_threads.append((threading.get_ident(), main_thread_id))
            entered.set()
            release.wait(timeout=2.0)
            return [AgentMessage(role="system", content="[记忆] 偏好中文")]

        async def ticker() -> None:
            nonlocal ticks
            while not entered.is_set():
                await asyncio.sleep(0.002)
            # 若 memory_context_messages 在主事件循环阻塞，ticker 将无法推进计数。
            for _ in range(5):
                ticks += 1
                await asyncio.sleep(0.002)
            release.set()

        model = ScriptedModel([ModelResponse(content="你好！")])
        runtime = runtime_for(model)

        timing = FirstTokenTiming()
        current_timing.set(timing)
        with patch("app.agent.memory.context.memory_context_messages", side_effect=slow_memory_context):
            tick_task = asyncio.create_task(ticker())
            result = await runtime.run("你好")
            await tick_task

        assert result.status == "done"
        assert observed_threads and observed_threads[0][0] != observed_threads[0][1]
        assert ticks == 5
        value = timing.snapshot("memory", has_text=False)
        assert 0 <= value["memory_ms"] <= value["model_request_ms"]
        assert value["retrieval_ms"] is None
        assert value["parallel"] == []

    asyncio.run(scenario())


def test_parallel_read_only_tool_batch_concurrency_and_ordered_backfill() -> None:
    async def scenario() -> None:
        call1_started = asyncio.Event()
        release_call1 = asyncio.Event()
        completion_order: list[str] = []
        clock = 100.0
        attempts: dict[str, int] = {"call-1": 0, "call-2": 0}

        async def handler(arguments: dict, context: ToolContext) -> ToolResult:
            nonlocal clock
            tag = arguments["tag"]
            attempts[tag] += 1
            if tag == "call-1":
                call1_started.set()
                await asyncio.wait_for(release_call1.wait(), timeout=2.0)
                if attempts[tag] == 1:
                    return ToolResult(
                        ok=False,
                        status="failed",
                        message="临时失败",
                        error=ToolError(code="service_unavailable", message="临时失败", retryable=True),
                    )
                completion_order.append(tag)
                return ToolResult(ok=True, status="done", message="结果一", data={"tag": tag})

            # 等待 call-1 进入执行后再返回，证明并发启动而非串行等待。
            await asyncio.wait_for(call1_started.wait(), timeout=2.0)
            # 两次检索共同经过这 500 毫秒，耗时应只统计一次。
            clock += 0.5
            completion_order.append(tag)
            release_call1.set()
            return ToolResult(ok=True, status="done", message="结果二", data={"tag": tag})

        tool_a = _ReadOnlyTool("get_library_context", handler)
        tool_b = _ReadOnlyTool("search_library", handler)
        models = ModelProviderRegistry()
        models.register("scripted", ScriptedModel([]))
        tools = ToolRegistry()
        tools.register_handler(tool_a)
        tools.register_handler(tool_b)
        runtime = AgentRuntime(
            models=models,
            tools=tools,
            model_provider="scripted",
            platform_name="test",
            max_tool_rounds=4,
            max_tool_retries=1,
        )
        streamed: list = []
        ctx = _make_ctx(runtime, executable_tools={"get_library_context", "search_library"}, events_sink=streamed)
        response = ModelResponse(
            tool_calls=[
                ToolCall(id="id-1", name="get_library_context", arguments={"tag": "call-1"}),
                ToolCall(id="id-2", name="search_library", arguments={"tag": "call-2"}),
            ]
        )
        specs = {spec.name: spec for spec in tools.specs()}
        timing = FirstTokenTiming()
        current_timing.set(timing)
        with patch("app.observability.first_token.perf_counter", side_effect=lambda: clock):
            terminal, round_error, retries = await runtime._run_tool_batch(ctx, response, 1, specs, 0)
        value = timing.snapshot("read", has_text=False)
        assert value["retrieval_ms"] == 500
        assert value["parallel"] == ["retrieval_ms"]
        assert value["model_request_ms"] is None

        assert terminal is None and round_error is None and retries == 0
        # call-2 严格先于 call-1 完成，但消息与事件按原始调用顺序回填。
        assert completion_order == ["call-2", "call-1"]
        tool_messages = [msg for msg in ctx.messages if msg.role == "tool"]
        assert [msg.tool_call_id for msg in tool_messages] == ["id-1", "id-2"]
        assert [msg.content for msg in tool_messages] == ["结果一", "结果二"]
        assert [(ev.tool_call_id, ev.status) for ev in ctx.events] == [
            ("id-1", "running"),  # buffered on_retry
            ("id-1", "done"),
            ("id-2", "done"),
        ]
        published_pairs = [(ev.event.tool_call_id, ev.event.status) for ev in streamed if ev.event is not None]
        assert published_pairs == [
            ("id-1", "running"),
            ("id-2", "running"),
            ("id-1", "running"),  # retry
            ("id-1", "done"),
            ("id-2", "done"),
        ]
        assert ctx.budget.state.tool_calls == 2

    asyncio.run(scenario())


def test_parallel_tool_batch_falls_back_to_sequential_on_ineligible_batches() -> None:
    async def scenario() -> None:
        in_flight = 0
        max_in_flight = 0

        async def track_handler(arguments: dict, context: ToolContext) -> ToolResult:
            nonlocal in_flight, max_in_flight
            in_flight += 1
            max_in_flight = max(max_in_flight, in_flight)
            await asyncio.sleep(0.01)
            in_flight -= 1
            return ToolResult(ok=True, status="done", message="ok")

        read_tool = _ReadOnlyTool("search_library", track_handler)
        read_tool_2 = _ReadOnlyTool("get_library_context", track_handler)
        write_tool = _WriteTool("propose_library_knowledge", requires_confirmation=False)
        confirm_tool = _WriteTool("confirm_write", requires_confirmation=True)
        ask_tool = AskUserTool()

        models = ModelProviderRegistry()
        models.register("scripted", ScriptedModel([]))
        tools = ToolRegistry()
        for handler in (read_tool, read_tool_2, write_tool, confirm_tool, ask_tool):
            tools.register_handler(handler)
        runtime = AgentRuntime(models=models, tools=tools, model_provider="scripted", platform_name="test", max_tool_rounds=4)
        specs = {spec.name: spec for spec in tools.specs()}

        # 1. 重复 fingerprint
        in_flight = max_in_flight = 0
        ctx_dup = _make_ctx(runtime, executable_tools={"search_library"})
        resp_dup = ModelResponse(tool_calls=[
            ToolCall(id="d1", name="search_library", arguments={"query": "same"}),
            ToolCall(id="d2", name="search_library", arguments={"query": "same"}),
        ])
        assert runtime._can_parallelize_tool_batch(ctx_dup, resp_dup, specs) is None
        await runtime._run_tool_batch(ctx_dup, resp_dup, 1, specs, 0)
        assert max_in_flight == 1
        assert [m.payload.get("replayed") for m in ctx_dup.messages if m.role == "tool"] == [None, True]

        # 2. 预算不足以覆盖整批
        in_flight = max_in_flight = 0
        tight_budget = ExecutionBudget(limits=ExecutionLimits(max_tool_calls=2))
        tight_budget.state.tool_calls = 1
        ctx_budget = _make_ctx(runtime, executable_tools={"search_library", "get_library_context"}, budget=tight_budget)
        resp_budget = ModelResponse(tool_calls=[
            ToolCall(id="b1", name="get_library_context", arguments={"query": "a"}),
            ToolCall(id="b2", name="search_library", arguments={"query": "b"}),
        ])
        assert runtime._can_parallelize_tool_batch(ctx_budget, resp_budget, specs) is None
        await runtime._run_tool_batch(ctx_budget, resp_budget, 1, specs, 0)
        assert max_in_flight == 1
        tool_msgs = [m for m in ctx_budget.messages if m.role == "tool"]
        assert [m.payload["status"] for m in tool_msgs] == ["done", "blocked"]

        # 3. 包含 ask_user
        ctx_ask = _make_ctx(runtime, executable_tools={"search_library", "ask_user"})
        resp_ask = ModelResponse(tool_calls=[
            ToolCall(id="a1", name="search_library", arguments={"query": "x"}),
            ToolCall(id="a2", name="ask_user", arguments={"question": "选哪个？"}),
        ])
        assert runtime._can_parallelize_tool_batch(ctx_ask, resp_ask, specs) is None

        # 4. 包含非 read_only 工具
        ctx_write = _make_ctx(runtime, executable_tools={"search_library", "propose_library_knowledge"})
        resp_write = ModelResponse(tool_calls=[
            ToolCall(id="w1", name="search_library", arguments={"query": "x"}),
            ToolCall(id="w2", name="propose_library_knowledge", arguments={"statements": ["s"]}),
        ])
        assert runtime._can_parallelize_tool_batch(ctx_write, resp_write, specs) is None

        # 5. 包含 requires_confirmation 工具
        ctx_confirm = _make_ctx(runtime, executable_tools={"search_library", "confirm_write"})
        resp_confirm = ModelResponse(tool_calls=[
            ToolCall(id="c1", name="search_library", arguments={"query": "x"}),
            ToolCall(id="c2", name="confirm_write", arguments={"note": "y"}),
        ])
        assert runtime._can_parallelize_tool_batch(ctx_confirm, resp_confirm, specs) is None

    asyncio.run(scenario())


def test_parallel_tool_batch_cancellation_cleanup_and_failure_backfill() -> None:
    async def scenario() -> None:
        with tempfile.TemporaryDirectory() as tmp_dir:
            db_path = Path(tmp_dir) / "cancel.db"
            init_db(db_path)
            with connect(db_path) as conn:
                conv_id = conn.execute("INSERT INTO conversations (title) VALUES ('c')").lastrowid
                task_id = conn.execute("INSERT INTO conversation_tasks (conversation_id) VALUES (?)", (conv_id,)).lastrowid
            store = AgentRunStore(db_path)
            store.start_run("parallel-cancel", conversation_id=conv_id, task_id=task_id, user_content="查询")

            started = {"t1": asyncio.Event(), "t2": asyncio.Event()}
            stopped = {"t1": asyncio.Event(), "t2": asyncio.Event()}

            async def slow_handler(arguments: dict, context: ToolContext) -> ToolResult:
                tag = arguments["tag"]
                started[tag].set()
                try:
                    await asyncio.Future()
                finally:
                    stopped[tag].set()

            models = ModelProviderRegistry()
            models.register("scripted", ScriptedModel([]))
            tools = ToolRegistry()
            tools.register_handler(_ReadOnlyTool("get_library_context", slow_handler))
            tools.register_handler(_ReadOnlyTool("search_library", slow_handler))
            runtime = AgentRuntime(
                models=models, tools=tools, model_provider="scripted",
                platform_name="test", max_tool_rounds=4, run_store=store,
            )
            ctx = _make_ctx(runtime, executable_tools={"get_library_context", "search_library"}, run_id="parallel-cancel")
            response = ModelResponse(tool_calls=[
                ToolCall(id="pc1", name="get_library_context", arguments={"tag": "t1"}),
                ToolCall(id="pc2", name="search_library", arguments={"tag": "t2"}),
            ])
            specs = {spec.name: spec for spec in tools.specs()}
            batch_task = asyncio.create_task(runtime._run_tool_batch(ctx, response, 1, specs, 0))
            await asyncio.wait_for(asyncio.gather(started["t1"].wait(), started["t2"].wait()), timeout=2.0)
            store.request_cancel("parallel-cancel")
            terminal, _, _ = await asyncio.wait_for(batch_task, timeout=2.0)

            assert terminal is not None and terminal.status == "cancelled"
            assert stopped["t1"].is_set() and stopped["t2"].is_set()

        # 部分失败触发 replan 时，必须先回填全部 tool_call_id 的 role='tool' 消息与事件，不重复记录。
        async def partial_fail_handler(arguments: dict, context: ToolContext) -> ToolResult:
            if arguments["tag"] == "fail":
                return ToolResult(
                    ok=False,
                    status="failed",
                    message="未命中索引",
                    error=ToolError(code="index_missing", message="未命中索引"),
                )
            return ToolResult(ok=True, status="done", message="第二条成功")

        replan_model = ScriptedModel([
            ModelResponse(content='{"goal":"换方案","steps":[{"tool_name":"search_library","title":"重试"}]}'),
        ])
        models2 = ModelProviderRegistry()
        models2.register("scripted", replan_model)
        tools2 = ToolRegistry()
        tools2.register_handler(_ReadOnlyTool("get_library_context", partial_fail_handler))
        tools2.register_handler(_ReadOnlyTool("search_library", partial_fail_handler))
        runtime2 = AgentRuntime(models=models2, tools=tools2, model_provider="scripted", platform_name="test", max_tool_rounds=4)
        ctx2 = _make_ctx(runtime2, executable_tools={"get_library_context", "search_library"}, needs_plan=True)
        resp2 = ModelResponse(tool_calls=[
            ToolCall(id="pf1", name="get_library_context", arguments={"tag": "fail"}),
            ToolCall(id="pf2", name="search_library", arguments={"tag": "ok"}),
        ])
        specs2 = {spec.name: spec for spec in tools2.specs()}
        term2, err2, _ = await runtime2._run_tool_batch(ctx2, resp2, 1, specs2, 0)

        assert term2 is None and err2 is None
        assert ctx2.replan_used is True
        tool_msgs = [m for m in ctx2.messages if m.role == "tool"]
        assert [m.tool_call_id for m in tool_msgs] == ["pf1", "pf2"]
        assert [m.payload["status"] for m in tool_msgs] == ["failed", "done"]
        tool_events = [e for e in ctx2.events if e.tool_call_id in {"pf1", "pf2"}]
        assert [(e.tool_call_id, e.status) for e in tool_events] == [("pf1", "failed"), ("pf2", "done")]

        # 致命失败（不可 replan）时，同样先回填全部 tool_call_id，再返回失败结果。
        ctx3 = _make_ctx(runtime2, executable_tools={"get_library_context", "search_library"}, needs_plan=False)
        resp3 = ModelResponse(tool_calls=[
            ToolCall(id="ff1", name="get_library_context", arguments={"tag": "fail"}),
            ToolCall(id="ff2", name="search_library", arguments={"tag": "ok"}),
        ])
        term3, err3, _ = await runtime2._run_tool_batch(ctx3, resp3, 1, specs2, 0)
        assert term3 is not None and term3.status == "failed" and err3 is None
        tool_msgs3 = [m for m in ctx3.messages if m.role == "tool"]
        assert [m.tool_call_id for m in tool_msgs3] == ["ff1", "ff2"]
        assert [m.payload["status"] for m in tool_msgs3] == ["failed", "done"]

        # 外部 asyncio.CancelledError 也会清理所有并发工具子任务。
        ext_started = {"t1": asyncio.Event(), "t2": asyncio.Event()}
        ext_stopped = {"t1": asyncio.Event(), "t2": asyncio.Event()}

        async def hang_handler(arguments: dict, context: ToolContext) -> ToolResult:
            tag = arguments["tag"]
            ext_started[tag].set()
            try:
                await asyncio.Future()
            finally:
                ext_stopped[tag].set()

        tools_ext = ToolRegistry()
        tools_ext.register_handler(_ReadOnlyTool("get_library_context", hang_handler))
        tools_ext.register_handler(_ReadOnlyTool("search_library", hang_handler))
        runtime_ext = AgentRuntime(models=models2, tools=tools_ext, model_provider="scripted", platform_name="test", max_tool_rounds=4)
        ctx_ext = _make_ctx(runtime_ext, executable_tools={"get_library_context", "search_library"})
        resp_ext = ModelResponse(tool_calls=[
            ToolCall(id="ce1", name="get_library_context", arguments={"tag": "t1"}),
            ToolCall(id="ce2", name="search_library", arguments={"tag": "t2"}),
        ])
        ext_task = asyncio.create_task(runtime_ext._run_tool_batch(ctx_ext, resp_ext, 1, {s.name: s for s in tools_ext.specs()}, 0))
        await asyncio.wait_for(asyncio.gather(ext_started["t1"].wait(), ext_started["t2"].wait()), timeout=2.0)
        ext_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(ext_task, timeout=2.0)
        assert ext_stopped["t1"].is_set() and ext_stopped["t2"].is_set()

    asyncio.run(scenario())


def test_dsh_adapter_concurrent_streaming_ordering_and_no_spin() -> None:
    async def scenario() -> None:
        # 1. 50 个流式分片不应受 50ms/次 next_request 串行轮询节流。
        class FastChunksClient:
            running = True

            def __init__(self) -> None:
                self.req_calls = 0
                self._notifs = asyncio.Queue()
                for idx in range(50):
                    self._notifs.put_nowait(Notification(
                        "session.event",
                        {"event": {"type": "assistant/message", "data": {"message": {"content": [{"type": "text", "text": f"c{idx} "}]}}}},
                    ))
                self._notifs.put_nowait(Notification(
                    "session.event",
                    {"event": {"type": "turn/end", "data": {"reason": {"kind": "completed"}}}},
                ))

            async def start(self) -> None:
                return None

            async def initialize(self, params) -> dict:
                return {}

            async def session_query(self, session_id, blocks) -> dict:
                return {}

            async def next_request(self, *, timeout=None):
                self.req_calls += 1
                await asyncio.sleep(timeout or 0.5)
                raise DshTimeoutError("timeout")

            async def next_notification(self, *, timeout=None):
                return await asyncio.wait_for(self._notifs.get(), timeout)

        with tempfile.TemporaryDirectory() as tmp_dir:
            root = Path(tmp_dir)
            connection = {"model_name": "deepseek-v4-flash", "model_base_url": "https://api.deepseek.com", "api_key": "fake"}
            exec_cfg = dsh_manager_module._execution_configuration(connection)
            client = FastChunksClient()
            session = DshSession(1, client, root)
            session.execution_configuration = exec_cfg
            manager = DshRuntimeManager()
            manager._sessions[(0, 1)] = session
            runtime = DshKernelRuntime(manager, connection, tool_ready_grace=0)

            started = time.perf_counter()
            events = [ev async for ev in runtime.run_stream("hi", conversation_id=1)]
            elapsed = time.perf_counter() - started

            deltas = [ev.delta for ev in events if ev.type == "text_delta"]
            assert len(deltas) == 50
            assert elapsed < 0.4
            assert client.req_calls <= 2

            # 2. 同批到达通知与请求时，先处理通知再返回 waiting_user。
            class SimultaneousClient:
                running = True

                async def start(self) -> None:
                    return None

                async def initialize(self, params) -> dict:
                    return {}

                async def session_query(self, session_id, blocks) -> dict:
                    return {}

                async def next_request(self, *, timeout=None):
                    return Notification("approval/request", {"toolName": "ping", "reason": "确认"}, rpc_id="req-1")

                async def next_notification(self, *, timeout=None):
                    return Notification(
                        "session.event",
                        {"event": {"type": "assistant/message", "data": {"message": {"content": [{"type": "text", "text": "先输出一段"}]}}}},
                    )

            session2 = DshSession(2, SimultaneousClient(), root)
            session2.execution_configuration = exec_cfg
            manager._sessions[(0, 2)] = session2
            events2 = [ev async for ev in runtime.run_stream("hi", conversation_id=2)]
            types2 = [ev.type for ev in events2]
            assert types2 == ["run_started", "text_delta", "agent_event", "waiting_user"]
            assert events2[1].delta == "先输出一段"
            assert events2[-1].result.content == "先输出一段"

            # 3. EmptyTurnClient 空转保护：next_request 立即超时时，等待 notif_task 结束，不自旋重建 req_task。
            class EmptyTurnNoSpinClient:
                running = False

                def __init__(self) -> None:
                    self.req_calls = 0

                async def start(self) -> None:
                    return None

                async def initialize(self, params) -> dict:
                    return {}

                async def session_query(self, session_id, blocks) -> dict:
                    return {}

                async def next_request(self, *, timeout=None):
                    self.req_calls += 1
                    raise DshTimeoutError("无请求")

                async def next_notification(self, *, timeout=None):
                    await asyncio.sleep(0.05)
                    return Notification("session.status", {"status": "idle"})

            no_spin_client = EmptyTurnNoSpinClient()
            session3 = DshSession(3, no_spin_client, root)
            session3.execution_configuration = exec_cfg
            manager._sessions[(0, 3)] = session3
            events3 = [ev async for ev in runtime.run_stream("hi", conversation_id=3)]
            assert events3[-1].type == "completed"
            assert no_spin_client.req_calls == 1

            # 4. tool_ready_grace 默认值 3.0 保留不变，保障冷启动兼容性。
            default_runtime = DshKernelRuntime(manager, connection)
            assert default_runtime._tool_ready_grace == 3.0

    asyncio.run(scenario())


@pytest.mark.parametrize("greeting", ["早上好", "下午好", "晚上好", "嗨", "拜拜", "再见", "晚安", "早上好！"])
def test_r4_unambiguous_greetings_skip_classifier(greeting: str) -> None:
    route = route_task(greeting, set(TOOL_SPECS))
    assert route.kind == "conversation"
    assert should_classify_kind(route, greeting) is False


@pytest.mark.parametrize("prompt", ["好的", "收到", "明白", "解释一下事件循环", "什么是知识库？", "帮我理解这件事情"])
def test_r4_ambiguous_confirmations_and_conceptual_prompts_keep_classification(prompt: str) -> None:
    route = route_task(prompt, set(TOOL_SPECS))
    assert should_classify_kind(route, prompt) is True


def test_r4_unambiguous_greeting_runtime_single_call_fast_path() -> None:
    async def scenario() -> None:
        model = ScriptedModel([ModelResponse(content="早上好！")])
        result = await runtime_for(model).run("早上好")
        assert result.status == "done"
        assert len(model.requests) == 1

    asyncio.run(scenario())


@pytest.mark.parametrize("prompt", [
    "翻译这段话：Hello world",
    "优化这段代码：\n```python\nprint(1)\n```",
    "128 * (4 + 6) = ?",
    "不客气",
])
def test_unambiguous_direct_text_prompts_skip_classifier(prompt: str) -> None:
    route = route_task(prompt, set(TOOL_SPECS))
    assert route.kind == "conversation"
    assert should_classify_kind(route, prompt) is False


def test_direct_translation_runtime_single_call_without_classifier() -> None:
    async def scenario() -> None:
        model = ScriptedModel([ModelResponse(content="你好，世界")])
        result = await runtime_for(model).run("翻译这段话：Hello world")
        assert result.status == "done"
        assert len(model.requests) == 1

    asyncio.run(scenario())


@pytest.mark.parametrize("prompt", [
    "这段代码升级 React 19 后失效了，看看社区里大家怎么解决的\n```tsx\nfoo()\n```",
    "翻译成英文发一封给客户的正式邮件：Hello",
    "帮我看看这段报错：\n```text\nTypeError: x is undefined\n```",
])
def test_fenced_and_ambiguous_prompts_keep_classification(prompt: str) -> None:
    route = route_task(prompt, set(TOOL_SPECS))
    assert should_classify_kind(route, prompt) is True


def test_context_or_attachment_keeps_direct_text_classification_while_greetings_skip() -> None:
    trans_route = route_task("翻译这段话：Hello world", set(TOOL_SPECS))
    greeting_route = route_task("不客气", set(TOOL_SPECS))
    assert should_classify_kind(trans_route, "翻译这段话：Hello world", has_context=True) is True
    assert should_classify_kind(greeting_route, "不客气", has_context=True) is False

"""Startup work is bounded and reports its real phase before it finishes."""
from __future__ import annotations

import asyncio
import threading
import pytest

from app.agent.runtime import CLASSIFICATION_MAX_OUTPUT_TOKENS, PLAN_MAX_OUTPUT_TOKENS
from app.domain import AgentMessage, ModelResponse, ToolCall
from app.models import ModelProviderError
from app.models.configured import ConfiguredModelProvider
from app.models.openai_compatible import SYSTEM_PROMPT, OpenAICompatibleProvider
from test_agent_runtime import CountingTool, ScriptedModel, runtime_for, web_evidence_ready


INTENT = ModelResponse(content='{"kind":"conversation","sources":[],"needs_planning":false}')


def test_classification_is_lightweight_without_changing_answer_preferences():
    async def scenario():
        raw = ScriptedModel([INTENT, ModelResponse(content="正式回答")])
        provider = ConfiguredModelProvider(raw, {"temperature": 0.4, "max_output_tokens": 8192}, "high")
        result = await runtime_for(provider).run("解释一下事件循环")
        assert result.status == "done" and len(raw.requests) == 2
        classification, answer = raw.requests
        assert classification.reasoning_effort == "low"
        assert classification.parameters == {"temperature": 0.4, "max_output_tokens": 1024}
        assert classification.tools == [] and classification.tool_choice == "none"
        assert answer.reasoning_effort == "high"
        assert answer.parameters == {"temperature": 0.4, "max_output_tokens": 8192}
    asyncio.run(scenario())


@pytest.mark.parametrize("phase", ["classify", "plan"])
def test_reports_the_phase_while_the_provider_is_still_working(phase):
    async def scenario():
        entered, release = asyncio.Event(), asyncio.Event()
        responses = [INTENT, ModelResponse(content="已回答")]
        gated_call = 0
        if phase == "plan":
            gated_call = 1
            responses = [
                ModelResponse(content='{"kind":"content_creation","sources":["public_web"],"needs_planning":true}'),
                ModelResponse(content='{"goal":"核对公开资料","steps":[{"tool_name":"search_public_web","title":"检索公开资料"}]}'),
                ModelResponse(tool_calls=[ToolCall(id="search", name="search_public_web", arguments={"query":"公开资料"})]),
                web_evidence_ready(),
                ModelResponse(content="已整理。[[web:W1]]"),
                ModelResponse(content='{"verified":true}'),
            ]
        class Gated(ScriptedModel):
            async def generate(self, request):
                if len(self.requests) == gated_call:
                    entered.set()
                    await release.wait()
                return await super().generate(request)
        model, captured = Gated(responses), []
        async def capture(event):
            if event.type == "agent_event":
                captured.append(event.event)
        task = asyncio.create_task(runtime_for(model, CountingTool("search_public_web")).run("帮我理解这件事情", event_callback=capture))
        await asyncio.wait_for(entered.wait(), 1)
        active = next(event for event in captured if event.tool_call_id == f"model-stage-{phase}")
        assert active.status == "running" and active.started_at
        assert active.message == ("正在理解你的请求" if phase == "classify" else "正在规划步骤")
        release.set()
        result = await task
        finished = [event for event in captured if event.tool_call_id == active.tool_call_id][-1]
        assert finished.status == "done" and finished.duration_ms is not None
        assert not any(event.tool_name == "agent_run_state" for event in result.events)
        assert result.status == "done"
    asyncio.run(scenario())


def test_failed_classification_ends_the_phase_without_another_model_call():
    async def scenario():
        captured = []
        async def capture(event):
            if event.type == "agent_event" and event.event.tool_call_id == "model-stage-classify":
                captured.append(event.event)
        model = ScriptedModel([ModelProviderError("service_unavailable", "分类暂不可用"), ModelResponse(content="直接回答")])
        with pytest.raises(ModelProviderError, match="分类暂不可用") as failure:
            await runtime_for(model).run("解释一下事件循环", event_callback=capture)
        assert failure.value.code == "service_unavailable"
        assert len(model.requests) == 1
        assert [event.status for event in captured] == ["running", "failed"]
        assert captured[-1].data["stage"] == "classify"
        assert captured[-1].data["code"] == failure.value.code
    asyncio.run(scenario())


def test_simple_greetings_keep_the_single_call_fast_path():
    async def scenario():
        model = ScriptedModel([ModelResponse(content="你好")])
        assert (await runtime_for(model).run("你好")).status == "done"
        assert len(model.requests) == 1 and model.requests[0].reasoning_effort is None
    asyncio.run(scenario())


@pytest.mark.parametrize("text", ["哈喽啊", "哈喽", "你好呀～👋", "Hi there!", "在吗？"])
def test_standalone_greeting_requests_only_a_short_reply(text):
    model = ScriptedModel([ModelResponse(content="嗨！"), ModelResponse(content="你好！")])
    result = asyncio.run(runtime_for(model).run(text))
    assert result.status == "done"
    assert len(model.requests) == 1
    assert any("一句话" in msg.content and "追问" in msg.content for msg in model.requests[0].messages if msg.role == "system")


def test_greeting_with_a_question_keeps_normal_routing():
    model = ScriptedModel([INTENT, ModelResponse(content="事件循环简介")])
    result = asyncio.run(runtime_for(model).run("哈喽啊，能解释一下事件循环吗？"))
    assert result.status == "done" and len(model.requests) == 2
    assert not any("一句话" in msg.content and "追问" in msg.content for msg in model.requests[1].messages)


def test_execute_phase_matches_pending_model_call():
    async def scenario():
        entered, release = asyncio.Event(), asyncio.Event()
        captured = []

        class Gated(ScriptedModel):
            async def generate(self, request):
                entered.set()
                await release.wait()
                return await super().generate(request)

        async def capture(event):
            if event.type == "agent_event" and event.event.data.get("stage") == "execute":
                captured.append(event.event)

        task = asyncio.create_task(runtime_for(Gated([ModelResponse(content="你好")])).run("你好", event_callback=capture))
        await asyncio.wait_for(entered.wait(), 2)
        assert [(item.status, item.message) for item in captured] == [("running", "正在等待模型响应")]
        release.set()
        assert (await task).status == "done"
        assert [item.status for item in captured] == ["running", "done"]
        assert captured[0].tool_call_id == captured[1].tool_call_id
    asyncio.run(scenario())


def test_plan_stage_sets_low_reasoning_bounded_tokens_and_omits_chat_prompt():
    async def scenario():
        raw = ScriptedModel([
            ModelResponse(content='{"kind":"content_creation","sources":["public_web"],"needs_planning":true}'),
            ModelResponse(content='{"goal":"核对公开资料","steps":[{"tool_name":"search_public_web","title":"检索公开资料"}]}'),
            ModelResponse(tool_calls=[ToolCall(id="search", name="search_public_web", arguments={"query": "公开资料"})]),
            web_evidence_ready(),
            ModelResponse(content="已整理。[[web:W1]]"),
            ModelResponse(content='{"verified":true}'),
        ])
        provider = ConfiguredModelProvider(raw, {"temperature": 0.4, "max_output_tokens": 8192}, "high")
        result = await runtime_for(provider, CountingTool("search_public_web")).run("帮我调研并整理公开资料")
        assert result.status == "done"
        classification, planning, execute_req = raw.requests[0], raw.requests[1], raw.requests[2]

        assert classification.include_chat_system_prompt is False
        assert classification.reasoning_effort == "low"
        assert classification.parameters == {"temperature": 0.4, "max_output_tokens": CLASSIFICATION_MAX_OUTPUT_TOKENS}

        assert planning.include_chat_system_prompt is False
        assert planning.reasoning_effort == "low"
        assert planning.parameters == {"temperature": 0.4, "max_output_tokens": PLAN_MAX_OUTPUT_TOKENS}

        assert execute_req.include_chat_system_prompt is True
        assert execute_req.reasoning_effort == "high"
        assert execute_req.parameters == {"temperature": 0.4, "max_output_tokens": 8192}

        wire_plan = OpenAICompatibleProvider("test-key", "test-model")._request_arguments(planning)
        assert all(SYSTEM_PROMPT[:40] not in (m.get("content") or "") for m in wire_plan["messages"])
    asyncio.run(scenario())


def test_memory_context_runs_in_thread_concurrently_with_classify(monkeypatch):
    import app.agent.memory.context as memory_context_module

    async def scenario():
        loop = asyncio.get_running_loop()
        main_thread_id = threading.main_thread().ident
        memory_started = asyncio.Event()
        release_memory = threading.Event()
        observed_threads: list[int | None] = []

        def fake_memory_context(user_content: str, *, db_path=None):
            observed_threads.append(threading.current_thread().ident)
            loop.call_soon_threadsafe(memory_started.set)
            assert release_memory.wait(timeout=2.0)
            return [AgentMessage(role="system", content="[记忆] 并发记忆")]

        monkeypatch.setattr(memory_context_module, "memory_context_messages", fake_memory_context)

        class ConcurrentClassifyModel(ScriptedModel):
            async def generate(self, request):
                if len(self.requests) == 0:
                    await asyncio.wait_for(memory_started.wait(), timeout=2.0)
                    release_memory.set()
                return await super().generate(request)

        model = ConcurrentClassifyModel([INTENT, ModelResponse(content="正式回答")])
        result = await runtime_for(model).run("解释一下事件循环")
        assert result.status == "done"
        assert len(model.requests) == 2
        assert len(observed_threads) == 1 and observed_threads[0] != main_thread_id
        assert any("[记忆] 并发记忆" in msg.content for msg in model.requests[1].messages)

    asyncio.run(scenario())


def test_memory_task_cleans_up_when_classify_fails_fatally(monkeypatch):
    import app.agent.memory.context as memory_context_module

    async def scenario():
        loop = asyncio.get_running_loop()
        memory_started = asyncio.Event()
        unretrieved_errors: list[dict] = []
        original_handler = loop.get_exception_handler()
        loop.set_exception_handler(lambda _loop, context: unretrieved_errors.append(context))

        def failing_memory_context(user_content: str, *, db_path=None):
            loop.call_soon_threadsafe(memory_started.set)
            raise RuntimeError("background memory error")

        monkeypatch.setattr(memory_context_module, "memory_context_messages", failing_memory_context)

        class FailingClassifyModel(ScriptedModel):
            async def generate(self, request):
                await asyncio.wait_for(memory_started.wait(), timeout=2.0)
                raise ModelProviderError("model_capability_unavailable", "模型不可用")

        try:
            with pytest.raises(ModelProviderError):
                await runtime_for(FailingClassifyModel([])).run("解释一下事件循环")
        finally:
            loop.set_exception_handler(original_handler)

        current = asyncio.current_task()
        dangling = [task for task in asyncio.all_tasks() if task is not current and not task.done()]
        assert dangling == []
        assert unretrieved_errors == []

    asyncio.run(scenario())

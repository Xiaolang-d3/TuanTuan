from __future__ import annotations

import asyncio
from collections import OrderedDict
import json
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from app import db
from app.agent import bootstrap, image_review
from app.agent.run_store import AgentRunStore
from app.agent.runtime import AgentRuntime
from app.attachments import cos, service as attachment_service
from app.chat import execution as chat_execution
from app.chat.conversations import create_conversation, ensure_active_task
from app.chat.service import save_chat_message
from app.config import Settings
from app.domain import (
    AgentMessage,
    AgentRunResult,
    AgentStreamEvent,
    ModelRequest,
    ModelResponse,
)
from app.models import ModelProviderRegistry
from app.models.anthropic_messages import AnthropicMessagesProvider
from app.models.auto_negotiating import AutoNegotiatingModelProvider, protocol_cache_version
from app.models.chatgpt_subscription import ChatGPTSubscriptionProvider
from app.models.configured import ConfiguredModelProvider
from app.models.gemini_generate_content import GeminiGenerateContentProvider
from app.models.litellm_provider import LiteLLMProvider
from app.models.litellm_router import RouteTarget, RoutedModelProvider
from app.models.ollama_chat import OllamaChatProvider
from app.models.openai_compatible import OpenAICompatibleProvider
from app.models.openai_responses import OpenAIResponsesProvider
from app.search_options import WebSearchOptions
from app.tools import ToolRegistry


def _sse_stream(text: str) -> httpx.Response:
    wire = (
        f"event: response.output_text.delta\r\ndata: {json.dumps({'type': 'response.output_text.delta', 'delta': text})}\r\n\r\n"
        f"event: response.completed\r\ndata: {json.dumps({'type': 'response.completed', 'response': {'status': 'completed', 'output': [{'type': 'message', 'role': 'assistant', 'content': [{'type': 'output_text', 'text': text}]}]}})}\r\n\r\n"
    )
    return httpx.Response(200, headers={"Content-Type": "text/event-stream; charset=utf-8"}, content=wire.encode("utf-8"))


def test_chatgpt_subscription_reuses_client_respects_loop_affinity_and_aclose(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.models import chatgpt_subscription

    created_clients: list[httpx.AsyncClient] = []
    init_kwargs: list[dict] = []
    closed_ids: list[int] = []
    real_async_client = httpx.AsyncClient

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/models"):
            return httpx.Response(200, json={"models": [{"visibility": "list", "slug": "gpt-test"}]})
        return _sse_stream("ok")

    def make_client(**kwargs):
        init_kwargs.append(kwargs)
        client = real_async_client(**kwargs, transport=httpx.MockTransport(handler))
        orig_aclose = client.aclose

        async def tracked_aclose():
            closed_ids.append(id(client))
            await orig_aclose()

        client.aclose = tracked_aclose  # type: ignore[method-assign]
        created_clients.append(client)
        return client

    async def access_token() -> str:
        return "tok.value"

    monkeypatch.setattr(chatgpt_subscription.httpx, "AsyncClient", make_client)
    provider = ChatGPTSubscriptionProvider(model="gpt-test", access_token=access_token, timeout_seconds=12)
    req = ModelRequest(messages=[AgentMessage(role="user", content="hi")])

    async def same_loop_calls() -> None:
        assert await provider.list_models() == ["gpt-test"]
        assert (await provider.generate(req)).content == "ok"
        assert await provider.list_models() == ["gpt-test"]
        assert len(created_clients) == 1
        assert not created_clients[0].is_closed

    asyncio.run(same_loop_calls())
    assert len(created_clients) == 1
    assert init_kwargs == [{"timeout": 12, "trust_env": False, "follow_redirects": False}]
    assert closed_ids == []

    # New asyncio.run() loop must replace the client instead of reusing the closed-loop client.
    async def second_loop_call() -> None:
        assert (await provider.generate(req)).content == "ok"
        assert len(created_clients) == 2
        assert created_clients[1] is not created_clients[0]
        await provider.aclose()
        assert created_clients[1].is_closed
        assert provider._http_client is None
        assert provider._client_loop is None

    asyncio.run(second_loop_call())
    assert id(created_clients[1]) in closed_ids


def test_model_providers_and_wrappers_implement_aclose(monkeypatch: pytest.MonkeyPatch) -> None:
    async def exercise() -> None:
        openai_p = OpenAICompatibleProvider(api_key="k", model="m")
        openai_close = AsyncMock()
        monkeypatch.setattr(openai_p._client, "close", openai_close)
        await openai_p.aclose()
        openai_close.assert_awaited_once()

        resp_p = OpenAIResponsesProvider(api_key="k", model="m")
        resp_close = AsyncMock()
        monkeypatch.setattr(resp_p._client, "close", resp_close)
        await resp_p.aclose()
        resp_close.assert_awaited_once()

        for cls in (AnthropicMessagesProvider, GeminiGenerateContentProvider, OllamaChatProvider):
            p = cls(api_key="k", model="m")
            c_mock = AsyncMock()
            monkeypatch.setattr(p._client, "aclose", c_mock)
            await p.aclose()
            c_mock.assert_awaited_once()

        inner = SimpleNamespace(name="inner", models_url="u", aclose=AsyncMock())
        configured = ConfiguredModelProvider(inner, {"temperature": 0.2})
        await configured.aclose()
        inner.aclose.assert_awaited_once()

        version_before = protocol_cache_version()
        p1 = SimpleNamespace(aclose=AsyncMock())
        p2 = SimpleNamespace(aclose=AsyncMock())
        auto = AutoNegotiatingModelProvider([("openai", p1), ("responses", p2)], "k")
        await auto.aclose()
        p1.aclose.assert_awaited_once()
        p2.aclose.assert_awaited_once()
        assert protocol_cache_version() == version_before

        litellm_p = LiteLLMProvider(api_key="k", model="m", protocol="anthropic")
        native_close = AsyncMock()
        hosted_close = AsyncMock()
        monkeypatch.setattr(litellm_p._native, "aclose", native_close)
        litellm_p._hosted_client = SimpleNamespace(close=hosted_close)
        await litellm_p.aclose()
        native_close.assert_awaited_once()
        hosted_close.assert_awaited_once()
        assert litellm_p._hosted_client is None

        primary = SimpleNamespace(name="openai", models_url="u", aclose=AsyncMock())
        fb_provider = SimpleNamespace(aclose=AsyncMock())
        fb_target = RouteTarget(identity={"profile_id": "fb"}, provider=fb_provider)  # type: ignore[arg-type]
        router_obj = SimpleNamespace(aclose=AsyncMock(), async_client=SimpleNamespace(aclose=AsyncMock()))
        routed = RoutedModelProvider(
            primary=primary,
            primary_identity={"profile_id": "p"},
            primary_parameters=None,
            primary_reasoning_effort=None,
            fallbacks={"general": [fb_target], "context_window": [fb_target]},
            policy={},
        )
        routed._routers["openai"] = router_obj
        await routed.aclose()
        primary.aclose.assert_awaited_once()
        fb_provider.aclose.assert_awaited_once()
        router_obj.aclose.assert_awaited_once()
        router_obj.async_client.aclose.assert_awaited_once()
        assert routed._routers == {}

    asyncio.run(exercise())


def test_image_review_closes_temporary_provider_on_success_and_error(monkeypatch: pytest.MonkeyPatch) -> None:
    providers: list[SimpleNamespace] = []

    def make_provider(**_kwargs):
        provider = SimpleNamespace(generate=AsyncMock(), aclose=AsyncMock())
        providers.append(provider)
        return provider

    monkeypatch.setattr(image_review, "build_model_provider", make_provider)
    connection = {
        "model_protocol": "openai",
        "api_key": "k",
        "model_name": "gpt-4o",
        "model_base_url": "https://api.example.invalid/v1",
    }
    req = ModelRequest(messages=[AgentMessage(role="user", content="check")])

    # Success path
    resp = asyncio.run(image_review.request_image_skill_model(connection, req))
    assert resp is providers[0].generate.return_value
    providers[0].aclose.assert_awaited_once()

    # Failure path
    def failing_provider(**_kwargs):
        provider = SimpleNamespace(
            generate=AsyncMock(side_effect=RuntimeError("boom")),
            aclose=AsyncMock(),
        )
        providers.append(provider)
        return provider

    monkeypatch.setattr(image_review, "build_model_provider", failing_provider)
    with pytest.raises(RuntimeError, match="boom"):
        asyncio.run(image_review.request_image_skill_model(connection, req))
    providers[1].aclose.assert_awaited_once()


def test_attachment_store_reuses_minio_and_cos_clients_and_honors_monkeypatches(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    attachment_service._MINIO_CLIENT_CACHE.clear()
    attachment_service._COS_STORAGE_CACHE.clear()

    # 1. MinIO reuse across instances + separate public endpoint key + instance monkeypatch
    created_minio: list[tuple[tuple, dict, object]] = []

    class FakeMinio:
        def __init__(self, *args, **kwargs):
            created_minio.append((args, kwargs, self))

    import minio as minio_pkg

    monkeypatch.setattr(minio_pkg, "Minio", FakeMinio)
    minio_settings = Settings(
        attachment_storage="minio",
        minio_endpoint="http://127.0.0.1:9000",
        minio_public_endpoint="https://cdn.example.test",
        minio_access_key="ak",
        minio_secret_key="sk",
        minio_secure=False,
    )
    monkeypatch.setattr(attachment_service, "get_settings", lambda: minio_settings)
    monkeypatch.setattr(attachment_service, "attachments_dir", lambda: tmp_path / "att")

    s1 = attachment_service.get_attachment_store()
    s2 = attachment_service.get_attachment_store()
    c1 = s1._minio_client()
    c2 = s2._minio_client()
    c_pub = s2._minio_client(endpoint=minio_settings.minio_public_endpoint)
    assert c1 is c2
    assert c_pub is not c1
    assert len(created_minio) == 2

    patched_client = Mock()
    monkeypatch.setattr(s1, "_minio_client", lambda endpoint=None: patched_client)
    assert s1._minio_client() is patched_client

    # 2. COS reuse across get_attachment_store() + cos.Session monkeypatch isolation
    cos_settings = Settings(
        attachment_storage="cos",
        cos_region="ap-guangzhou",
        cos_bucket="attachments-1250000000",
        cos_secret_id="id-1",
        cos_secret_key="key-1",
    )
    monkeypatch.setattr(attachment_service, "get_settings", lambda: cos_settings)

    session1 = Mock()
    monkeypatch.setattr(cos, "Session", lambda: session1)
    cos_store_1 = attachment_service.get_attachment_store()
    cos_store_2 = attachment_service.get_attachment_store()
    st1 = cos_store_1._cos_storage()
    st2 = cos_store_2._cos_storage()
    assert st1 is st2
    assert session1.client.call_count == 1

    # Changing cos.Session monkeypatch invalidates lookup and builds fresh storage.
    session2 = Mock()
    monkeypatch.setattr(cos, "Session", lambda: session2)
    st3 = attachment_service.get_attachment_store()._cos_storage()
    assert st3 is not st1
    assert session2.client.call_count == 1


def _fake_runtime_with_provider(provider: object) -> AgentRuntime:
    models = ModelProviderRegistry()
    models.register("p1", provider)  # type: ignore[arg-type]
    return AgentRuntime(
        models=models,
        tools=ToolRegistry(),
        model_provider="p1",
        platform_name="manual",
        max_tool_rounds=2,
        run_store=None,
    )


def test_bootstrap_lru_eviction_and_deferred_close_during_active_stream(monkeypatch: pytest.MonkeyPatch) -> None:
    bootstrap._components.clear()
    closed_ids: list[int] = []
    built: list[tuple[str, object, AgentRuntime]] = []

    def fake_build(connection: dict):
        tag = connection["model_name"]
        provider = SimpleNamespace(
            name="openai",
            aclose=AsyncMock(side_effect=lambda t=tag: closed_ids.append(t)),
        )
        rt = bootstrap._attach_runtime_lifecycle(_fake_runtime_with_provider(provider))
        built.append((tag, provider, rt))
        return rt, {"active_model_name": tag}

    monkeypatch.setattr(bootstrap, "_build_components", fake_build)
    monkeypatch.setattr(bootstrap, "_runtime_cache_key", lambda conn: (1, conn["model_name"]))
    monkeypatch.setattr(bootstrap, "current_user_id", lambda: 1)

    try:
        # Fill up to MAX_CACHED_COMPONENTS (64).
        for idx in range(bootstrap.MAX_CACHED_COMPONENTS):
            bootstrap._cached_components({"model_name": f"m-{idx}"})
        assert len(bootstrap._components) == bootstrap.MAX_CACHED_COMPONENTS
        assert closed_ids == []

        # Touch m-0 so m-1 becomes the LRU victim.
        bootstrap._cached_components({"model_name": "m-0"})
        bootstrap._cached_components({"model_name": "m-64"})
        assert len(bootstrap._components) == bootstrap.MAX_CACHED_COMPONENTS
        assert (1, "m-1") not in bootstrap._components
        assert (1, "m-0") in bootstrap._components
        assert closed_ids == ["m-1"]

        # Active stream must defer closure until stream finishes.
        active_rt = bootstrap._components[(1, "m-0")][0]
        events_yielded: list[str] = []

        async def fake_run_body(*_args, event_callback=None, **_kwargs):
            await event_callback(AgentStreamEvent(type="text_delta", delta="hello"))
            # Reload while active inside run_stream -> run: must NOT close active_rt yet!
            bootstrap.reload_agent_components()
            assert "m-0" not in closed_ids
            return AgentRunResult(content="hello", provider="p1", platform="manual", rounds=1)

        # Patch the underlying unbound AgentRuntime.run for this instance via its closure-free method?
        # Instead, build an AgentRuntime whose _run is patched, or test tracked_run_stream directly:
        async def stub_run_and_reload(*_args, **kwargs):
            return await fake_run_body(*_args, **kwargs)

        active_rt_inner = _fake_runtime_with_provider(
            SimpleNamespace(name="openai", aclose=AsyncMock(side_effect=lambda: closed_ids.append("m-active")))
        )
        monkeypatch.setattr(active_rt_inner, "run", stub_run_and_reload)
        bootstrap._attach_runtime_lifecycle(active_rt_inner)
        bootstrap._components[(1, "m-active")] = (active_rt_inner, {"active_model_name": "m-active"})

        async def active_scenario() -> None:
            async for ev in active_rt_inner.run_stream("hi"):
                events_yielded.append(ev.type)
                if ev.type == "text_delta":
                    assert "m-active" not in closed_ids
            assert "m-active" in closed_ids

        asyncio.run(active_scenario())
        assert events_yielded == ["run_started", "text_delta", "completed"]
        assert len(bootstrap._components) == 0
    finally:
        bootstrap._components.clear()


def test_bootstrap_cross_loop_reload_uses_owning_loop_and_never_calls_cross_loop_asyncio_run() -> None:
    bootstrap._components.clear()
    close_threads: list[int] = []
    provider = SimpleNamespace(aclose=AsyncMock(side_effect=lambda: close_threads.append(threading.get_ident())))
    rt = bootstrap._attach_runtime_lifecycle(_fake_runtime_with_provider(provider))

    loop = asyncio.new_event_loop()
    loop_thread_id: list[int] = []
    ready = threading.Event()

    def run_loop() -> None:
        loop_thread_id.append(threading.get_ident())
        asyncio.set_event_loop(loop)
        ready.set()
        loop.run_forever()

    thread = threading.Thread(target=run_loop, daemon=True)
    thread.start()
    ready.wait(timeout=5)
    try:
        # Simulate runtime having run on `loop`.
        rt._lifecycle.owning_loop = loop  # type: ignore[attr-defined]
        bootstrap._components[(None, "cross-loop")] = (rt, {})

        # Call reload_agent_components() from main thread while `loop` is running on worker thread.
        orig_uid = bootstrap.current_user_id
        bootstrap.current_user_id = lambda: None  # type: ignore[assignment]
        try:
            bootstrap.reload_agent_components()
        finally:
            bootstrap.current_user_id = orig_uid  # type: ignore[assignment]

        # Give owning loop a moment to process run_coroutine_threadsafe task.
        done = threading.Event()
        loop.call_soon_threadsafe(done.set)
        done.wait(timeout=5)
        # Wait for coroutine task execution.
        fut = asyncio.run_coroutine_threadsafe(asyncio.sleep(0.02), loop)
        fut.result(timeout=5)
        assert close_threads == loop_thread_id
    finally:
        loop.call_soon_threadsafe(loop.stop)
        thread.join(timeout=5)
        loop.close()
        bootstrap._components.clear()


def _setup_execution_context(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    run_id: str,
    kernel: str = "tuantuan",
    kernel_runtime=None,
    local_result: AgentRunResult | None = None,
    image_skill_request: dict | None = None,
):
    db_path = tmp_path / f"{run_id}.db"
    monkeypatch.setattr(db, "DB_PATH", db_path)
    db.init_db(db_path)
    cid = create_conversation("执行测试", kernel=kernel, db_path=db_path)["id"]
    task_id = ensure_active_task(cid, db_path=db_path)
    user_msg = save_chat_message("user", "测试问题", conversation_id=cid, task_id=task_id)
    run_store = AgentRunStore(db_path)
    run_store.start_run(run_id, conversation_id=cid, task_id=task_id, user_content="测试问题")
    run_store.bind_messages(run_id, user_message_id=user_msg["id"])

    from app.chat.run_messages import RunMessages
    from app.chat.run_recovery import RunRecovery

    ctx = chat_execution._RunContext(
        run_id=run_id,
        conversation_id=cid,
        conversation_kernel=kernel,
        run_store=run_store,
        recovery=RunRecovery(
            persisted_run=run_store.get_run(run_id),
            cached_execution=None,
            recovering_terminal_result=False,
            recovered_user_message=None,
        ),
        messages=RunMessages(
            task_id=task_id,
            user_message=user_msg,
            agent_input="测试问题",
            history=[],
            image_urls=[],
        ),
        kernel_runtime=kernel_runtime,
        model_selection={"profile_id": "p1"},
        resume_snapshot=None,
        dsh_waiting=False,
        routing_content="测试问题",
        search_options=WebSearchOptions(),
        skill_binding=None,
        local_result=local_result,
        image_skill_request=image_skill_request,
    )
    return ctx, run_store


def test_execution_skips_duplicate_finish_only_for_builtin_agent_runtime_terminal(
    tmp_path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.agent.kernels.builtin import BuiltinKernelRuntime

    # 1. Builtin AgentRuntime with _run_store + terminal event -> execution.py must NOT call run_store.finish() again.
    ctx1, store1 = _setup_execution_context(
        tmp_path,
        monkeypatch,
        run_id="run-builtin-dedup",
    )
    agent_rt = AgentRuntime(
        models=ModelProviderRegistry(),
        tools=ToolRegistry(),
        model_provider="p1",
        platform_name="manual",
        max_tool_rounds=1,
        run_store=store1,
    )
    monkeypatch.setattr(
        agent_rt,
        "run",
        AsyncMock(return_value=AgentRunResult(content="done", provider="p1", platform="manual", rounds=1)),
    )
    ctx1 = chat_execution._RunContext(**{**ctx1.__dict__, "kernel_runtime": BuiltinKernelRuntime(agent_rt)})
    finish_calls_1: list[str] = []
    orig_finish_1 = store1.finish
    monkeypatch.setattr(store1, "finish", lambda rid, res: (finish_calls_1.append(rid), orig_finish_1(rid, res))[1])
    asyncio.run(chat_execution._execute_run(ctx1, asyncio.Queue(), (0, ctx1.conversation_id)))
    # AgentRuntime.run_stream calls finish() once; execution.py must not call it a second time.
    assert finish_calls_1 == ["run-builtin-dedup"]
    assert store1.get_run("run-builtin-dedup")["status"] == "completed"

    # 2. Non-AgentRuntime stub (like test_chat_streaming.py Runtime()) -> STILL calls run_store.finish().
    class StubRuntime:
        async def run_stream(self, *_args, **_kwargs):
            yield AgentStreamEvent(
                type="completed",
                result=AgentRunResult(content="stub", provider="test", platform="manual", rounds=1),
            )

    ctx2, store2 = _setup_execution_context(
        tmp_path,
        monkeypatch,
        run_id="run-stub",
        kernel_runtime=BuiltinKernelRuntime(StubRuntime()),
    )
    finish_calls_2: list[str] = []
    orig_finish_2 = store2.finish
    monkeypatch.setattr(store2, "finish", lambda rid, res: (finish_calls_2.append(rid), orig_finish_2(rid, res))[1])
    asyncio.run(chat_execution._execute_run(ctx2, asyncio.Queue(), (0, ctx2.conversation_id)))
    assert finish_calls_2 == ["run-stub"]

    # 3. DSH kernel -> STILL calls run_store.finish().
    class DshStubRuntime:
        async def run_stream(self, *_args, **_kwargs):
            yield AgentStreamEvent(
                type="completed",
                result=AgentRunResult(content="dsh", provider="dsh", platform="manual", rounds=1),
            )

    ctx3, store3 = _setup_execution_context(
        tmp_path,
        monkeypatch,
        run_id="run-dsh",
        kernel="dsh",
        kernel_runtime=DshStubRuntime(),
    )
    finish_calls_3: list[str] = []
    orig_finish_3 = store3.finish
    monkeypatch.setattr(store3, "finish", lambda rid, res: (finish_calls_3.append(rid), orig_finish_3(rid, res))[1])
    asyncio.run(chat_execution._execute_run(ctx3, asyncio.Queue(), (0, ctx3.conversation_id)))
    assert finish_calls_3 == ["run-dsh"]

    # 4. Builtin AgentRuntime raising Exception or CancelledError before terminal event -> STILL calls run_store.finish().
    for exc_to_raise, rid in ((RuntimeError("boom"), "run-exc"), (asyncio.CancelledError(), "run-cancel")):
        ctx_err, store_err = _setup_execution_context(
            tmp_path,
            monkeypatch,
            run_id=rid,
        )
        err_rt = AgentRuntime(
            models=ModelProviderRegistry(),
            tools=ToolRegistry(),
            model_provider="p1",
            platform_name="manual",
            max_tool_rounds=1,
            run_store=store_err,
        )

        async def raising_stream(*_args, exc=exc_to_raise, **_kwargs):
            raise exc
            yield  # pragma: no cover

        monkeypatch.setattr(err_rt, "run_stream", raising_stream)
        ctx_err = chat_execution._RunContext(**{**ctx_err.__dict__, "kernel_runtime": BuiltinKernelRuntime(err_rt)})
        calls: list[str] = []
        orig_finish = store_err.finish
        monkeypatch.setattr(store_err, "finish", lambda r, res, c=calls, o=orig_finish: (c.append(r), o(r, res))[1])
        asyncio.run(chat_execution._execute_run(ctx_err, asyncio.Queue(), (0, ctx_err.conversation_id)))
        assert calls == [rid]

    # 5. local_result and image_skill paths -> STILL call run_store.finish().
    ctx_local, store_local = _setup_execution_context(
        tmp_path,
        monkeypatch,
        run_id="run-local",
        local_result=AgentRunResult(content="local", provider="local", platform="local", rounds=0),
    )
    local_calls: list[str] = []
    orig_local_finish = store_local.finish
    monkeypatch.setattr(store_local, "finish", lambda r, res: (local_calls.append(r), orig_local_finish(r, res))[1])
    asyncio.run(chat_execution._execute_run(ctx_local, asyncio.Queue(), (0, ctx_local.conversation_id)))
    assert local_calls == ["run-local"]

    ctx_img, store_img = _setup_execution_context(
        tmp_path,
        monkeypatch,
        run_id="run-img",
        image_skill_request={"prompt": "cat"},
    )
    img_calls: list[str] = []
    orig_img_finish = store_img.finish
    monkeypatch.setattr(store_img, "finish", lambda r, res: (img_calls.append(r), orig_img_finish(r, res))[1])
    monkeypatch.setattr(
        chat_execution,
        "run_image_skill",
        AsyncMock(return_value=AgentRunResult(content="img", provider="img", platform="manual", rounds=0)),
    )
    asyncio.run(chat_execution._execute_run(ctx_img, asyncio.Queue(), (0, ctx_img.conversation_id)))
    assert img_calls == ["run-img"]

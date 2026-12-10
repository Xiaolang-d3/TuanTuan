"""智能体响应速度优化回归测试：异步检查点、向量模型预热、联网搜索缓存与稳定缓存键。"""
from __future__ import annotations

import asyncio
import sys
import threading
import time
import types
from pathlib import Path

import pytest

from app import db
from app.agent.run_store import AgentRunStore
from app.agent.runtime import AgentRuntime
from app.config import Settings
from app.domain import ModelRequest, ModelResponse, ToolCall
from app.extensions.contracts import ExtensionContext
from app.extensions.repository import ExtensionRepository
from app.extensions.skills import SkillService
from app.knowledge import embeddings as embeddings_mod
from app.models import ModelProviderRegistry
from app.research.options import SearchResponse
from app.search_options import WebSearchOptions
from app.tools import SearchPublicWebTool, ToolContext, ToolRegistry
from app.tools import search_public_web as search_tool_mod
from app.tools.load_skill import LoadSkillTool
from app.workspace import use_workspace


class _CaptureModel:
    name = "capture"

    def __init__(self, responses: list[ModelResponse]) -> None:
        self._responses = list(responses)
        self.requests: list[ModelRequest] = []

    async def generate(self, request: ModelRequest) -> ModelResponse:
        self.requests.append(request)
        if not request.include_chat_system_prompt:
            return ModelResponse(content=(
                '{"kind":"conversation","goal":"周末旅行","sources":[],"needs_planning":false,'
                '"expects_draft":false,"image_request":"none"}'
            ))
        return self._responses.pop(0)


def test_checkpoint_run_async_offloads_to_worker_thread_and_respects_monkeypatch(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    db_path = tmp_path / "checkpoint_async.db"
    db.init_db(db_path)
    with db.connect(db_path) as conn:
        conv_id = conn.execute("INSERT INTO conversations (title) VALUES ('异步检查点')").lastrowid
        task_id = conn.execute("INSERT INTO conversation_tasks (conversation_id) VALUES (?)", (conv_id,)).lastrowid
    store = AgentRunStore(db_path)
    store.start_run("run-async-cp", conversation_id=conv_id, task_id=task_id, user_content="你好")

    models = ModelProviderRegistry()
    models.register("capture", _CaptureModel([ModelResponse(content="完成")]))
    runtime = AgentRuntime(models=models, tools=ToolRegistry(), model_provider="capture", platform_name="test", max_tool_rounds=2, run_store=store)

    recorded_threads: list[int] = []
    main_thread_id: int | None = None
    orig_checkpoint = store.checkpoint

    def tracking_checkpoint(run_id: str, snapshot):
        recorded_threads.append(threading.get_ident())
        return orig_checkpoint(run_id, snapshot)

    monkeypatch.setattr(store, "checkpoint", tracking_checkpoint)

    async def run_normal() -> None:
        nonlocal main_thread_id
        main_thread_id = threading.get_ident()
        result = await runtime.run("你好", conversation_id=conv_id, task_id=task_id, run_id="run-async-cp")
        assert result.status == "done"

    asyncio.run(run_normal())
    assert recorded_threads
    assert all(tid != main_thread_id for tid in recorded_threads)

    # 保留同步 monkeypatch _checkpoint_run 的兼容行为。
    patched_calls: list[int] = []
    models2 = ModelProviderRegistry()
    models2.register("capture", _CaptureModel([ModelResponse(content="完成")]))
    runtime2 = AgentRuntime(models=models2, tools=ToolRegistry(), model_provider="capture", platform_name="test", max_tool_rounds=2, run_store=store)
    monkeypatch.setattr(runtime2, "_checkpoint_run", lambda ctx, *, rounds_used: patched_calls.append(rounds_used))
    asyncio.run(runtime2.run("你好", conversation_id=conv_id, task_id=task_id, run_id="run-async-cp"))
    assert patched_calls == [0]


def test_fastembed_thread_safe_load_and_warmup_conditions(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    embeddings_mod.reset_embedder()
    load_count = 0
    load_lock = threading.Lock()

    class FakeTextEmbedding:
        def __init__(self, model_name: str, cache_dir: str) -> None:
            nonlocal load_count
            time.sleep(0.02)
            with load_lock:
                load_count += 1
            self.model_name = model_name
            self.cache_dir = cache_dir

        def embed(self, texts: list[str]):
            return [[1.0, 0.0] for _ in texts]

    fake_module = types.SimpleNamespace(TextEmbedding=FakeTextEmbedding)
    monkeypatch.setitem(sys.modules, "fastembed", fake_module)
    monkeypatch.setenv("EMBEDDING_CACHE_DIR", str(tmp_path / "fe-cache"))

    # 1. hash 模式跳过预热
    monkeypatch.setenv("EMBEDDING_BACKEND", "hash")
    embeddings_mod.reset_embedder()
    assert embeddings_mod.warmup_embedder() is False

    # 2. auto 且本地缓存为空时跳过预热，避免启动时触发网络下载
    monkeypatch.setenv("EMBEDDING_BACKEND", "auto")
    embeddings_mod.reset_embedder()
    assert embeddings_mod.warmup_embedder() is False
    assert load_count == 0

    # 3. 关闭 EMBEDDING_WARMUP 时跳过
    (tmp_path / "fe-cache").mkdir(parents=True, exist_ok=True)
    (tmp_path / "fe-cache" / "model.onnx").write_bytes(b"stub")
    monkeypatch.setenv("EMBEDDING_WARMUP", "0")
    embeddings_mod.reset_embedder()
    assert embeddings_mod.warmup_embedder() is False

    # 4. 本地已有缓存且开启预热时成功加载，且多线程并发只初始化一次
    monkeypatch.setenv("EMBEDDING_WARMUP", "1")
    embeddings_mod.reset_embedder()
    embedder = embeddings_mod.get_embedder()
    barrier = threading.Barrier(4)
    loaded_models: list[object] = []

    def worker() -> None:
        barrier.wait()
        loaded_models.append(embedder._load())

    threads = [threading.Thread(target=worker) for _ in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert load_count == 1
    assert len({id(item) for item in loaded_models}) == 1
    assert embeddings_mod.warmup_embedder() is True
    embeddings_mod.reset_embedder()


def test_search_public_web_ttl_cache_respects_approval_ttl_and_isolation(monkeypatch: pytest.MonkeyPatch) -> None:
    search_tool_mod.clear_web_search_cache()
    now_holder = {"now": 100.0}
    monkeypatch.setattr(search_tool_mod, "monotonic", lambda: now_holder["now"])

    class FakeSearchClient:
        provider = "tavily"

        def __init__(self) -> None:
            self.calls: list[tuple[str, int, str, str]] = []
            self.fail_next = False

        async def search(self, request) -> SearchResponse:
            self.calls.append((request.query, request.count, request.topic, request.task_category))
            if self.fail_next:
                from app.research.web import WebResearchError

                raise WebResearchError("search_timeout", "上游超时", retryable=False)
            return SearchResponse(
                sources=[{
                    "url": "https://example.com/guide",
                    "title": "迪士尼攻略",
                    "snippet": "上午优先飞跃地平线",
                    "content": "完整攻略正文内容",
                }],
                provider="tavily",
                requested_topic=request.topic,
                sent_topic=request.topic,
                effective_topic="general",
                source_preference=request.source_preference,
            )

        async def enrich_sources(self, sources, *, concurrency: int = 1):
            return sources, []

    client = FakeSearchClient()
    tool = SearchPublicWebTool(settings=Settings(web_research_enabled=True), client=client)
    ctx = ToolContext(
        platform_name="manual",
        web_search_options=WebSearchOptions(enabled=True, topic="general", provider="tavily"),
    )

    first = asyncio.run(tool.execute({"query": "迪士尼  攻略"}, ctx))
    assert first.ok and len(client.calls) == 1

    # 同查询与同参数命中缓存，并做深拷贝隔离。
    first.data["sources"][0]["title"] = "被调用方篡改"
    second = asyncio.run(tool.execute({"query": "迪士尼 攻略"}, ctx))
    assert second.ok and len(client.calls) == 1
    assert second.data["sources"][0]["title"] == "迪士尼攻略"

    # 混合运行下未批准的外部查询不能绕过审批命中缓存。
    blocked = asyncio.run(tool.execute(
        {"query": "迪士尼 攻略"},
        ToolContext(
            platform_name="manual",
            require_external_query_approval=True,
            approved_external_queries=(),
            web_search_options=WebSearchOptions(enabled=True, topic="general", provider="tavily"),
        ),
    ))
    assert not blocked.ok and blocked.status == "blocked"

    # 参数不同不共享缓存。
    third = asyncio.run(tool.execute({"query": "迪士尼 攻略", "count": 5}, ctx))
    assert third.ok and len(client.calls) == 2

    # TTL 过期后重新发起请求，且失败结果不写入缓存。
    now_holder["now"] += search_tool_mod._WEB_SEARCH_CACHE_TTL_SECONDS + 1.0
    client.fail_next = True
    failed = asyncio.run(tool.execute({"query": "迪士尼 攻略"}, ctx))
    assert not failed.ok and len(client.calls) == 3

    client.fail_next = False
    refreshed = asyncio.run(tool.execute({"query": "迪士尼 攻略"}, ctx))
    assert refreshed.ok and len(client.calls) == 4
    search_tool_mod.clear_web_search_cache()


def test_agent_runtime_injects_stable_hashed_prompt_cache_key_on_execute(tmp_path: Path) -> None:
    with use_workspace(42, tmp_path / "ws"):
        db.init_db()
        ctx = ExtensionContext.current()
        service = SkillService()
        skill = service.import_text("---\nname: guide\ndescription: 用于测试缓存键\n---\n按要点整理", ctx)
        ExtensionRepository().set_enabled(skill["id"], True, ctx)

        models = ModelProviderRegistry()
        capture = _CaptureModel([
            ModelResponse(tool_calls=[ToolCall(
                id="c1",
                name="load_skill",
                arguments={"skill_id": skill["id"], "revision": skill["revision"]},
            )]),
            ModelResponse(content="最终回答"),
            ModelResponse(content="好的"),
        ])
        models.register("capture", capture)
        tools = ToolRegistry()
        tools.register_handler(LoadSkillTool(service.list(ctx, enabled_only=True), ctx), scope=ctx.user_id)
        runtime = AgentRuntime(models=models, tools=tools, model_provider="capture", platform_name="test", max_tool_rounds=4)

        first = asyncio.run(runtime.run("你好", conversation_id=8899))
        assert first.status == "done"

        second = asyncio.run(runtime.run("帮我规划一次周末短途旅行", conversation_id=8899))
        assert second.status == "done"

    execute_requests = [req for req in capture.requests if req.include_chat_system_prompt]
    internal_requests = [req for req in capture.requests if not req.include_chat_system_prompt]
    assert len(execute_requests) == 3
    assert len(internal_requests) == 1 and internal_requests[0].prompt_cache_key is None
    keys = {req.prompt_cache_key for req in execute_requests}
    assert len(keys) == 1
    key = next(iter(keys))
    assert key is not None and key.startswith("tt:")
    assert "42" not in key and "8899" not in key

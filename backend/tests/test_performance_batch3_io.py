"""Batch 3 Milestone M3 性能与 I/O 优化回归测试。

覆盖：
1. FastEmbedEmbedder.embed / embed_text LRU 缓存与 reset_embedder 清理
2. memory_context_messages 缓存、db_write_version 失效与 connect monkeypatch 旁路
3. is_public_source_url DNS TTL/LRU 缓存、禁止负面缓存与 socket.getaddrinfo monkeypatch 旁路
4. TavilySearchClient 无 transport 时按事件循环复用 AsyncClient、MockTransport 隔离与 to_thread 卸载
5. SearchLibraryTool.execute to_thread 卸载、search_knowledge 查询缓存与失效、confirmed_facts_context 轻量路径
6. SearchPublicWebTool.execute 使用 concurrency=4 调用 enrich_sources
"""
from __future__ import annotations

import asyncio
import json
import threading
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import MagicMock

import httpx
import pytest

from app.agent.memory import context as memory_context_mod
from app.agent.memory import service as memory_service
from app.agent.run_store import AgentRunStore
from app.config import Settings
from app.db import connect, init_db
from app.documents.blocks import DocumentTarget
from app.domain import AgentMessage, AgentRunSnapshot
from app.knowledge import embeddings as embeddings_mod
from app.knowledge.embeddings import EmbeddingSpec, FastEmbedEmbedder, embed_text, reset_embedder, set_embedder
from app.library import document_context as document_context_mod
from app.library import evidence as evidence_mod
from app.library import service as library_service
from app.library import sources as library_sources
from app.library.evidence import evidence_for_target
from app.library.knowledge import propose_knowledge, review_knowledge
from app.library.sources import create_text_source
from app.research import tavily as tavily_mod
from app.research import web as web_mod
from app.research.options import SearchResponse
from app.research.tavily import TavilySearchClient, aclose_shared_clients
from app.search_options import WebSearchOptions
from app.tools import SearchPublicWebTool, ToolContext
from app.tools import library as library_tool_mod
from app.tools.library import SearchLibraryTool


def test_fastembed_and_embed_text_cache_copy_eviction_and_reset(monkeypatch: pytest.MonkeyPatch) -> None:
    reset_embedder()
    fake_model = MagicMock()
    call_count = 0

    def fake_embed(texts: list[str]):
        nonlocal call_count
        call_count += 1
        return iter([[float(len(text)), 1.0] for text in texts])

    fake_model.embed.side_effect = fake_embed
    monkeypatch.setattr(embeddings_mod, "dimensions_for", lambda model: 2)
    embedder = FastEmbedEmbedder("custom-test-model")
    embedder._model = fake_model

    first = embedder.embed("架构优化")
    first[0] = -999.0
    second = embedder.embed("架构优化")
    assert call_count == 1
    assert second != first
    assert second[0] > 0

    for idx in range(embeddings_mod._EMBED_CACHE_MAX_SIZE + 5):
        embedder.embed(f"item-{idx}")
    assert len(embeddings_mod._embed_cache) == embeddings_mod._EMBED_CACHE_MAX_SIZE

    set_embedder(embedder)
    assert len(embeddings_mod._embed_cache) == 0
    embed_text("全局缓存")
    embed_text("全局缓存")
    assert fake_model.embed.call_count == call_count

    class CountingCustomEmbedder:
        spec = EmbeddingSpec("custom", "counting-v1", 2, processing_version=1)

        def __init__(self) -> None:
            self.calls: list[str] = []

        def embed(self, text: str) -> list[float]:
            self.calls.append(text)
            return [float(len(text)), 0.5]

        def embed_many(self, texts: list[str]) -> list[list[float]]:
            return [self.embed(text) for text in texts]

    custom = CountingCustomEmbedder()
    set_embedder(custom)
    vec1 = embed_text("自定义模型")
    vec1[0] = -1.0
    vec2 = embed_text("自定义模型")
    assert custom.calls == ["自定义模型"]
    assert vec2 == [5.0, 0.5]

    reset_embedder()
    assert len(embeddings_mod._embed_cache) == 0


def test_memory_context_cache_invalidation_and_monkeypatch_bypass(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("EMBEDDING_BACKEND", "hash")
    reset_embedder()
    path = tmp_path / "memory_cache.db"
    init_db(path)
    memory_service.add_memory_item("fact", "用户主要使用 Python", db_path=path)
    memory_service.add_memory_rule("回答保持简洁", db_path=path)

    # 预热 get_agent_settings 缓存，避免干扰记忆快照读取计数。
    assert memory_context_mod.memory_context_messages("Python", db_path=path)

    read_calls = 0
    orig_read = memory_context_mod._read_memory_snapshot

    def counting_read(db_path_arg):
        nonlocal read_calls
        read_calls += 1
        return orig_read(db_path_arg)

    monkeypatch.setattr(memory_context_mod, "_read_memory_snapshot", counting_read)

    msg1 = memory_context_mod.memory_context_messages("Python 工程", db_path=path)
    msg2 = memory_context_mod.memory_context_messages("Python 异步", db_path=path)
    assert len(msg1) == 1 and "用户主要使用 Python" in msg1[0].content
    assert len(msg2) == 1 and "回答保持简洁" in msg2[0].content
    assert read_calls == 0

    # 通过 app.db.connect 写入会推进 db_write_version，应失效旧缓存并读取最新记忆。
    memory_service.add_memory_item("fact", "用户正在优化 FastAPI", db_path=path)
    msg3 = memory_context_mod.memory_context_messages("FastAPI 性能", db_path=path)
    assert len(msg3) == 1 and "用户正在优化 FastAPI" in msg3[0].content
    assert read_calls == 1

    # 再次命中缓存不重读。
    memory_context_mod.memory_context_messages("FastAPI 并发", db_path=path)
    assert read_calls == 1

    # monkeypatch context.connect 时必须旁路缓存。
    connect_calls = 0

    @contextmanager
    def wrapped_connect(target=None):
        nonlocal connect_calls
        connect_calls += 1
        with connect(target) as conn:
            yield conn

    monkeypatch.setattr(memory_context_mod, "connect", wrapped_connect)
    memory_context_mod.memory_context_messages("FastAPI", db_path=path)
    memory_context_mod.memory_context_messages("FastAPI", db_path=path)
    assert connect_calls == 2
    assert read_calls == 3


def test_is_public_source_url_dns_cache_ttl_no_negative_cache_and_bypass(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. monkeypatch socket.getaddrinfo 必须旁路 DNS 缓存，也不写入缓存。
    with web_mod._dns_cache_lock:
        web_mod._dns_cache.clear()
    monkeypatch.setattr(
        web_mod.socket,
        "getaddrinfo",
        lambda host, port, type=0: [(2, 1, 6, "", ("93.184.216.34", port))],
    )
    assert web_mod.is_public_source_url("https://bypass.example.com/1") is True
    assert len(web_mod._dns_cache) == 0

    # 2. 还原真实分支（临时替换 _ORIGINAL_GETADDRINFO 与 socket.getaddrinfo 为同一受控函数），验证 TTL、容量与不缓存 OSError。
    now = 1000.0
    dns_calls: list[tuple[str, int]] = []
    mode = "public"

    def fake_original_getaddrinfo(host: str, port: int, type: int = 0):
        dns_calls.append((host, port))
        if mode == "error":
            raise OSError("temporary dns failure")
        if mode == "private":
            return [(2, 1, 6, "", ("10.0.0.1", port))]
        return [(2, 1, 6, "", ("93.184.216.34", port))]

    monkeypatch.setattr(web_mod, "_ORIGINAL_GETADDRINFO", fake_original_getaddrinfo)
    monkeypatch.setattr(web_mod.socket, "getaddrinfo", fake_original_getaddrinfo)
    monkeypatch.setattr(web_mod.time, "monotonic", lambda: now)

    try:
        # 大小写域名归一化命中缓存。
        assert web_mod.is_public_source_url("https://Cache.Example.COM/a") is True
        assert web_mod.is_public_source_url("https://cache.example.com:443/b") is True
        assert len(dns_calls) == 1

        # TTL 过期后重新解析。
        now += web_mod._DNS_CACHE_TTL_SECONDS + 0.1
        assert web_mod.is_public_source_url("https://cache.example.com/c") is True
        assert len(dns_calls) == 2

        # OSError 不得写入负面缓存，恢复后应立即可用。
        mode = "error"
        assert web_mod.is_public_source_url("https://flaky.example.com/1") is False
        mode = "public"
        assert web_mod.is_public_source_url("https://flaky.example.com/1") is True
        assert dns_calls.count(("flaky.example.com", 443)) == 2

        # 容量上限为 512。
        for idx in range(web_mod._DNS_CACHE_MAX_SIZE + 10):
            assert web_mod.is_public_source_url(f"https://host-{idx}.example.com/p") is True
        assert len(web_mod._dns_cache) == web_mod._DNS_CACHE_MAX_SIZE
    finally:
        with web_mod._dns_cache_lock:
            web_mod._dns_cache.clear()


def test_tavily_client_pooling_mock_isolation_cross_loop_and_to_thread(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        web_mod.socket,
        "getaddrinfo",
        lambda host, port, type=0: [(2, 1, 6, "", ("93.184.216.34", port))],
    )

    # 1. MockTransport 路径不得写入共享池，保持测试完全隔离。
    with tavily_mod._shared_clients_lock:
        tavily_mod._shared_clients.clear()

    def mock_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"results": [
            {"title": "Doc", "url": "https://example.com/1", "content": "摘要", "raw_content": None, "score": 0.8},
        ]})

    mock_client = TavilySearchClient("tvly-mock", transport=httpx.MockTransport(mock_handler))
    res = asyncio.run(mock_client.search("test", 1))
    assert len(res) == 1
    assert len(tavily_mod._shared_clients) == 0

    # 2. transport is None 时：同事件循环复用，跨事件循环安全，aclose_shared_clients 关闭并清理。
    created_clients: list[object] = []

    class FakeStreamResponse:
        status_code = 200

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def aiter_bytes(self):
            yield json.dumps({
                "results": [{"title": "Pooled", "url": "https://example.com/pooled", "content": "s", "raw_content": "body", "score": 0.9}],
            }).encode("utf-8")

    class FakeAsyncClient:
        def __init__(self, *, headers=None, timeout=None, follow_redirects=False, transport=None) -> None:
            self.headers = headers
            self.timeout = timeout
            self.follow_redirects = follow_redirects
            self.is_closed = False
            self.stream_calls = 0
            created_clients.append(self)

        def stream(self, method: str, url: str, json=None):
            self.stream_calls += 1
            return FakeStreamResponse()

        async def aclose(self) -> None:
            self.is_closed = True

    with monkeypatch.context() as mp:
        mp.setattr(tavily_mod.httpx, "AsyncClient", FakeAsyncClient)

        async def same_loop_scenario() -> None:
            client = TavilySearchClient("tvly-pool-key")
            await client.search("q1", 1)
            await client.search("q2", 1)
            assert len(created_clients) == 1
            assert created_clients[0].stream_calls == 2
            assert created_clients[0].follow_redirects is False

            # 关闭后再次请求应重建新客户端。
            created_clients[0].is_closed = True
            await client.search("q3", 1)
            assert len(created_clients) == 2

            await aclose_shared_clients()
            assert created_clients[1].is_closed is True

        asyncio.run(same_loop_scenario())

        # 第二个独立 asyncio.run() 事件循环必须创建自己的客户端，不触发 Event loop is closed。
        async def second_loop_scenario() -> None:
            client = TavilySearchClient("tvly-pool-key")
            await client.search("q4", 1)
            assert len(created_clients) == 3
            assert created_clients[2].is_closed is False
            await aclose_shared_clients()
            assert created_clients[2].is_closed is True

        asyncio.run(second_loop_scenario())

    # 3. search() 通过 web_mod.asyncio.to_thread 卸载并发 DNS 校验，enrich_sources() 跳过已校验 URL；独立 enrich_sources() 仍卸载校验。
    to_thread_funcs: list[str] = []
    orig_to_thread = web_mod.asyncio.to_thread

    async def tracked_to_thread(func, /, *args, **kwargs):
        to_thread_funcs.append(getattr(func, "__name__", repr(func)))
        return await orig_to_thread(func, *args, **kwargs)

    monkeypatch.setattr(web_mod.asyncio, "to_thread", tracked_to_thread)

    def extract_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/search":
            return httpx.Response(200, json={"results": [
                {"title": "NeedExtract", "url": "https://example.com/2", "content": "摘要", "raw_content": None, "score": 0.9},
            ]})
        return httpx.Response(200, json={"results": [
            {"url": "https://example.com/2", "raw_content": "正文"},
            {"url": "https://example.com/3", "raw_content": "独立正文"},
        ]})

    async def offload_scenario() -> None:
        client = TavilySearchClient("tvly-offload", transport=httpx.MockTransport(extract_handler))
        sources = await client.search("query", 1)
        assert to_thread_funcs == ["_resolve_public_addresses"]
        enriched, warnings = await client.enrich_sources(sources)
        assert warnings == []
        assert enriched[0]["content"] == "正文"
        assert to_thread_funcs == ["_resolve_public_addresses"]

        standalone_enriched, standalone_warnings = await client.enrich_sources([
            {"url": "https://example.com/3", "content": ""},
        ])
        assert standalone_warnings == []
        assert standalone_enriched[0]["content"] == "独立正文"

    asyncio.run(offload_scenario())
    assert to_thread_funcs == ["_resolve_public_addresses", "_resolve_public_addresses"]


def test_library_context_reads_only_needed_bodies(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "context.db"
    init_db(path)
    with connect(path) as conn:
        conn.executemany(
            """INSERT INTO library_sources(id, title, content_hash, content, redacted_content, privacy_mode)
               VALUES (?, ?, ?, ?, ?, ?)""",
            [(i, str(i), str(i), "原文" * 3000, "脱敏" * 3000, "original" if i == 9 else "redacted")
             for i in range(1, 11)],
        )
        conn.execute("UPDATE library_sources SET redacted_content = '　 ' WHERE id = 10")

    bodies = []

    @contextmanager
    def measured_connection(db_path):
        with connect(db_path) as conn:
            row_factory = conn.row_factory

            def measure(cursor, values):
                bodies.extend(value[:2] for value in values if isinstance(value, str) and value.startswith(("原文", "脱敏")))
                return row_factory(cursor, values)

            conn.row_factory = measure
            yield conn

    monkeypatch.setattr(library_sources, "connect", measured_connection)
    data = library_service.model_context(path)
    assert data["document"] == f"## 9\n{'原文' * 2000}\n\n## 8\n{'脱敏' * 2000}\n\n## 7\n{'脱敏' * 2000}"
    assert data["document_truncated"]
    assert [s["id"] for s in data["sources"]] == list(range(10, 0, -1))
    assert bodies == ["原文", "脱敏", "脱敏"]
    assert library_service.model_context(path, source_ids={8})["document_truncated"]
    assert library_service.model_context(path, source_ids=set())["sources"] == []


def test_library_context_offloads_project_and_source_reads(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "offload.db"
    init_db(path)
    threads = []
    project_source_ids = library_tool_mod.project_source_ids

    def read_project(*args):
        threads.append(threading.get_ident())
        return project_source_ids(*args)

    def read_context(*args, **kwargs):
        threads.append(threading.get_ident())
        return library_service.model_context(*args, **kwargs)

    monkeypatch.setattr(library_tool_mod, "project_source_ids", read_project)
    monkeypatch.setattr(library_tool_mod, "model_context", read_context)
    tool = library_tool_mod.GetLibraryContextTool(path)
    result = asyncio.run(tool.execute({}, ToolContext(platform_name="manual", conversation_id=1)))
    assert result.ok
    assert len(threads) == 2 and threading.get_ident() not in threads


def test_search_library_tool_offload_cache_invalidation_and_lightweight_facts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = tmp_path / "library.db"
    init_db(path)
    create_text_source(title="架构资料", content="本地向量检索需要保持低延迟。", enabled=True, db_path=path)
    fact_ok = propose_knowledge(category="knowledge", statement="本地检索邮箱 contact@example.com 必须脱敏", db_path=path)
    review_knowledge(fact_ok["id"], action="confirm", db_path=path)
    propose_knowledge(category="knowledge", statement="本地检索未确认条目", db_path=path)
    fact_career = propose_knowledge(category="career_goal", statement="本地检索历史职业分类", db_path=path)
    review_knowledge(fact_career["id"], action="confirm", db_path=path)

    with library_tool_mod._search_cache_lock:
        library_tool_mod._search_cache.clear()

    # SearchLibraryTool 不得调用 model_context / enabled_source_details / target_evidence 获取已确认事实。
    monkeypatch.setattr(
        library_tool_mod,
        "model_context",
        lambda *a, **kw: (_ for _ in ()).throw(AssertionError("SearchLibraryTool 不应调用 model_context")),
    )
    monkeypatch.setattr(
        library_service,
        "context_sources",
        lambda *a, **kw: (_ for _ in ()).throw(AssertionError("confirmed_facts_context 不应调用 context_sources")),
    )
    monkeypatch.setattr(
        library_sources,
        "enabled_source_details",
        lambda *a, **kw: (_ for _ in ()).throw(AssertionError("confirmed_facts_context 不应调用 enabled_source_details")),
    )

    to_thread_calls = 0
    orig_to_thread = library_tool_mod.asyncio.to_thread

    async def tracked_to_thread(func, /, *args, **kwargs):
        nonlocal to_thread_calls
        to_thread_calls += 1
        return await orig_to_thread(func, *args, **kwargs)

    monkeypatch.setattr(library_tool_mod.asyncio, "to_thread", tracked_to_thread)

    # 通过底层 _ORIGINAL_SEARCH_KNOWLEDGE 计数验证缓存命中，同时保持 search_knowledge 未被 monkeypatch。
    orig_search = library_tool_mod._ORIGINAL_SEARCH_KNOWLEDGE
    underlying_search_calls = 0

    def counting_orig_search(*args, **kwargs):
        nonlocal underlying_search_calls
        underlying_search_calls += 1
        return orig_search(*args, **kwargs)

    # 直接替换 _ORIGINAL_SEARCH_KNOWLEDGE 与 search_knowledge 为同一个函数对象以模拟未 monkeypatch 路径。
    monkeypatch.setattr(library_tool_mod, "_ORIGINAL_SEARCH_KNOWLEDGE", counting_orig_search)
    monkeypatch.setattr(library_tool_mod, "search_knowledge", counting_orig_search)

    tool = SearchLibraryTool(path)
    ctx = ToolContext(platform_name="manual")
    res1 = asyncio.run(tool.execute({"query": "本地检索"}, ctx))
    res2 = asyncio.run(tool.execute({"query": "本地检索"}, ctx))
    assert to_thread_calls == 2
    assert underlying_search_calls == 1
    assert res1.ok and res2.ok
    assert res1.data["evidence"]
    assert len(res1.data["facts"]) == 1
    assert "contact@example.com" not in res1.data["facts"][0]["statement"]
    assert "未确认" not in str(res1.data["facts"])
    assert "历史职业分类" not in str(res1.data["facts"])

    # 新建资料写入推进 db_write_version，应失效旧的查询缓存。
    create_text_source(title="补充资料", content="本地检索新增增量内容。", enabled=True, db_path=path)
    res3 = asyncio.run(tool.execute({"query": "本地检索"}, ctx))
    assert res3.ok
    assert underlying_search_calls == 2

    # monkeypatch app.tools.library.search_knowledge 时旁路缓存。
    patched_calls = 0

    def monkeypatched_search(*args, **kwargs):
        nonlocal patched_calls
        patched_calls += 1
        return []

    monkeypatch.setattr(library_tool_mod, "search_knowledge", monkeypatched_search)
    asyncio.run(tool.execute({"query": "本地检索"}, ctx))
    asyncio.run(tool.execute({"query": "本地检索"}, ctx))
    assert patched_calls == 2


def test_search_public_web_uses_enrich_concurrency_four() -> None:
    recorded_concurrency: list[int] = []

    class FakeSearchClient:
        provider = "agent_search"

        async def search(self, request):
            return SearchResponse(
                sources=[
                    {
                        "title": f"来源 {i}",
                        "url": f"https://example.com/{i}",
                        "domain": "example.com",
                        "snippet": "摘要",
                        "content": "",
                        "published_at": "2026-10-01",
                        "score": 0.9,
                        "source": "test",
                    }
                    for i in range(6)
                ],
                provider="agent_search",
                requested_topic=request.topic,
                sent_topic="general",
                effective_topic="general",
                source_preference=request.source_preference,
            )

        async def enrich_sources(self, sources, *, concurrency: int = 1):
            recorded_concurrency.append(concurrency)
            return [{**item, "content": "正文"} for item in sources], []

    tool = SearchPublicWebTool(
        settings=Settings(web_research_enabled=True),
        client=FakeSearchClient(),
    )
    result = asyncio.run(tool.execute({"query": "并发抓取测试"}, ToolContext(platform_name="manual")))
    assert result.ok
    assert recorded_concurrency == [4]


def test_domain_caches_survive_unrelated_conversation_writes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    path = tmp_path / "domain_caches.db"
    init_db(path)
    memory_service.add_memory_item("fact", "偏好 Python 后端性能测试", db_path=path)
    create_text_source(title="缓存测试文档", content="分域缓存隔离验证内容。", enabled=True, db_path=path)

    # 预热记忆快照缓存与资料搜索缓存。
    assert memory_context_mod.memory_context_messages("Python", db_path=path)
    tool = SearchLibraryTool(path)
    ctx = ToolContext(platform_name="manual")
    assert asyncio.run(tool.execute({"query": "分域缓存"}, ctx)).ok

    mem_reads = 0
    orig_mem_read = memory_context_mod._read_memory_snapshot

    def counting_mem_read(db_path_arg):
        nonlocal mem_reads
        mem_reads += 1
        return orig_mem_read(db_path_arg)

    search_reads = 0
    orig_search = library_tool_mod._ORIGINAL_SEARCH_KNOWLEDGE

    def counting_search(*args, **kwargs):
        nonlocal search_reads
        search_reads += 1
        return orig_search(*args, **kwargs)

    monkeypatch.setattr(memory_context_mod, "_read_memory_snapshot", counting_mem_read)
    monkeypatch.setattr(library_tool_mod, "_ORIGINAL_SEARCH_KNOWLEDGE", counting_search)
    monkeypatch.setattr(library_tool_mod, "search_knowledge", counting_search)

    with connect(path) as conn:
        cid = conn.execute("INSERT INTO conversations (title) VALUES ('新会话')").lastrowid
        conn.execute(
            "INSERT INTO chat_messages (conversation_id, role, content) VALUES (?, 'user', '测试消息')",
            (cid,),
        )

    assert memory_context_mod.memory_context_messages("Python", db_path=path)
    assert asyncio.run(tool.execute({"query": "分域缓存"}, ctx)).ok
    assert mem_reads == 0
    assert search_reads == 0


def test_bounded_document_messages_short_circuits_and_memoizes_resolve(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = tmp_path / "bounded_doc.db"
    init_db(path)
    source = create_text_source(
        title="长文档",
        content=("第一段内容。\n\n" * 6),
        enabled=True,
        db_path=path,
    )
    target = DocumentTarget(
        source_kind="library",
        source_id=source["id"],
        source_revision=source["source_revision"],
    )
    with connect(path) as conn:
        row = conn.execute(
            "SELECT blocks_json FROM document_source_versions WHERE source_kind='library' AND source_key=? AND revision=?",
            (str(source["id"]), source["source_revision"]),
        ).fetchone()
    blocks = json.loads(row["blocks_json"])[:3]
    cards = [
        evidence_for_target(target, block["block_id"], path)
        for block in blocks
    ]

    connect_calls = 0
    orig_connect = document_context_mod.connect

    def counting_connect(db_arg=None):
        nonlocal connect_calls
        connect_calls += 1
        return orig_connect(db_arg)

    monkeypatch.setattr(document_context_mod, "connect", counting_connect)
    plain = [AgentMessage(role="user", content="普通问答"), AgentMessage(role="assistant", content="普通回复")]
    assert document_context_mod.bounded_document_messages(plain, None, db_path=path) == plain
    assert connect_calls == 0

    resolve_calls = 0
    orig_resolve = evidence_mod._resolve

    def counting_resolve(*args, **kwargs):
        nonlocal resolve_calls
        resolve_calls += 1
        return orig_resolve(*args, **kwargs)

    monkeypatch.setattr(evidence_mod, "_resolve", counting_resolve)
    tool_msg = AgentMessage(
        role="tool",
        content="{}",
        payload={"tool_name": "search_library", "status": "done", "evidence": cards},
    )
    out = document_context_mod.bounded_document_messages([tool_msg], None, db_path=path)
    assert len(out) == 1 and len(out[0].payload["evidence"]) == len(cards)
    assert resolve_calls == 1


def test_run_store_checkpoint_extracts_web_options_without_decoding_snapshot(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    path = tmp_path / "checkpoint.db"
    init_db(path)
    with connect(path) as conn:
        cid = conn.execute("INSERT INTO conversations (title) VALUES ('检查点测试')").lastrowid
    store = AgentRunStore(path)
    initial_opts = WebSearchOptions(enabled=True, topic="news")
    store.start_run("run-light-1", conversation_id=cid, task_id=None, user_content="测试", web_search_options=initial_opts)

    def forbid_get_run(_run_id):
        raise AssertionError("checkpoint() 不应调用 get_run() 重读完整快照")

    monkeypatch.setattr(store, "get_run", forbid_get_run)

    def forbid_validate(*args, **kwargs):
        raise AssertionError("checkpoint() 不应反序列化历史 AgentRunSnapshot")

    monkeypatch.setattr(AgentRunSnapshot, "model_validate", classmethod(forbid_validate))

    snap = AgentRunSnapshot(
        user_content="测试",
        route_kind="web_research",
        needs_plan=False,
        rounds_used=2,
        web_search_options=WebSearchOptions(enabled=False),
    )
    store.checkpoint("run-light-1", snap)

    monkeypatch.undo()
    restored = store.get_run("run-light-1")
    assert restored is not None
    assert restored["checkpoint"].rounds_used == 2
    assert restored["web_search_options"].enabled is True
    assert restored["web_search_options"].topic == "news"

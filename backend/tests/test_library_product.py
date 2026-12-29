import asyncio
import json
from contextlib import contextmanager

import pytest

from app.agent.bootstrap import _build_tool_registry
from app.agent.orchestration import ROUTE_LABELS, route_task
from app.agent.runtime import AgentRuntime
from app.agent.settings import DEFAULT_AGENT_SETTINGS, save_agent_settings
from app.config import get_settings
from app.db import connect, init_db
from app.domain import AgentRunSnapshot, ModelResponse, ToolCall
from app.main import app
from app.models import ModelProviderRegistry
from app.library.repository import save_metadata
from app.library.knowledge import get_knowledge, list_knowledge, merge_knowledge, propose_knowledge, review_knowledge
from app.library.service import get_library, model_context
from app.library.sources import create_text_source, update_source
from app.documents.service import parse_document_upload
from app.tools import ToolContext, ToolRegistry
from app.tools.library import GetLibraryContextTool, ProposeLibraryKnowledgeTool, SearchLibraryTool


@pytest.fixture
def library_db(tmp_path):
    path = tmp_path / "library.db"
    init_db(path)
    save_metadata(name="读者", db_path=path)
    return path


def test_only_general_tools_and_routes_are_exposed():
    names = set(_build_tool_registry(get_settings()).names())
    assert names == {"ask_user", "get_library_context", "search_library", "read_library_source", "propose_library_knowledge", "search_public_web", "fetch_url",
                     "list_files", "read_file", "write_file", "edit_file"}
    assert set(ROUTE_LABELS) == {"conversation", "library_search", "library_update", "content_creation", "web_search"}
    paths = {route.path for route in app.routes}
    assert "/library" in paths
    assert not any(path.startswith(("/job-", "/quick-match", "/interview", "/resume-versions", "/career-profile", "/opportunit")) for path in paths)
    assert {path for path in paths if path.startswith("/jobs")} == {"/jobs", "/jobs/{job_id}", "/jobs/{job_id}/cancel", "/jobs/{job_id}/resume", "/jobs/{job_id}/confirm", "/jobs/{job_id}/events", "/jobs/{job_id}/artifacts"}
    route = route_task("根据我的知识库写文章", names)
    assert route.kind == "content_creation"
    assert "get_library_context" in route.required_tools
    assert route_task("分析岗位匹配并准备面试", names).kind == "conversation"


def test_source_and_privacy_survive_library_read(library_db):
    content = "# 阅读笔记\n持续学习，需要每天记录一个问题。\n联系 reader@example.com"
    source = create_text_source(title="阅读笔记", content=content, enabled=True, db_path=library_db)
    before = get_library(library_db)
    assert before["sources"][0]["title"] == "阅读笔记"
    context = model_context(library_db)
    assert "reader@example.com" not in context["document"]
    assert "持续学习" in context["document"]
    update_source(source["id"], enabled=False, db_path=library_db)
    assert "持续学习" not in model_context(library_db)["document"]
    assert "strategies" not in before
    update_source(source["id"], enabled=True, db_path=library_db)
    result = asyncio.run(SearchLibraryTool(library_db).execute({"query": "持续学习"}, ToolContext(platform_name="manual")))
    assert result.ok and result.data["excerpts"]
    assert "reader@example.com" not in str(result.data)


def test_general_knowledge_stays_pending_until_review(library_db):
    source = create_text_source(title="私人读书笔记", content="每周整理一次", enabled=False, db_path=library_db)
    result = asyncio.run(ProposeLibraryKnowledgeTool(library_db).execute(
        {"statements": ["每周整理一次读书笔记"], "source_id": source["id"]},
        ToolContext(platform_name="manual", library_read_allowed=False),
    ))
    assert result.ok
    fact = result.data["proposals"][0]
    assert fact["status"] == "pending"
    assert fact == {"id": fact["id"], "status": "pending", "statement": "每周整理一次读书笔记"}
    assert get_library(library_db)["facts"][0]["evidence"][0]["source_title"] == "私人读书笔记"
    assert not model_context(library_db)["confirmed_facts"]
    review_knowledge(fact["id"], action="confirm", db_path=library_db)
    assert any(item["statement"] == "每周整理一次读书笔记" for item in model_context(library_db)["confirmed_facts"])
    repeated = asyncio.run(ProposeLibraryKnowledgeTool(library_db).execute(
        {"statements": [fact["statement"]]}, ToolContext(platform_name="manual", library_read_allowed=False),
    ))
    assert repeated.data["proposals"] == [{**fact, "status": "confirmed"}]


def test_review_edit_retract_and_merge_have_stable_ids_without_document_writes(library_db):
    first = propose_knowledge(category="knowledge", statement="第一个阅读结论", db_path=library_db)
    second = propose_knowledge(category="knowledge", statement="第二个阅读结论", db_path=library_db)
    reviewed = review_knowledge(first["id"], action="edit", statement="校正后的阅读结论", db_path=library_db)
    assert reviewed["id"] == first["id"]
    assert any(item["statement"] == "校正后的阅读结论" for item in model_context(library_db)["confirmed_facts"])
    review_knowledge(first["id"], action="retract", db_path=library_db)
    assert not model_context(library_db)["confirmed_facts"]
    # A repeated proposal must not resurrect knowledge the reader rejected.
    assert propose_knowledge(category="knowledge", statement="校正后的阅读结论", db_path=library_db)["status"] == "retracted"
    merge_knowledge(first["id"], second["id"], db_path=library_db)
    assert get_knowledge(first["id"], library_db)["status"] == "superseded"
    assert get_knowledge(second["id"], library_db)["status"] == "pending"
    assert not (library_db.parent / "career-profile.md").exists()


def test_panel_reads_ordered_facts_and_historical_evidence_in_batches(library_db, monkeypatch):
    with connect(library_db) as conn:
        conn.executemany("""
            INSERT INTO library_knowledge (id, library_id, category, statement, status)
            VALUES (?, ?, ?, '一条结论', ?)
        """, [
            (1, 1, "knowledge", "pending"), (2, 1, "knowledge", "confirmed"),
            (3, 1, "preference", "pending"), (4, 1, "knowledge", "disputed"),
            (5, 1, "career_goal", "confirmed"), (6, 2, "knowledge", "pending"),
            (7, 1, "knowledge", "retracted"), (8, 1, "knowledge", "superseded"),
        ])
        conn.executemany("""
            INSERT INTO library_evidence (knowledge_id, source_id, excerpt, locator) VALUES (2, ?, ?, ?)
        """, [(None, "历史摘录", "历史来源:12"), (999, "原摘录", "第 2 页")])

    statements = []

    @contextmanager
    def traced_connect(path):
        with connect(path) as conn:
            conn.set_trace_callback(statements.append)
            yield conn

    monkeypatch.setattr("app.library.knowledge.connect", traced_connect)
    facts = get_library(library_db)["facts"]
    assert len([sql for sql in statements if sql.lstrip().startswith("SELECT")]) == 2
    assert [fact["id"] for fact in facts] == [3, 1, 2]
    assert facts[0]["evidence"] == facts[1]["evidence"] == []
    assert [(e["source_id"], e["source_title"], e["excerpt"], e["locator"]) for e in facts[2]["evidence"]] == [
        (None, "来源资料", "历史摘录", "历史来源:12"), (999, "来源资料", "原摘录", "第 2 页"),
    ]
    assert list_knowledge(status="confirmed", category="knowledge", db_path=library_db) == [facts[2]]
    assert [fact["id"] for fact in list_knowledge(db_path=library_db)] == [3, 1, 8, 7, 5, 4, 2]
    assert list_knowledge(category="不存在", db_path=library_db) == []


def test_document_parser_does_not_infer_career_fields():
    content = "阅读笔记：每天记录一个问题，每周整理一次笔记。联系 reader@example.com"
    parsed = parse_document_upload("notes.md", content.encode(), "fast")
    assert "reader@example.com" in parsed["text"]
    assert "reader@example.com" not in parsed["redacted_text"]
    assert "suggested_skills" not in parsed
    assert "suggested_profile" not in parsed


def test_disabled_memory_is_not_read(library_db):
    create_text_source(title="笔记", content="不会向模型公开的笔记内容", db_path=library_db)
    save_agent_settings({"library_memory_enabled": False}, db_path=library_db)
    assert model_context(library_db)["disabled"]
    result = asyncio.run(SearchLibraryTool(library_db).execute({"query": "笔记"}, ToolContext(platform_name="manual")))
    assert result.data == {"excerpts": [], "facts": [], "disabled": True}


def test_library_api_round_trip_without_career_strategy(tmp_path, monkeypatch):
    from app import db as db_module
    from api_client import create_authenticated_client

    monkeypatch.setattr(db_module, "DB_PATH", tmp_path / "api.db")
    init_db()
    with create_authenticated_client(app) as client:
        response = client.put("/library", json={"name": "读者", "privacy_mode": "redacted"})
        assert response.status_code == 200
        text = "学习笔记：每天记录一个问题，每周回顾一次自己的阅读记录。"
        parsed = client.post("/library/document/parse", files={"file": ("notes.md", text.encode(), "text/markdown")})
        assert parsed.status_code == 200
        response = client.post("/library/sources", json={
            "source_type": "document", "title": "学习笔记", "content": parsed.json()["text"],
            "extract_knowledge": True,
        })
        assert response.status_code == 200
        assert response.json()["proposals"] == []
        assert response.json()["source"]["enabled"] is False
        bundle = client.get("/library").json()
        assert bundle["sources"][0]["title"] == "学习笔记"
        assert "active_strategy" not in bundle
        assert bundle["facts"] == []

        source_id = bundle["sources"][0]["id"]
        fact = client.post("/library/facts", json={
            "category": "knowledge", "statement": "每天回顾问题", "source_id": source_id,
            "excerpt": "每天记录一个问题", "locator": "第 1 段",
        }).json()
        evidence = fact["evidence"][0]
        assert evidence["created_at"]
        assert {key: value for key, value in evidence.items() if key != "created_at"} == {
            "source_id": source_id, "source_title": "学习笔记", "excerpt": "每天记录一个问题",
            "locator": "第 1 段",
        }
        assert client.get("/library").json()["facts"] == [fact]
        reviewed = client.post(f"/library/facts/{fact['id']}/review", json={"action": "confirm"}).json()
        assert reviewed["status"] == "confirmed" and reviewed["evidence"] == [evidence]
        assert client.get("/library").json()["facts"] == [reviewed]


class LibraryModel:
    name = "test-library"

    def __init__(self):
        self.calls = 0

    async def generate(self, request):
        self.calls += 1
        if self.calls == 1:
            return ModelResponse(content='{"goal":"总结资料","steps":[{"tool_name":"get_library_context","title":"读取资料"}]}')
        if self.calls == 2:
            return ModelResponse(tool_calls=[ToolCall(id="read-1", name="get_library_context", arguments={})])
        if self.calls == 3:
            card = json.loads(request.messages[-1].content)["observations"][0]["evidence"][0]
            self.citation_id = card["source_id"]
            return ModelResponse(content=json.dumps({"action": "deliver", "support": [{
                "criterion": 1, "source_id": self.citation_id, "quote": card["excerpt"],
            }]}))
        if self.calls == 4:
            return ModelResponse(content=f"根据资料，可以每天记录一个问题。[[cite:{self.citation_id}]]")
        return ModelResponse(content='{"verified":true}')


def test_creation_reads_library_and_does_not_resume_retired_checkpoint(tmp_path):
    from app.workspace import use_workspace

    with use_workspace(1, tmp_path):
        init_db()
        create_text_source(title="学习笔记", content="每天记录一个问题。", enabled=True)
        models = ModelProviderRegistry()
        model = LibraryModel()
        models.register(model.name, model)
        tools = ToolRegistry()
        tools.register_handler(GetLibraryContextTool())
        runtime = AgentRuntime(models=models, tools=tools, model_provider=model.name, platform_name="manual", max_tool_rounds=5)
        snapshot = AgentRunSnapshot(
            resume_mode="checkpoint", route_kind="tailored_resume", needs_plan=True,
            allowed_tools=["generate_tailored_resume_content"],
        )
        result = asyncio.run(runtime.run("根据知识库总结资料", resume=snapshot))
    assert result.status == "done"
    assert result.plan.route == "content_creation"
    assert any(event.tool_name == "get_library_context" and event.status == "done" for event in result.events)
    assert not any(event.tool_name == "generate_tailored_resume_content" for event in result.events)


def test_merged_knowledge_cannot_form_cycles_or_duplicate_evidence(library_db):
    first = propose_knowledge(category="knowledge", statement="来源结论", excerpt="原文", db_path=library_db)
    second = propose_knowledge(category="knowledge", statement="合并结论", db_path=library_db)
    merge_knowledge(first["id"], second["id"], db_path=library_db)
    merge_knowledge(first["id"], second["id"], db_path=library_db)
    assert len(get_knowledge(second["id"], library_db)["evidence"]) == 1
    with pytest.raises(ValueError, match="替代"):
        merge_knowledge(second["id"], first["id"], db_path=library_db)
    with pytest.raises(ValueError, match="合并"):
        review_knowledge(first["id"], action="confirm", db_path=library_db)

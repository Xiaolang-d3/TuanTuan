import asyncio

import pytest

from app.attachments.service import AttachmentStore, create_attachment, parse_attachment
from app.db import init_db
from app.documents.parser import parse_document_result
from app.library.source_versions import save_attachment_version, source_state
from app.library.sources import create_text_source
from app.tools.base import ToolContext
from app.tools.library import SearchLibraryTool
from app.tools.read_library_source import ReadLibrarySourceTool


@pytest.fixture
def scoped_sources(tmp_path):
    db_path = tmp_path / "attachment-scope.db"
    init_db(db_path)
    store = AttachmentStore(local_root=tmp_path / "objects")
    attachments = []
    for name, text in [("chosen.txt", "sharedkeyword selected current"), ("other.txt", "sharedkeyword older upload")]:
        attachment = create_attachment(1, "document", name, text.encode(), db_path=db_path, store=store)
        parse_attachment(attachment["id"], db_path=db_path, store=store)
        revision = source_state("attachment", attachment["id"], db_path)["source_revision"]
        attachments.append({"source_kind": "attachment", "attachment_id": attachment["id"], "source_revision": revision})
    chosen, other = attachments
    historical = save_attachment_version(
        chosen["attachment_id"], parse_document_result("chosen.txt", b"sharedkeyword selected historical"), db_path, activate=False,
    )
    library = create_text_source(title="资料库资料", content="sharedkeyword library source", enabled=True, db_path=db_path)
    return db_path, chosen, other, {**chosen, "source_revision": historical["revision"]}, library


def tool_context(*targets):
    return ToolContext(platform_name="local", conversation_id=1, attachment_scope=tuple(
        (target["attachment_id"], target["source_revision"]) for target in targets
    ))


def test_automatic_search_returns_only_selected_attachment_version(scoped_sources):
    db_path, chosen, other, historical, _ = scoped_sources
    search = SearchLibraryTool(db_path)
    result = asyncio.run(search.execute({"query": "sharedkeyword"}, tool_context(chosen)))

    assert result.ok
    cards = result.data["evidence"]
    assert [(card["attachment_id"], card["source_revision"]) for card in cards] == [
        (chosen["attachment_id"], chosen["source_revision"]),
    ]
    assert all(other["attachment_id"] != item["source_id"] for item in result.data["excerpts"])
    assert not result.data["facts"]

    for scoped in (tool_context(), tool_context(historical)):
        result = asyncio.run(search.execute({"query": "sharedkeyword"}, scoped))
        assert result.ok and result.data["evidence_status"] == "empty"
        assert result.data["excerpts"] == result.data["evidence"] == []


def test_explicit_search_rejects_unselected_ids_versions_and_library_targets(scoped_sources):
    db_path, chosen, other, historical, library = scoped_sources
    search = SearchLibraryTool(db_path)
    context = tool_context(chosen)
    query = {"query": "sharedkeyword"}
    assert asyncio.run(search.execute({**query, "targets": [chosen]}, context)).data["evidence"]

    library_target = {"source_kind": "library", "source_id": library["id"], "source_revision": library["source_revision"]}
    for arguments in ({"targets": [chosen, other]}, {"targets": [historical]}, {"targets": [library_target]}, {"source_ids": [library["id"]]}):
        result = asyncio.run(search.execute({**query, **arguments}, context))
        assert not result.ok and result.error.code == "invalid_arguments"
        assert not result.data


def test_paginated_read_requires_exact_authorized_version(scoped_sources):
    db_path, chosen, other, historical, library = scoped_sources
    reader = ReadLibrarySourceTool(db_path)
    context = tool_context(historical)
    result = asyncio.run(reader.execute(historical, context))
    assert result.ok and result.data["blocks"][0]["text"] == "sharedkeyword selected historical"

    library_target = {"source_kind": "library", "source_id": library["id"], "source_revision": library["source_revision"]}
    for target, scope in ((chosen, context), (other, context), (library_target, context), (historical, tool_context())):
        result = asyncio.run(reader.execute(target, scope))
        assert not result.ok and result.error.code == "invalid_arguments"
        assert not result.data


def test_presentation_uses_contract_request_and_attachment_revisions(monkeypatch, tmp_path):
    from app.tools import presentation
    from app.workspace import use_workspace

    received = []

    async def create(payload, context, *, service, source_versions):
        received.append((payload.topic, payload.attachment_ids, source_versions, context.conversation_id))
        return {"id": "test"}

    monkeypatch.setattr(presentation.quick_service, "uses_composer", lambda: True)
    monkeypatch.setattr(presentation.quick_service, "create", create)
    monkeypatch.setattr(presentation, "public_presentation", lambda job: job)
    request = "仅使用上传的资料，分析三家公司并制作演示文稿。"
    attachment_id = "a" * 32
    context = ToolContext(platform_name="local", conversation_id=1, user_content=request,
                          attachment_scope=((attachment_id, "approved-revision"),), document_attachment_ids=("b" * 32,))
    with use_workspace(1, tmp_path):
        result = asyncio.run(presentation.CreatePresentationTool().execute({"topic": "模型遗漏范围的主题"}, context))
    assert result.ok
    assert received == [(request, [attachment_id], {attachment_id: "approved-revision"}, 1)]


def test_missing_scope_preserves_conversation_search(scoped_sources):
    db_path, chosen, other, _, _ = scoped_sources
    context = ToolContext(platform_name="local", conversation_id=1)

    result = asyncio.run(SearchLibraryTool(db_path).execute({"query": "sharedkeyword"}, context))

    assert result.ok
    assert {card["attachment_id"] for card in result.data["evidence"] if card["source_kind"] == "attachment"} == {
        chosen["attachment_id"], other["attachment_id"],
    }
    assert any(card["source_kind"] == "library" for card in result.data["evidence"])

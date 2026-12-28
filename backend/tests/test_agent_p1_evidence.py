import asyncio

import pytest

from app.agent.citations import finalize_local_citations
from app.agent.settings import save_agent_settings
from app.attachments.service import AttachmentStore, create_attachment, parse_attachment
from app.db import init_db
from app.documents.blocks import DocumentTarget
from app.domain import AgentMessage, AgentRunResult, ToolEvent
from app.library.document_context import ATTACHMENT_PREFIX, bounded_document_messages
from app.library.evidence import target_evidence
from app.library.source_versions import source_state
from app.library.sources import create_text_source, update_source


@pytest.fixture
def evidence_db(tmp_path):
    path = tmp_path / "evidence.db"
    init_db(path)
    return path


def library_card(db_path, title, text):
    source = create_text_source(title=title, content=text, enabled=True, db_path=db_path)
    target = DocumentTarget(source_kind="library", source_id=source["id"], source_revision=source["source_revision"])
    return target_evidence(target, db_path)[0]


def observed_read(call_id, *cards):
    return AgentMessage(
        role="tool", tool_call_id=call_id, content="资料读取结果",
        payload={"tool_name": "search_library", "status": "done", "evidence": list(cards)},
    )


def test_unbounded_authorization_preserves_older_evidence_for_later_projection(evidence_db):
    older = library_card(evidence_db, "较早资料", "Older approved fact")
    newer = library_card(evidence_db, "较新资料", "Newer approved fact")
    messages = [observed_read("first", older), observed_read("second", newer)]

    retained = bounded_document_messages(messages, 1, db_path=evidence_db, max_characters=None, revalidate_history=True)
    projected = bounded_document_messages(retained, 1, db_path=evidence_db, max_characters=len(newer["excerpt"]))

    assert [message.tool_call_id for message in projected] == ["first", "second"]
    assert [message.payload["evidence"] for message in projected] == [[], [newer]]
    assert [message.payload["evidence"] for message in retained] == [[older], [newer]]
    assert [message.payload["evidence"] for message in messages] == [[older], [newer]]


def test_unbounded_authorization_still_drops_revoked_and_forged_cards(evidence_db):
    revoked = library_card(evidence_db, "已关闭资料", "Revoked fact")
    permitted = library_card(evidence_db, "已授权资料", "Authorized fact")
    update_source(revoked["source_id"], enabled=False, db_path=evidence_db)
    message = observed_read("read", revoked, {**permitted, "excerpt": "Forged"}, permitted)

    retained, = bounded_document_messages([message], 1, db_path=evidence_db, max_characters=None, revalidate_history=True)

    assert retained.payload["evidence"] == [permitted]
    assert "Revoked fact" not in retained.content
    assert "Forged" not in retained.content


def test_strict_citations_recheck_settings_and_ignore_undelivered_event_evidence(evidence_db):
    visible = library_card(evidence_db, "模型已见", "Delivered evidence")
    hidden = library_card(evidence_db, "仅审计可见", "Undelivered evidence")
    result = AgentRunResult(
        content=f"[[cite:{visible['citation_id']}]] [[cite:{hidden['citation_id']}]]",
        provider="test", platform="local", rounds=1,
        events=[ToolEvent(
            round=1, tool_call_id="read", tool_name="search_library", status="done",
            message="搜索完成", data={"evidence": [hidden]},
        )],
    )

    finalize_local_citations(result, [visible], conversation_id=1, db_path=evidence_db, strict=True)
    assert result.evidence == [visible]
    assert [item["status"] for item in result.citations] == ["verified", "unverified"]

    finalize_local_citations(result, [visible], conversation_id=1, db_path=evidence_db, library_read_allowed=False, strict=True)
    assert result.evidence == []
    assert [item["status"] for item in result.citations] == ["unverified", "unverified"]

    save_agent_settings({"knowledge_memory_enabled": False}, evidence_db)
    finalize_local_citations(result, [visible], conversation_id=1, db_path=evidence_db, strict=True)
    assert result.evidence == []
    assert [item["status"] for item in result.citations] == ["unverified", "unverified"]


def test_projected_project_read_preserves_cursor_only_with_its_whole_page(tmp_path):
    from app.api.projects import ItemCreate, ProjectConversationCreate, ProjectCreate, create_project, create_project_conversation, link_item
    from app.library.sources import import_file_source
    from app.tools.base import ToolContext
    from app.tools.read_library_source import ReadLibrarySourceTool
    from app.workspace import use_workspace
    from document_fixtures import pdf_bytes

    with use_workspace(1, tmp_path / "owner"):
        init_db()
        source = import_file_source(filename="pages.pdf", content_bytes=pdf_bytes("First page", "Second page"), enabled=True)
        project = create_project(ProjectCreate(name="授权范围"))
        link_item(project.id, ItemCreate(kind="library", source_id=str(source["id"])))
        conversation_id = create_project_conversation(project.id, ProjectConversationCreate(source_ids=[source["id"]]))["id"]
        result = asyncio.run(ReadLibrarySourceTool().execute({
            "source_kind": "library", "source_id": source["id"], "source_revision": source["source_revision"], "max_blocks": 1,
        }, ToolContext(platform_name="local", conversation_id=conversation_id)))
        message = AgentMessage(role="tool", tool_call_id="page", content=result.message, payload={
            **result.data, "tool_name": "read_library_source", "status": result.status,
        })
        retained, = bounded_document_messages([message], conversation_id, max_characters=None, revalidate_history=True)
        clipped, = bounded_document_messages([retained], conversation_id, max_characters=1)

    assert retained.payload["evidence"] == result.data["evidence"]
    assert retained.payload["next_cursor"] == result.data["next_cursor"]
    assert retained.payload["next_cursor"]
    assert clipped.payload["evidence"] == []
    assert "next_cursor" not in clipped.payload


def test_explicit_database_attachment_projection_and_strict_citations(evidence_db, tmp_path):
    store = AttachmentStore(local_root=tmp_path / "objects")
    attachment = create_attachment(1, "document", "source.txt", b"Attachment fact", db_path=evidence_db, store=store)
    parse_attachment(attachment["id"], db_path=evidence_db, store=store)
    revision = source_state("attachment", attachment["id"], evidence_db)["source_revision"]
    target = DocumentTarget(source_kind="attachment", attachment_id=attachment["id"], source_revision=revision)
    message = AgentMessage(role="user", content="Read source", payload={"document_targets": [target.model_dump(exclude_none=True)]})

    projected, = bounded_document_messages([message], 1, db_path=evidence_db, max_characters=None, library_read_allowed=False)
    assert projected.content.endswith(ATTACHMENT_PREFIX + f"[脱敏资料：文档-{attachment['id'][:8]}]\nAttachment fact")
    card, = projected.payload["evidence"]
    result = AgentRunResult(content=f"[[cite:{card['citation_id']}]]", provider="test", platform="local", rounds=0)

    finalize_local_citations(result, [card], conversation_id=1, db_path=evidence_db, library_read_allowed=False, strict=True)
    assert result.evidence == [card]
    finalize_local_citations(result, [card], conversation_id=2, db_path=evidence_db, library_read_allowed=False, strict=True)
    assert result.evidence == []
    assert result.citations == [{"citation_id": card["citation_id"], "status": "unverified"}]

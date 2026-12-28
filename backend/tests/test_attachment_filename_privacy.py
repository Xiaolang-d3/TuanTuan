"""附件展示保留文件名，模型只能看到稳定别名。"""
import asyncio
from io import BytesIO

from PIL import Image
import pytest

from app import db
from app.attachments.service import AttachmentStore, create_attachment, parse_attachment
from app.chat.conversations import create_conversation
from app.chat.service import agent_history, attachment_context, save_chat_message
from app.domain import AgentMessage
from app.library.document_context import bounded_document_messages
from app.tools.base import ToolContext
from app.tools.library import SearchLibraryTool
from app.tools.read_library_source import ReadLibrarySourceTool


@pytest.fixture
def uploaded(tmp_path, monkeypatch):
    path = tmp_path / "private.db"
    monkeypatch.setattr(db, "DB_PATH", path)
    db.init_db(path)
    cid = create_conversation("附件隐私")["id"]
    store = AttachmentStore(local_root=tmp_path / "objects")
    doc = create_attachment(cid, "document", "private-name.txt", b"attachmentfact", store=store)
    parse_attachment(doc["id"], store=store)
    return cid, doc["id"], store, path


def test_aliases_in_prompt_evidence_and_history_keep_original_ui_names(uploaded, monkeypatch):
    cid, doc, store, _ = uploaded
    image = BytesIO()
    Image.new("RGB", (1, 1)).save(image, "PNG")
    photo = create_attachment(cid, "image", "private-photo.png", image.getvalue(), store=store)["id"]
    parse_attachment(photo, store=store)
    monkeypatch.setattr("app.chat.service.prepare_attachment_vision_url", lambda _: "data:image/png;base64,AA==")
    text, summaries, urls = attachment_context(cid, [doc, photo], [photo])
    assert [s["original_filename"] for s in summaries] == ["private-name.txt", "private-photo.png"]
    assert urls and "attachmentfact" in text
    save_chat_message("user", "分析", {"attachments": summaries}, cid)
    history = agent_history(cid, save_chat_message("user", "继续", conversation_id=cid)["id"])
    assert "private-" not in str((text, summaries[0]["evidence"], history))
    assert f"图片-{photo[:8]}" in text
    assert f"文档-{doc[:8]}" in text and f"文档-{doc[:8]}" in history[-1].content


def test_tools_replace_stale_index_and_checkpoint_titles(uploaded):
    cid, doc, _, path = uploaded
    with db.connect(path) as conn:
        conn.execute("UPDATE knowledge_chunks SET title='private-name.txt' WHERE source_id=?", (doc,))
    context = ToolContext(platform_name="local", conversation_id=cid)
    search = asyncio.run(SearchLibraryTool(path).execute({"query": "attachmentfact"}, context))
    card = search.data["evidence"][0]
    target = {key: card[key] for key in ("source_kind", "attachment_id", "source_revision")}
    read = asyncio.run(ReadLibrarySourceTool(path).execute(target, context))
    assert read.ok and search.data["excerpts"]
    legacy = AgentMessage(role="tool", content="private-name.txt", payload={
        "tool_name": "read_library_source", "evidence": [{**card, "title": "private-name.txt"}],
        "next_cursor": "next", "has_more": True,
    })
    restored = bounded_document_messages([legacy], cid)[0]
    assert "private-name" not in str((search.data, read.data, restored))
    assert restored.payload["evidence"][0]["title"] == search.data["excerpts"][0]["title"] == f"文档-{doc[:8]}"
    assert restored.payload["next_cursor"] == "next"
    assert legacy.content == "private-name.txt"


def test_model_requests_and_run_events_use_aliases(uploaded):
    from app.chat.service import with_attachment_context
    from app.domain import ModelResponse
    from test_agent_runtime import ScriptedModel, runtime_for

    cid, doc, _, _ = uploaded
    text, summaries, _ = attachment_context(cid, [doc], [])
    model = ScriptedModel([ModelResponse(content='{"kind":"conversation","sources":[]}'), ModelResponse(content="已阅读附件。")])
    target = {"source_kind": "attachment", "attachment_id": doc, "source_revision": summaries[0]["source_revision"]}
    result = asyncio.run(runtime_for(model).run(
        with_attachment_context("看一下附件", text), conversation_id=cid,
        local_evidence=summaries[0]["evidence"], document_targets=[target],
    ))
    assert result.status == "done", result.error
    requests = "\n".join(request.model_dump_json() for request in model.requests)
    assert "attachmentfact" in requests and f"文档-{doc[:8]}" in requests
    assert "private-name" not in requests and "private-name" not in str(result.events)


def test_interrupted_run_replays_aliases_without_changing_stored_message(uploaded):
    from app.agent.run_store import AgentRunStore
    from app.chat.contracts import ChatMessageIn
    from app.chat.run_messages import prepare_run_messages
    from app.chat.run_recovery import RunRecovery
    from app.chat.service import with_attachment_context
    from app.search_options import WebSearchOptions

    cid, doc, _, path = uploaded
    summaries = [{"id": doc, "kind": "document", "original_filename": "private-name.txt",
                  "evidence": [{"title": "private-name.txt"}]}]
    user = save_chat_message("user", "分析", {"attachments": summaries}, cid)
    old = with_attachment_context("分析", "[脱敏资料：private-name.txt]\nattachmentfact")
    recovery = RunRecovery({"status": "interrupted", "user_content": old}, None, user, False)
    replay = prepare_run_messages(
        ChatMessageIn(content="分析"), cid, "tuantuan", AgentRunStore(path), "resume", recovery,
        effective_content="分析", prepared_attachments=None, skill_binding=None,
        search_options=WebSearchOptions(), model_selection={},
    )
    assert replay.agent_input == old.replace("private-name.txt", f"文档-{doc[:8]}")
    assert replay.user_message["payload"]["attachments"][0]["evidence"][0]["title"] == f"文档-{doc[:8]}"
    assert user["payload"]["attachments"][0]["evidence"][0]["title"] == "private-name.txt"

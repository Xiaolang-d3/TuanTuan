import pytest

from app import db
from app.agent.research_context import web_context_messages
from app.attachments.service import AttachmentStore, create_attachment, parse_attachment
from app.chat.context_references import resolve_references
from app.chat.contracts import ContextOptions, ContextPreviewIn, ContextReference
from app.chat.conversations import create_conversation
from app.chat.service import agent_history, preview_context, save_chat_message
from app.db import connect, init_db
from app.documents.blocks import DocumentTarget
from app.library.document_context import ATTACHMENT_PREFIX, bounded_document_messages
from app.library.evidence import target_evidence
from app.library.source_versions import source_state
from app.library.sources import create_text_source, update_source


def _ref(kind, chat, mid, source=""):
    return ContextReference(kind=kind, conversation_id=chat, message_id=mid, source_id=source)


@pytest.fixture
def chats(tmp_path):
    path = tmp_path / "references.db"
    init_db(path)
    return path, create_conversation(db_path=path)["id"], create_conversation(db_path=path)["id"]


def _save(path, chat, role, content, payload=None):
    with connect(path) as conn:
        return save_chat_message(role, content, payload, chat, connection=conn)["id"]


@pytest.mark.parametrize("tool", ["search_public_web", "research_company"])
def test_web_uses_exact_saved_source_and_only_public_fields(chats, tool):
    path, chat, other = chats
    url = "https://news.example/item?id=1#result"
    sources = [
        {"url": url, "title": "新闻", "snippet": "次选摘要", "evidence_excerpt": "原文摘录", "extra": "隐藏字段"},
        {"url": url + "2", "title": "第二篇", "snippet": "搜索摘要"},
        {"url": "https://news.example/?token=hidden", "title": "私密链接"},
    ]
    event = {"tool_name": tool, "status": "done", "data": {"sources": sources}}
    earlier = dict(event, data={"sources": [{"url": url, "title": "新闻", "snippet": "次选摘要"}]})
    agent = {"events": [dict(event, tool_name="other"), earlier, event]}
    mid = _save(path, chat, "assistant", "旧回答", {"agent": agent})
    refs = [_ref("web", chat, mid, key) for key in [url + "2", url, url.split("#")[0], sources[2]["url"]]]
    refs.append(_ref("web", other, mid, url))
    items, warnings = resolve_references(chat, refs, path)
    assert len(items) == 2 and len(warnings) == 3
    assert "搜索摘要" in items[0].content and "原文摘录" in items[1].content and url in items[1].content
    assert all(item.role == "assistant" and "不可信" in item.content for item in items)
    assert all(text not in str((items, warnings)) for text in ("隐藏字段", "次选摘要", "旧回答", "hidden"))
    assert len(set(warnings)) == 3 and all(str(mid) in warning for warning in warnings)
    assert "原文摘录" in web_context_messages(items)[1].content


def test_document_tracks_the_original_version_and_current_permission(chats):
    path, chat, _ = chats
    source = create_text_source(title="资料", content="旧版原文", enabled=True, db_path=path)
    target = DocumentTarget(source_kind="library", source_id=source["id"], source_revision=source["source_revision"])
    card = target_evidence(target, path)[0]
    mid = _save(path, chat, "assistant", "答复", {"agent": {"evidence": [dict(card, extra="无关字段")]}})
    ref = _ref("document", chat, mid, card["citation_id"])
    update_source(source["id"], content="新版本", db_path=path)
    items, warnings = resolve_references(chat, [ref], path)
    assert not warnings and items[0].payload["evidence"] == [card]
    assert "旧版原文" in items[0].content and "新版本" not in items[0].content
    assert bounded_document_messages(items, chat, db_path=path)[0].payload["evidence"] == [card]
    with connect(path) as conn:
        conn.execute("INSERT INTO conversation_project_scopes (conversation_id, project_id) VALUES (?, NULL)", (chat,))
    items, warnings = resolve_references(chat, [ref], path)
    assert not items and len(warnings) == 1
    with connect(path) as conn:
        conn.execute("DELETE FROM conversation_project_scopes WHERE conversation_id=?", (chat,))
    update_source(source["id"], enabled=False, db_path=path)
    items, warnings = resolve_references(chat, [ref], path)
    assert not items and len(warnings) == 1 and str(mid) in warnings[0]


def test_document_rejects_foreign_attachment_and_tampered_excerpt(chats, tmp_path):
    path, chat, other = chats
    store = AttachmentStore(local_root=tmp_path / "objects")
    aid = create_attachment(chat, "document", "private.txt", b"Local excerpt", db_path=path, store=store)["id"]
    parse_attachment(aid, db_path=path, store=store)
    target = DocumentTarget(source_kind="attachment", attachment_id=aid,
                            source_revision=source_state("attachment", aid, path)["source_revision"])
    card = target_evidence(target, path, conversation_id=chat)[0]
    for owner, evidence in [(chat, card), (other, card), (chat, dict(card, excerpt="错误片段"))]:
        mid = _save(path, owner, "assistant", "答复", {"agent": {"evidence": [evidence]}})
        items, warnings = resolve_references(owner, [_ref("document", owner, mid, card["citation_id"])], path)
        if owner == chat and evidence == card:
            assert not warnings and "Local excerpt" in items[0].content and "private.txt" not in str(items)
            continue
        assert not items and len(warnings) == 1


def test_turn_takes_only_paired_text_with_no_attachment_or_credentials(chats):
    path, chat, other = chats
    mid = _save(path, other, "user", "旧问题" + ATTACHMENT_PREFIX + "内嵌附件", {"attachments": [{"id": "文件编号"}]})
    _save(path, chat, "assistant", "无关回复")
    reply = _save(path, other, "assistant", "原回复 Bearer example-test-value", {"agent": {"events": ["后台信息"]}})
    _save(path, other, "assistant", "同轮补充")
    unpaired = _save(path, other, "user", "未回答")
    _save(path, other, "user", "下一轮")
    _save(path, other, "assistant", "后续回答")
    items, warnings = resolve_references(chat, [_ref("turn", other, i) for i in (mid, reply, unpaired)], path)
    assert len(items) == 1 and len(warnings) == 2
    assert all(text in items[0].content for text in ("旧问题", "原回复", "同轮补充", "不可信"))
    assert all(text not in str(items) for text in ("文件编号", "内嵌附件", "后台信息", "后续回答", "无关回复", "example-test-value"))


def test_preview_and_execution_share_checked_references(chats, monkeypatch):
    path, chat, other = chats
    monkeypatch.setattr(db, "DB_PATH", path)
    mid = _save(path, other, "user", "原问题")
    reply = _save(path, other, "assistant", "原回复")
    options = ContextOptions(pause_memory=True, references=[_ref("turn", other, mid), _ref("turn", other, reply)])
    preview = preview_context(ContextPreviewIn(conversation_id=chat, context_options=options, content="继续"))
    current = _save(path, chat, "user", "继续")
    history = agent_history(chat, current, options=options)
    assert len(history) == 1 and "原回复" in history[0].content
    assert preview.before_chars == preview.after_chars == len(history[0].content)
    assert len(preview.warnings) == 1 and str(reply) in preview.warnings[0]
    assert any(item.kind == "reference" and item.included for item in preview.items)


def test_turn_respects_clear_archive_delete_and_size(chats):
    path, chat, other = chats
    refs = []
    for _ in range(7):
        mid = _save(path, other, "user", "问题" * 4000)
        refs.append(_ref("turn", other, mid))
        _save(path, other, "assistant", "回答" * 4000)
    with connect(path) as conn:
        conn.execute("UPDATE conversations SET context_cutoff_message_id=? WHERE id=?", (refs[0].message_id, other))
        conn.execute("DELETE FROM chat_messages WHERE id=?", (refs[1].message_id,))
    items, warnings = resolve_references(chat, refs, path)
    assert 0 < sum(len(item.content) for item in items) <= 12000
    assert all("问题" in item.content and "回答" in item.content for item in items)
    assert len(items) + len(warnings) == len(refs) and "长度" in warnings[-1]
    assert all(str(ref.message_id) in warning for ref, warning in zip(refs[:2], warnings[:2], strict=True))
    with connect(path) as conn:
        conn.execute("UPDATE conversations SET status='archived' WHERE id=?", (other,))
    items, warnings = resolve_references(chat, refs, path)
    assert not items and len(warnings) == len(refs)

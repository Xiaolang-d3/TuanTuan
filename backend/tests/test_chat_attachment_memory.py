"""Attachment text must survive clarification and ordinary conversation history."""
from __future__ import annotations

import asyncio
import pytest

from app import db
from app.agent.resume_policy import clarification_context
from app.attachments.service import AttachmentStore, create_attachment, parse_attachment, delete_attachment
from app.chat.contracts import ContextPreviewIn
from app.chat.conversations import create_conversation, reset_conversation_context
from app.chat.service import ContextOptions, agent_history, preview_context, restore_snapshot_attachment_text, save_chat_message, with_attachment_context
from app.domain import AgentClarification, AgentMessage, AgentRunSnapshot, ModelResponse
from test_agent_runtime import ScriptedModel, runtime_for


@pytest.fixture
def uploaded(tmp_path, monkeypatch):
    path = tmp_path / "tuantuan.db"
    monkeypatch.setattr(db, "DB_PATH", path)
    db.init_db(path)
    cid = create_conversation("附件续接")["id"]
    store = AttachmentStore(local_root=tmp_path / "objects")
    text = "前页内容。" * 300 + "\n团团：个人开源项目，负责运行时、工具编排与中断恢复。\n第二页末尾。"
    attachment = create_attachment(cid, "document", "resume.txt", text.encode(), store=store)
    attachment = parse_attachment(attachment["id"], store=store)
    row = save_chat_message("user", "帮我分析这份简历", {"attachments": [{"id": attachment["id"]}]}, cid)
    full = with_attachment_context(row["content"], f"[脱敏资料：文档-{attachment['id'][:8]}]\n{attachment['redacted_text']}")
    return cid, attachment, full, store, path


def snapshot(content):
    return AgentRunSnapshot(route_kind="conversation", needs_plan=False,
        messages=[AgentMessage(role="user", content=content)],
        clarification=AgentClarification(question="项目是个人还是公司项目？"))


def test_clarification_keeps_audit_text_but_describes_bounded_model_context(uploaded):
    _, _, full, _, _ = uploaded
    context, history, _ = clarification_context(snapshot(full))
    assert history[0].content == full and history[0].content.endswith("第二页末尾。")
    assert "第二页末尾。" not in context
    assert "前页内容。" not in context
    assert "附件以受限片段和版本句柄提供" in context
    assert len(context) < 1300


def test_attachment_and_all_user_facts_survive_more_than_four_clarification_replies(uploaded):
    _, _, full, _, _ = uploaded
    state = snapshot(full)
    state.messages += [AgentMessage(role="user", content=f"补充答复 {i}") for i in range(6)]
    _, history, _ = clarification_context(state)
    assert [m.content for m in history if m.role == "user"] == [full, *[f"补充答复 {i}" for i in range(6)]]
    assert state.messages[0].content == full


def test_ordinary_history_rehydrates_only_redacted_document_text(uploaded):
    cid, attachment, full, _, path = uploaded
    with db.connect(path) as conn:
        conn.execute("update attachments set parsed_text=? where id=?", ("private-original-not-for-model", attachment["id"]))
    current = save_chat_message("user", "继续看第二页项目", conversation_id=cid)
    history = agent_history(cid, current["id"])
    match = next(m for m in history if m.role == "user")
    assert match.content == full
    assert match.payload["document_attachment_ids"] == [attachment["id"]]
    assert "private-original-not-for-model" not in str(history)


def test_short_document_and_continuous_followups_need_only_one_model_call(uploaded):
    from app.tools.library import SearchLibraryTool
    from app.tools.read_library_source import ReadLibrarySourceTool

    cid, _, _, _, _ = uploaded
    targets = agent_history(cid, 9999)[0].payload["document_targets"]
    for index, question in enumerate(("看一下我的简历", "项目经历怎么优化", "第二段怎么改", "你好", "回到刚刚的简历")):
        history = []
        if index:
            current = save_chat_message("user", question, conversation_id=cid)
            history = agent_history(cid, current["id"])
        model = ScriptedModel([ModelResponse(content="好的。")])
        result = asyncio.run(runtime_for(model, SearchLibraryTool(), ReadLibrarySourceTool()).run(
            question, conversation_id=cid, history=history, document_targets=targets if not index else [],
        ))
        assert len(model.requests) == 1, question
        assert result.status == "done", result.error
        request = model.requests[0]
        assert not request.tools
        assert ("第二页末尾。" in request.model_dump_json()) == (question != "你好")
        assert (targets[0]["source_revision"] in request.model_dump_json()) == (question != "你好")
        save_chat_message("assistant", result.content, conversation_id=cid)


def test_direct_answer_preserves_explicit_attachment_scope(uploaded):
    from app.tools.read_library_source import ReadLibrarySourceTool

    cid, _, _, _, _ = uploaded
    targets = agent_history(cid, 9999)[0].payload["document_targets"]
    model = ScriptedModel([ModelResponse(content="建议在项目经历中注明个人贡献。")])
    result = asyncio.run(runtime_for(model, ReadLibrarySourceTool()).run(
        "只用附件，看看我的简历", conversation_id=cid, document_targets=targets,
    ))
    assert result.status == "done", result.error
    assert len(model.requests) == 1
    assert result.events[0].data["allowed_tools"] == []
    assert any(m.payload.get("evidence") for m in model.requests[0].messages)


@pytest.mark.parametrize("mode", ["incomplete", "audit", "multiple"])
def test_short_document_does_not_bypass_read_plan(uploaded, mode):
    from app.tools.read_library_source import ReadLibrarySourceTool

    cid, _, _, store, path = uploaded
    targets = agent_history(cid, 9999)[0].payload["document_targets"]
    if mode == "incomplete":
        with db.connect(path) as conn:
            conn.execute("UPDATE document_source_versions SET complete=0 WHERE revision=?", (targets[0]["source_revision"],))
    if mode == "multiple":
        from app.library.source_versions import source_state

        second = create_attachment(cid, "document", "next.txt", b"other material", store=store)
        parse_attachment(second["id"], store=store)
        targets.append({"source_kind": "attachment", "attachment_id": second["id"],
                        "source_revision": source_state("attachment", second["id"])["source_revision"]})
    question = "逐条核对简历并引用原文" if mode == "audit" else "看一下我的简历"
    from app.models import ModelProviderError

    model = ScriptedModel([ModelResponse(content='{"kind":"conversation","sources":[]}'),
                           ModelProviderError("invalid_request", "规划阶段停止", retryable=False)])
    result = asyncio.run(runtime_for(model, ReadLibrarySourceTool()).run(question, conversation_id=cid, document_targets=targets))
    assert result.events[0].data["allowed_tools"] == ["read_library_source"]
    assert model.requests[1].messages[-1].content.startswith("为下面的工作任务生成")


@pytest.mark.parametrize("question", ["你好", "北京天气怎么样", "解释一下二分查找", "不看附件，聊聊北京天气"])
def test_unrelated_request_skips_history_document_resolution(uploaded, question, monkeypatch):
    cid, _, _, _, _ = uploaded
    current = save_chat_message("user", question, conversation_id=cid)
    monkeypatch.setattr("app.library.document_context.get_attachment", lambda *args, **kwargs: pytest.fail("不应读取旧附件"))
    history = agent_history(cid, current["id"])
    assert all(not m.payload.get("document_targets") for m in history)


def test_repairs_old_snapshot_from_an_exact_prefix_without_mutating_audit(uploaded):
    cid, attachment, full, _, _ = uploaded
    state = snapshot(full[:1000])
    repaired = restore_snapshot_attachment_text(cid, state)
    assert repaired.messages[0].content == full
    assert repaired.messages[0].payload["document_attachment_ids"] == [attachment["id"]]
    assert state.messages[0].content == full[:1000]


@pytest.mark.parametrize("boundary", ["other_conversation", "deleted", "cutoff", "changed_prefix", "approval"])
def test_does_not_recover_unavailable_or_unrelated_attachments(uploaded, boundary):
    cid, attachment, full, store, path = uploaded
    state = snapshot(full[:1000])
    if boundary == "other_conversation":
        cid = create_conversation("无关对话")["id"]
    elif boundary == "deleted":
        delete_attachment(attachment["id"], store=store)
    elif boundary == "cutoff":
        with db.connect(path) as conn:
            conn.execute("update conversations set context_cutoff_message_id=9999 where id=?", (cid,))
    elif boundary == "changed_prefix":
        state.messages[0].content = "不同的要求" + full[:1000]
    elif boundary == "approval":
        state.pending_search_queries = ["已绑定的公开查询"]
    repaired = restore_snapshot_attachment_text(cid, state)
    assert repaired.messages[0].content == state.messages[0].content
    assert len(repaired.messages[0].content) < len(full)


def test_deleted_attachment_is_not_reinserted_into_ordinary_history(uploaded):
    cid, attachment, _, store, _ = uploaded
    delete_attachment(attachment["id"], store=store)
    current = save_chat_message("user", "继续", conversation_id=cid)
    history = agent_history(cid, current["id"])
    assert all("第二页末尾。" not in m.content for m in history)


@pytest.mark.parametrize("boundary", ["disabled", "cutoff", "window"])
def test_attachment_history_respects_conversation_memory_controls(uploaded, monkeypatch, boundary):
    cid, _, _, _, path = uploaded
    if boundary == "disabled":
        monkeypatch.setattr(
            "app.chat.service.get_agent_settings",
            lambda db_path=None: {"conversation_memory_enabled": False},
        )
    elif boundary == "cutoff":
        with db.connect(path) as conn:
            conn.execute("update conversations set context_cutoff_message_id=9999 where id=?", (cid,))
    else:
        monkeypatch.setattr(
            "app.chat.service.get_agent_settings",
            lambda db_path=None: {"conversation_memory_enabled": True, "context_message_limit": 4, "summary_enabled": False},
        )
        for i in range(5):
            save_chat_message("user", f"其他问题 {i}", conversation_id=cid)
    current = save_chat_message("user", "继续", conversation_id=cid)
    assert all("第二页末尾。" not in m.content for m in agent_history(cid, current["id"]))


def test_resume_model_request_receives_the_entire_second_page(uploaded):
    _, _, full, _, _ = uploaded
    async def scenario():
        model = ScriptedModel([ModelResponse(content='{"kind":"conversation","sources":[]}'), ModelResponse(content="已根据第二页项目给出建议。")])
        result = await runtime_for(model).run("个人开源项目", resume=snapshot(full))
        assert result.status == "done"
        execution = model.requests[-1]
        assert any(m.role == "user" and m.content == full for m in execution.messages)
        assert any("第二页末尾。" in m.content for m in execution.messages)
        assert all(not m.payload.get("image_urls") for m in execution.messages)
    asyncio.run(scenario())


def test_invalid_history_until_keeps_messages_after_context_reset(uploaded):
    cid, _, _, _, _ = uploaded
    stale = save_chat_message("user", "清空前提问", conversation_id=cid)
    save_chat_message("assistant", "清空前回答", conversation_id=cid)
    reset_conversation_context(cid)
    kept_user = save_chat_message("user", "重置后新问题", conversation_id=cid)
    save_chat_message("assistant", "重置后新回答", conversation_id=cid)
    current = save_chat_message("user", "继续追问", conversation_id=cid)

    options = ContextOptions(history_until=stale["id"], snapshot_summary="过期节点摘要")
    preview = preview_context(ContextPreviewIn(conversation_id=cid, content="继续追问", context_options=options))
    assert "快照节点已失效，已跳过节点摘要。" in preview.warnings
    assert kept_user["id"]  # 重置后消息仍在有效上下文窗口内
    history = agent_history(cid, current["id"], options=options)
    assert [m.content for m in history] == ["重置后新问题", "重置后新回答"]


def test_image_only_turn_does_not_mask_preceding_document_attachment(uploaded):
    cid, attachment, full, _, _ = uploaded
    save_chat_message("assistant", "已初步阅读简历。", conversation_id=cid)
    save_chat_message("user", "看下这张配图", {"attachments": [{"kind": "image", "id": "img-only-1"}]}, cid)
    save_chat_message("assistant", "已查看图片。", conversation_id=cid)
    current = save_chat_message("user", "回到刚刚的简历", conversation_id=cid)

    history = agent_history(cid, current["id"])
    doc_turns = [m for m in history if m.payload.get("document_attachment_ids") == [attachment["id"]]]
    assert len(doc_turns) == 1
    assert doc_turns[0].content == full


def test_malformed_attachment_payload_does_not_crash_history(uploaded):
    cid, _, _, _, path = uploaded
    with db.connect(path) as conn:
        conn.execute(
            "INSERT INTO chat_messages (conversation_id, role, content, payload_json) VALUES (?, 'user', ?, ?)",
            (cid, "坏格式JSON", '{"attachments": [broken'),
        )
        conn.execute(
            "INSERT INTO chat_messages (conversation_id, role, content, payload_json) VALUES (?, 'user', ?, ?)",
            (cid, "非列表附件", '{"attachments": "not-a-list"}'),
        )
    current = save_chat_message("user", "你好", conversation_id=cid)
    history = agent_history(cid, current["id"])
    assert any(m.content == "坏格式JSON" for m in history)
    assert any(m.content == "非列表附件" for m in history)

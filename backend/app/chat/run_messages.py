from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any

from fastapi import HTTPException

from ..agent.run_store import AgentRunStore
from ..db import connect, row_to_dict
from ..domain import AgentMessage, AgentRunResult, AgentRunSnapshot
from ..search_options import WebSearchOptions
from .contracts import ChatMessageIn, ContextOptions
from .conversations import ensure_active_task, maybe_title_from_first_message
from .run_recovery import RunRecovery
from .service import (
    agent_history,
    attachment_context,
    refresh_conversation_summary,
    save_chat_message,
    save_stream_result,
    with_attachment_context,
)

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class RunMessages:
    """供聊天内核运行或重放的用户消息、输入与历史。"""

    task_id: int | None
    user_message: dict[str, Any]
    agent_input: str
    history: list[AgentMessage]
    image_urls: list[str]


def load_retry_user(store: AgentRunStore, conversation_id: int, payload: ChatMessageIn) -> dict[str, Any]:
    """从会话最后一次失败的运行取回原提问，输入不符或已执行工具时返回 409。"""
    run = store.latest_for_conversation(conversation_id)
    if (not run or run["assistant_message_id"] != payload.retry_assistant_message_id or run["status"] != "failed"
            or run["kernel"] != "tuantuan" or run["cancel_requested"] or run["parent_run_id"]):
        raise HTTPException(409, "只能重试当前对话最后一次失败的消息")
    result = run["result"]
    if (not result or result.status != "failed" or result.assets or not result.error
            or store.list_tool_executions(run["run_id"])):
        raise HTTPException(409, "本次运行不支持重试")
    compact_retry = payload.context_options and payload.context_options.retry_compact
    if compact_retry:
        # 执行阶段的首次模型请求也可能超限，已执行工具的任务不能重放。
        if result.error.code not in {"model_context_limit", "context_window_exceeded"} or result.rounds > 1:
            raise HTTPException(409, "本次运行不支持压缩重试")
    elif (result.rounds or result.error.code == "plan_validation_failed" or not result.events
            or result.events[-1].tool_name != "agent_planner" or result.events[-1].tool_call_id != "agent-plan"
            or result.events[-1].status != "failed"):
        raise HTTPException(409, "本次运行不支持重试")
    with connect(store.db_path) as conn:
        user = row_to_dict(conn.execute(
            "SELECT * FROM chat_messages WHERE id=? AND conversation_id=? AND role='user'",
            (run["user_message_id"], conversation_id),
        ).fetchone())
    if not user or user["content"] != payload.content or user["payload"].get("chat_image_request_id"):
        raise HTTPException(409, "原消息不可用或内容已变更")
    attachments = user["payload"].get("attachments", [])
    if (not compact_retry and not attachments) or payload.attachment_ids != [item["id"] for item in attachments]:
        raise HTTPException(409, "请使用原消息的附件重试")
    images = [item for item in attachments if item["kind"] == "image"]
    if (any(item.get("vision_status") != "consented" for item in images)
            or set(payload.vision_attachment_ids) != {item["id"] for item in images}):
        raise HTTPException(409, "请重新确认原消息的看图授权")
    return user


def prepare_run_messages(
    payload: ChatMessageIn,
    conversation_id: int,
    conversation_kernel: str,
    run_store: AgentRunStore,
    run_id: str,
    recovery: RunRecovery,
    *,
    effective_content: str,
    retry_user: dict[str, Any] | None = None,
    prepared_attachments: tuple[str, list[dict[str, Any]], list[str]] | None,
    skill_binding: dict[str, Any] | None,
    search_options: WebSearchOptions,
    model_selection: dict[str, Any],
    route_kind: str = "",
    image_proposal: dict[str, Any] | None = None,
    search_snapshot: AgentRunSnapshot | None = None,
    restore_history: bool = False,
    image_skill_request: dict[str, Any] | None = None,
) -> RunMessages:
    """恢复或记录本轮消息和历史。联网回复同时领取等待快照，重复领取返回 409。"""
    cached_execution = recovery.cached_execution
    recovered_user_message = recovery.recovered_user_message
    if cached_execution is not None or recovered_user_message is not None:
        persisted_run = recovery.persisted_run
        assert persisted_run is not None
        task_id = int(persisted_run.get("task_id") or 0) or None
        user_message = cached_execution["user_message"] if cached_execution is not None else recovered_user_message
        agent_input = str(persisted_run.get("user_content") or payload.content)
        saved_payload = user_message.get("payload", {})
        if persisted_run["status"] == "interrupted" and saved_payload.get("attachments"):
            from ..attachments.service import attachment_alias
            from ..library.document_context import ATTACHMENT_PREFIX

            # 旧运行可能已保存含原文件名的预览与证据，仅更新交给内核的副本。
            request, marker, preview = agent_input.partition(ATTACHMENT_PREFIX)
            attachments = []
            for item in saved_payload["attachments"]:
                alias = attachment_alias(item["id"], item.get("kind", "document"))
                if name := item.get("original_filename"):
                    preview = preview.replace(f"[脱敏资料：{name}]", f"[脱敏资料：{alias}]", 1)
                    preview = preview.replace(f"[图片材料：{name}，由模型直接查看]", f"[图片材料：{alias}，由模型直接查看]", 1)
                attachments.append({**item, "evidence": [{**card, "title": alias} for card in item.get("evidence", [])]})
            agent_input = request + marker + preview
            user_message = {**user_message, "payload": {**saved_payload, "attachments": attachments}}
        saved = saved_payload.get("context_options")
        history = agent_history(
            conversation_id, user_message["id"], options=ContextOptions.model_validate(saved) if saved else None,
            model_profile_id=model_selection.get("profile_id"),
        ) if restore_history else []
        return RunMessages(task_id, user_message, agent_input, history, [])

    task_id = retry_user["task_id"] if retry_user else ensure_active_task(conversation_id)
    attachment_text, attachment_summaries, image_urls = prepared_attachments or attachment_context(
        conversation_id, payload.attachment_ids, payload.vision_attachment_ids
    )
    if retry_user:
        original = retry_user["payload"]
        if any(old["kind"] == "document" and (not old.get("source_revision") or old["source_revision"] != new["source_revision"])
               for old, new in zip(original.get("attachments", []), attachment_summaries, strict=True)):
            raise HTTPException(409, "原附件版本已变更，请重新发送")
        if original.get("skill_binding") != skill_binding or original.get("web_search_options") != search_options.model_dump(mode="json"):
            raise HTTPException(409, "原消息的技能或搜索选项已变更")
    user_payload: dict[str, Any] = {}
    if payload.context_options:
        user_payload["context_options"] = payload.context_options.model_dump(exclude_unset=True)
    if image_proposal is not None:
        user_payload["chat_image_request_id"] = image_proposal["request_id"]
        if "image_edit_source" in image_proposal:
            user_payload["image_edit_source"] = image_proposal["image_edit_source"]
    if skill_binding is not None:
        user_payload["skill_binding"] = skill_binding
    if image_skill_request is not None:
        user_payload["image_skill_request"] = image_skill_request
    if attachment_summaries:
        user_payload["attachments"] = attachment_summaries
    user_payload["web_search_options"] = search_options.model_dump()
    agent_input = with_attachment_context(effective_content, attachment_text)
    try:
        with connect(run_store.db_path) as conn:
            if retry_user:
                # 在同一写事务中检查最新运行并创建重试，防止不同 runId 并发重试同一条消息。
                conn.execute("BEGIN IMMEDIATE")
                latest = conn.execute(
                    """SELECT r.assistant_message_id, c.context_cutoff_message_id,
                              (SELECT MAX(id) FROM chat_messages WHERE conversation_id=c.id) AS last_id
                       FROM agent_execution_runs r JOIN conversations c ON c.id=r.conversation_id
                       WHERE c.id=? ORDER BY r.rowid DESC LIMIT 1""", (conversation_id,),
                ).fetchone()
                if (not latest or latest["assistant_message_id"] != payload.retry_assistant_message_id
                        or latest["last_id"] != payload.retry_assistant_message_id
                        or latest["context_cutoff_message_id"] >= retry_user["id"]):
                    raise HTTPException(409, "对话已更新，请刷新后重试")
            run_store.start_run(
                run_id,
                conversation_id=conversation_id,
                task_id=task_id,
                user_content=agent_input,
                model_selection=model_selection,
                web_search_options=search_options,
                kernel=conversation_kernel,
                route_kind=route_kind,
                connection=conn,
            )
            # start_run 已取得写锁，同一卡片的另一条回复不能在执行器启动前重复领取。
            if search_snapshot is not None and not run_store.link_waiting_resume(
                conversation_id, run_id, connection=conn, search_snapshot=search_snapshot,
            ):
                raise HTTPException(409, "联网确认卡已更新或已处理，请刷新后查看。")
            if retry_user:
                run_store.bind_messages(run_id, user_message_id=retry_user["id"], connection=conn)
            user_message = retry_user or save_chat_message(
                "user", payload.content, user_payload, conversation_id, task_id,
                image_proposal=image_proposal, run_id=run_id, connection=conn,
            )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if not retry_user:
        maybe_title_from_first_message(conversation_id, payload.content)
    options = payload.context_options
    if retry_user:
        saved = retry_user["payload"].get("context_options")
        options = ContextOptions.model_validate(saved) if saved else None
        if payload.context_options and payload.context_options.retry_compact:
            # 仅改变本次历史压缩策略，保留原轮的记忆排除、引用和快照，不覆盖历史记录。
            options = (options or ContextOptions()).model_copy(update={"compact": True, "auto_compact": True})
    history = agent_history(conversation_id, user_message["id"], options=options, model_profile_id=model_selection.get("profile_id"))
    return RunMessages(task_id, user_message, agent_input, history, image_urls)


def persist_run_result(
    run_store: AgentRunStore,
    run_id: str,
    conversation_id: int,
    messages: RunMessages,
    result: AgentRunResult,
) -> dict[str, Any]:
    """在同一事务保存并绑定助手消息，重复补写时返回同一条消息。"""
    with connect(run_store.db_path) as conn:
        # 锁住“检查绑定、插入、绑定”的整个过程，避免多个重连重复写入。
        conn.execute("BEGIN IMMEDIATE")
        run = conn.execute(
            "SELECT assistant_message_id, route_kind FROM agent_execution_runs WHERE run_id = ? AND conversation_id = ?",
            (run_id, conversation_id),
        ).fetchone()
        if run is None:
            raise ValueError("运行不属于当前对话")
        if run["assistant_message_id"] is not None:
            assistant = row_to_dict(conn.execute(
                "SELECT * FROM chat_messages WHERE id = ? AND conversation_id = ? AND role = 'assistant'",
                (run["assistant_message_id"], conversation_id),
            ).fetchone())
            if assistant is None:
                raise ValueError("运行绑定的助手消息不可用")
            return {"user_message": messages.user_message, "assistant_message": assistant}
        completed = save_stream_result(
            conversation_id, messages.task_id, messages.user_message, result, connection=conn,
        )
        assistant_message_id = int(completed["assistant_message"]["id"])
        run_store.bind_messages(run_id, assistant_message_id=assistant_message_id, connection=conn)
        proposal = completed["assistant_message"]["payload"].get("image_proposal")
        if proposal and messages.user_message["payload"].get("chat_image_request_id") == proposal["request_id"]:
            from .studio_generate import enqueue_chat_proposal

            enqueue_chat_proposal(conn, proposal, assistant_message_id, conversation_id,
                                  messages.user_message["payload"].get("image_edit_source"))

    try:
        refresh_conversation_summary(conversation_id)
    except Exception:
        log.exception("Failed to refresh conversation summary after saving run %s", run_id)
    if result.status == "done" and run["route_kind"] != "image_proposal":
        from ..agent.memory.service import schedule_memory_extraction

        schedule_memory_extraction(conversation_id, through_message_id=assistant_message_id)
    return completed

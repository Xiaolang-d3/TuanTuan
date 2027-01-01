from __future__ import annotations

import sqlite3
from contextlib import contextmanager
from typing import Annotated, Any, Literal
from uuid import uuid4
from ag_ui.core import RunAgentInput
from fastapi import HTTPException, Query, Request
from fastapi.responses import StreamingResponse, FileResponse, Response
from pydantic import ValidationError
from .dependencies import require_conversation
from ..chat.contracts import ChatMessageIn, ContextPreview, ContextPreviewIn, RestoreChatMessagesIn
from ..chat.conversations import end_active_task, reset_conversation_kernel_state
from ..db import connect, json_dump, row_to_dict, rows_to_dicts
from ..agent.snapshots import clear_run_snapshot
from ..chat.service import (
    default_conversation_id as _default_conversation_id,
    preview_context,
    refresh_conversation_summary as _refresh_conversation_summary,
)
from fastapi import APIRouter
from ..chat import execution
from ..chat.execution import stream_chat_response, is_chat_running
from ..observability.first_token import FirstTokenTiming, current_timing
from ..chat.artifacts import ArtifactConflict, SaveArtifactIn, message_artifacts, save_artifact
from ..chat.run_diagnostics import run_diagnostics
from ..chat.image_assets import with_generation_prompts


from ..agent.image_selection import ImageSelectionConflict
from ..chat.image_editing import ImageEditIn, edit_generated_image
from ..models import ModelProviderError
from ..secret_store import SecretStoreUnavailable

router = APIRouter()


@contextmanager
def _protect_image_mutation(conversation_id: int):
    from ..chat.studio_generate import release_edit, try_reserve_edit

    reservation_id = f"delete-{uuid4()}"
    # 预约内部仅短暂持锁，不能持锁进入后续 SQLite 操作。
    if not try_reserve_edit(reservation_id, conversation_id):
        raise HTTPException(status_code=409, detail="图片任务正在进行，请在完成后再试")
    try:
        yield
    finally:
        release_edit(reservation_id)


@router.get("/chat-assets/{asset_id}/file")
def generated_image_file(asset_id: str):
    from ..chat.image_assets import asset_file
    try:
        path, filename, mime = asset_file(asset_id)
        return FileResponse(path, filename=filename, media_type=mime, headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.get("/chat-assets/{asset_id}/thumbnail")
def generated_image_thumbnail(asset_id: str, size: Literal['480', '1600'] | None = None):
    """按资源 ID 和可选长边返回 WebP 预览，资源不可用时返回 404。"""
    from ..chat.image_assets import asset_thumbnail
    try:
        data = asset_thumbnail(asset_id, size=int(size) if size else None)
        return Response(data, media_type="image/webp", headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})
    except (ValueError, OSError) as exc:
        raise HTTPException(status_code=404, detail="生成图片预览不可用") from exc


@router.get("/chat/messages/{message_id}/artifacts")
def chat_message_artifacts(message_id: int) -> dict[str, Any]:
    try:
        return message_artifacts(message_id)
    except ValueError as exc:
        raise HTTPException(status_code=409 if isinstance(exc, ArtifactConflict) else 404, detail=str(exc)) from exc


@router.get("/chat/messages/{message_id}/diagnostics")
def chat_message_diagnostics(message_id: int) -> dict[str, Any]:
    diagnostics = run_diagnostics(message_id)
    if diagnostics is None:
        raise HTTPException(status_code=404, detail="这条回答没有可导出的运行记录")
    return diagnostics


@router.post("/chat/messages/{message_id}/save-to-library")
def chat_message_save(message_id: int, payload: SaveArtifactIn) -> dict[str, Any]:
    try:
        return save_artifact(message_id, payload)
    except ValueError as exc:
        code = 409 if isinstance(exc, ArtifactConflict) else 404 if str(exc) == "消息不存在" else 422
        raise HTTPException(status_code=code, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=503, detail="本地文件保存失败，请检查磁盘空间后重试") from exc


@router.post("/chat/context/preview")
def chat_context_preview(payload: ContextPreviewIn) -> ContextPreview:
    """比较指定对话启用压缩前后的历史，找不到对话时返回 404。"""
    require_conversation(payload.conversation_id)
    return preview_context(payload)


@router.get("/chat/messages")
def list_chat_messages(
    conversation_id: int | None = None,
    limit: Annotated[int | None, Query(ge=1, le=200)] = None,
    before_id: Annotated[int | None, Query(ge=1)] = None,
    around_id: Annotated[int | None, Query(ge=1)] = None,
    paged: bool = False,
) -> list[dict[str, Any]] | dict[str, Any]:
    resolved_id = conversation_id or _default_conversation_id()
    require_conversation(resolved_id)
    if not paged and limit is None and before_id is None and around_id is None:
        with connect() as conn:
            rows = conn.execute(
                "SELECT * FROM chat_messages WHERE conversation_id = ? ORDER BY id ASC",
                (resolved_id,),
            ).fetchall()
        return with_generation_prompts(rows_to_dicts(rows), resolved_id)

    page_limit = limit or 40
    with connect() as conn:
        if around_id is not None and conn.execute(
            "SELECT 1 FROM chat_messages WHERE conversation_id = ? AND id = ?",
            (resolved_id, around_id),
        ).fetchone() is not None:
            older = conn.execute(
                "SELECT id FROM chat_messages WHERE conversation_id = ? AND id < ? ORDER BY id DESC LIMIT 10",
                (resolved_id, around_id),
            ).fetchall()
            start_id = int(older[-1]["id"]) if older else around_id
            page_rows = conn.execute(
                "SELECT * FROM chat_messages WHERE conversation_id = ? AND id >= ? ORDER BY id ASC",
                (resolved_id, start_id),
            ).fetchall()
            remaining_count = int(
                conn.execute(
                    "SELECT COUNT(*) FROM chat_messages WHERE conversation_id = ? AND id < ?",
                    (resolved_id, start_id),
                ).fetchone()[0]
            )
            has_more = remaining_count > 0
            next_before_id = start_id if has_more else None
        else:
            if before_id is not None:
                rows = conn.execute(
                    "SELECT * FROM chat_messages WHERE conversation_id = ? AND id < ? ORDER BY id DESC LIMIT ?",
                    (resolved_id, before_id, page_limit + 1),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM chat_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?",
                    (resolved_id, page_limit + 1),
                ).fetchall()
            has_more = len(rows) > page_limit
            page_rows = list(reversed(rows[:page_limit]))
            next_before_id = int(page_rows[0]["id"]) if (has_more and page_rows) else None
            remaining_count = (
                int(
                    conn.execute(
                        "SELECT COUNT(*) FROM chat_messages WHERE conversation_id = ? AND id < ?",
                        (resolved_id, next_before_id),
                    ).fetchone()[0]
                )
                if paged and has_more and next_before_id is not None
                else 0
            )
    messages = with_generation_prompts(rows_to_dicts(page_rows), resolved_id)
    if not paged:
        return messages
    return {
        "messages": messages,
        "has_more": has_more,
        "next_before_id": next_before_id,
        "remaining_count": remaining_count,
    }


@router.delete("/chat/messages/{message_id}/tail")
def rewind_chat_messages(message_id: int, conversation_id: int | None = None) -> dict[str, Any]:
    """Remove a user turn and everything after it before editing or regenerating."""
    resolved_id = conversation_id or _default_conversation_id()
    with _protect_image_mutation(resolved_id):
        return _rewind_chat_messages(message_id, resolved_id)


def _rewind_chat_messages(message_id: int, resolved_id: int) -> dict[str, Any]:
    require_conversation(resolved_id)
    if is_chat_running(resolved_id):
        raise HTTPException(status_code=409, detail="请先停止当前生成任务")

    with connect() as conn:
        message = conn.execute(
            "SELECT * FROM chat_messages WHERE id = ? AND conversation_id = ?",
            (message_id, resolved_id),
        ).fetchone()
        if message is None:
            raise HTTPException(status_code=404, detail="消息不存在")
        if message["role"] != "user":
            raise HTTPException(status_code=400, detail="只能从用户消息开始回退")
        removed = _delete_message_range(conn, resolved_id, message_id, None)
        conversation = conn.execute(
            "SELECT title FROM conversations WHERE id = ?", (resolved_id,)
        ).fetchone()
        previous_title = conversation["title"] if conversation else None
        generated_title = " ".join(message["content"].strip().split())[:28] or "新对话"
        next_title = "新对话" if conversation and conversation["title"] == generated_title else conversation["title"]
        conn.execute(
            """
            UPDATE conversations
            SET title = ?, context_cutoff_message_id = MIN(context_cutoff_message_id, ?),
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            """,
            (next_title, max(message_id - 1, 0), resolved_id),
        )

    end_active_task(resolved_id)
    clear_run_snapshot(resolved_id)
    reset_conversation_kernel_state(resolved_id)
    _refresh_conversation_summary(resolved_id)
    return {
        "rewound": True,
        "deleted": len(removed),
        "source_message": row_to_dict(message),
        "messages": removed,
        "previous_title": previous_title,
    }


@router.delete("/chat/messages/{message_id}/turn")
def delete_chat_turn(message_id: int, conversation_id: int | None = None) -> dict[str, Any]:
    """Delete one user question and the assistant replies before the next user message."""
    resolved_id = conversation_id or _default_conversation_id()
    with _protect_image_mutation(resolved_id):
        return _delete_chat_turn(message_id, resolved_id)


def _delete_chat_turn(message_id: int, resolved_id: int) -> dict[str, Any]:
    require_conversation(resolved_id)
    if is_chat_running(resolved_id):
        raise HTTPException(status_code=409, detail="请先停止当前生成任务")

    with connect() as conn:
        message = conn.execute(
            "SELECT * FROM chat_messages WHERE id = ? AND conversation_id = ?",
            (message_id, resolved_id),
        ).fetchone()
        if message is None:
            raise HTTPException(status_code=404, detail="消息不存在")
        if message["role"] != "user":
            raise HTTPException(status_code=400, detail="只能删除用户消息所在的一轮")
        nxt = conn.execute(
            """
            SELECT id FROM chat_messages
            WHERE conversation_id = ? AND id > ? AND role = 'user'
            ORDER BY id ASC LIMIT 1
            """,
            (resolved_id, message_id),
        ).fetchone()
        end_exclusive = nxt["id"] if nxt else None
        removed = _delete_message_range(conn, resolved_id, message_id, end_exclusive)
        if end_exclusive is None:
            conversation = conn.execute(
                "SELECT title FROM conversations WHERE id = ?", (resolved_id,)
            ).fetchone()
            generated_title = " ".join(message["content"].strip().split())[:28] or "新对话"
            next_title = "新对话" if conversation and conversation["title"] == generated_title else conversation["title"]
            conn.execute(
                """
                UPDATE conversations
                SET title = ?, context_cutoff_message_id = MIN(context_cutoff_message_id, ?),
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                """,
                (next_title, max(message_id - 1, 0), resolved_id),
            )

    if end_exclusive is None:
        end_active_task(resolved_id)
    clear_run_snapshot(resolved_id)
    reset_conversation_kernel_state(resolved_id)
    _refresh_conversation_summary(resolved_id)
    return {"deleted": len(removed), "messages": removed}


@router.post("/chat/messages/restore")
def restore_chat_messages(payload: RestoreChatMessagesIn) -> dict[str, Any]:
    """Write previously rewound text rows back by their original ids."""
    with _protect_image_mutation(payload.conversation_id):
        return _restore_chat_messages(payload)


def _restore_chat_messages(payload: RestoreChatMessagesIn) -> dict[str, Any]:
    require_conversation(payload.conversation_id)
    if is_chat_running(payload.conversation_id):
        raise HTTPException(status_code=409, detail="请先停止当前生成任务")
    ids = [item.id for item in payload.messages]
    if len(ids) != len(set(ids)):
        raise HTTPException(status_code=422, detail="消息 ID 不能重复")
    start = min(ids)
    from ..chat.image_assets import delete_images
    delete_images(payload.conversation_id, message_cutoff=start)
    try:
        with connect() as conn:
            conn.execute(
                "DELETE FROM chat_messages WHERE conversation_id = ? AND id >= ?",
                (payload.conversation_id, start),
            )
            existing_tasks = {
                row["id"]
                for row in conn.execute(
                    "SELECT id FROM conversation_tasks WHERE conversation_id = ?",
                    (payload.conversation_id,),
                ).fetchall()
            }
            for item in sorted(payload.messages, key=lambda message: message.id):
                created_at = item.created_at.strip() if item.created_at else None
                conn.execute(
                    """
                    INSERT INTO chat_messages
                        (id, conversation_id, task_id, role, content, payload_json, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))
                    """,
                    (
                        item.id,
                        payload.conversation_id,
                        item.task_id if item.task_id in existing_tasks else None,
                        item.role,
                        item.content,
                        json_dump({key: value for key, value in (item.payload or {}).items() if key not in {"image_proposal", "image_edit_source", "chat_image_request_id"}}),
                        created_at or None,
                    ),
                )
            if payload.previous_title is not None:
                title = payload.previous_title.strip()[:80] or "新对话"
                conn.execute(
                    "UPDATE conversations SET title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
                    (title, payload.conversation_id),
                )
    except sqlite3.IntegrityError as exc:
        raise HTTPException(status_code=409, detail="这些消息无法按原编号恢复") from exc
    clear_run_snapshot(payload.conversation_id)
    reset_conversation_kernel_state(payload.conversation_id)
    _refresh_conversation_summary(payload.conversation_id)
    return {"restored": len(payload.messages)}


def _delete_message_range(conn, conversation_id: int, start_id: int, end_exclusive: int | None) -> list[dict[str, Any]]:
    if end_exclusive is None:
        rows = conn.execute(
            "SELECT * FROM chat_messages WHERE conversation_id = ? AND id >= ? ORDER BY id ASC",
            (conversation_id, start_id),
        ).fetchall()
    else:
        rows = conn.execute(
            """
            SELECT * FROM chat_messages
            WHERE conversation_id = ? AND id >= ? AND id < ?
            ORDER BY id ASC
            """,
            (conversation_id, start_id, end_exclusive),
        ).fetchall()
    from ..chat.image_assets import delete_images
    delete_images(conversation_id, message_cutoff=start_id, message_before=end_exclusive)
    if end_exclusive is None:
        conn.execute(
            "DELETE FROM chat_messages WHERE conversation_id = ? AND id >= ?",
            (conversation_id, start_id),
        )
    else:
        conn.execute(
            "DELETE FROM chat_messages WHERE conversation_id = ? AND id >= ? AND id < ?",
            (conversation_id, start_id, end_exclusive),
        )
    return rows_to_dicts(rows)


def _ag_ui_message_content(payload: RunAgentInput) -> str:
    for message in reversed(payload.messages):
        if message.role != "user":
            continue
        if isinstance(message.content, str):
            return message.content.strip()
        text_parts = []
        for part in message.content:
            if getattr(part, "type", None) == "text":
                text_parts.append(getattr(part, "text", ""))
        return "\n".join(text_parts).strip()
    return ""


def _ag_ui_attachment_ids(payload: RunAgentInput) -> list[str]:
    forwarded = payload.forwarded_props or {}
    raw_ids = forwarded.get("attachmentIds", []) if isinstance(forwarded, dict) else []
    if not isinstance(raw_ids, list) or any(not isinstance(item, str) for item in raw_ids):
        raise HTTPException(status_code=422, detail="attachmentIds 必须是附件 ID 数组")
    return raw_ids[:8]


def _ag_ui_vision_attachment_ids(payload: RunAgentInput) -> list[str]:
    forwarded = payload.forwarded_props or {}
    raw_ids = forwarded.get("visionAttachmentIds", []) if isinstance(forwarded, dict) else []
    if not isinstance(raw_ids, list) or any(not isinstance(item, str) for item in raw_ids):
        raise HTTPException(status_code=422, detail="visionAttachmentIds 必须是附件 ID 数组")
    return raw_ids[:4]


def _ag_ui_web_search_fields(payload: RunAgentInput) -> dict[str, Any]:
    forwarded = payload.forwarded_props or {}
    if not isinstance(forwarded, dict):
        return {}
    mapping = {
        "webSearch": "web_search",
        "webSearchMode": "web_search_mode",
        "webSearchTopic": "web_search_topic",
        "webSearchStrategy": "web_search_strategy",
        "webSearchTimeRange": "web_search_time_range",
        "webSearchIncludeDomains": "web_search_include_domains",
        "webSearchSourcePreference": "web_search_source_preference",
        "webSearchProvider": "web_search_provider",
    }
    # Omitting a key must remain distinguishable from choosing false/auto/none.
    return {field: forwarded[key] for key, field in mapping.items() if key in forwarded}


@router.post("/ag-ui")
async def run_ag_ui(payload: dict[str, Any], request: Request) -> StreamingResponse:
    """AG-UI standard HTTP/SSE endpoint."""
    timing = FirstTokenTiming()
    try:
        ag_ui_input = RunAgentInput.model_validate(payload)
    except ValidationError as exc:
        raise HTTPException(status_code=422, detail=exc.errors(include_url=False)) from exc
    try:
        conversation_id = int(ag_ui_input.thread_id)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="threadId 必须是本地对话 ID") from exc
    content = _ag_ui_message_content(ag_ui_input)
    if not content:
        raise HTTPException(status_code=422, detail="messages 中缺少用户文本消息")
    forwarded = ag_ui_input.forwarded_props or {}
    model_selection = {}
    if isinstance(forwarded, dict) and "skillId" in forwarded:
        model_selection["skill_id"] = forwarded["skillId"]
    if isinstance(forwarded, dict) and "modelProfileId" in forwarded:
        selected = forwarded["modelProfileId"]
        if selected is not None and (not isinstance(selected, str) or not selected.strip() or len(selected) > 120):
            raise HTTPException(status_code=422, detail="modelProfileId 必须是模型档案 ID 或 null")
        model_selection["model_profile_id"] = selected
    try:
        chat_input = ChatMessageIn(
            content=content,
            conversation_id=conversation_id,
            attachment_ids=_ag_ui_attachment_ids(ag_ui_input),
            retry_assistant_message_id=forwarded.get("retryAssistantMessageId") if isinstance(forwarded, dict) else None,
            vision_attachment_ids=_ag_ui_vision_attachment_ids(ag_ui_input),
            context_options=forwarded.get("contextOptions") if isinstance(forwarded, dict) else None,
            **_ag_ui_web_search_fields(ag_ui_input),
            **model_selection,
        )
    except ValidationError as exc:
        raise HTTPException(status_code=422, detail=exc.errors(include_url=False)) from exc
    # 新建的执行任务会继承请求上下文，响应迭代器在返回后独立运行。
    token = current_timing.set(timing)
    try:
        return await stream_chat_response(
            chat_input,
            ag_ui_input=ag_ui_input,
            accept=request.headers.get("accept"),
            allow_chatgpt_subscription=True,
        )
    finally:
        current_timing.reset(token)


@router.post("/agent/tasks/current/cancel")
async def cancel_current_agent_task(conversation_id: int | None = None) -> dict[str, Any]:
    return await execution.cancel_current_agent_task(conversation_id)


@router.get("/agent/runs/current")
def current_durable_agent_run(conversation_id: int | None = None) -> dict[str, Any]:
    return execution.current_durable_agent_run(conversation_id)


@router.post("/agent/runs/{run_id}/cancel")
def cancel_durable_agent_run(run_id: str) -> dict[str, Any]:
    return execution.cancel_durable_agent_run(run_id)


@router.get("/agent/runs/{run_id}/events")
async def stream_agent_run_events(run_id: str, request: Request, after_seq: int = 0) -> StreamingResponse:
    resolved_after_seq = max(0, after_seq)
    if resolved_after_seq == 0:
        last_event_id = (request.headers.get("last-event-id") or "").strip()
        if last_event_id.isdigit():
            resolved_after_seq = int(last_event_id)
    return execution.stream_run_events(
        run_id,
        after_seq=resolved_after_seq,
        accept=request.headers.get("accept"),
    )


@router.post("/chat-assets/{asset_id}/edits")
async def generated_image_edit(asset_id: str, payload: ImageEditIn):
    try:
        return await edit_generated_image(asset_id, payload)
    except ImageSelectionConflict as exc:
        raise HTTPException(status_code=409, detail=exc.detail()) from exc
    except ModelProviderError as exc:
        code = 429 if exc.code == "rate_limited" else 409 if exc.code in {"image_operation_conflict", "image_generation_uncertain"} else 502
        raise HTTPException(status_code=code, detail=str(exc)) from exc
    except SecretStoreUnavailable as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

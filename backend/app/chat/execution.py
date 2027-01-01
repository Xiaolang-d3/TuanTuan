from __future__ import annotations

import asyncio
import contextvars
import json
import logging
import re
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from uuid import uuid4
from ag_ui.core import RunAgentInput
from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from ..agent import get_agent_runtime
from .conversations import get_conversation
from .contracts import ChatMessageIn
from ..workspace import current_user_id, resolve_db_path
from .conversations import (
    end_active_task,
    reset_conversation_kernel_state,
)
from ..db import connect, json_dump
from ..config import get_settings
from ..domain import AgentRunResult, AgentRunSnapshot, ToolError, ToolEvent
from ..agent.snapshots import clear_run_snapshot
from ..agent.run_store import AgentRunStore, RunClaimConflict
from ..agent.runtime import AgentRuntime
from ..agent.model_binding import internal_model_selection, is_bound_selection, is_legacy_selection
from ..agent.kernels.base import KernelRuntime, KernelUnavailable, normalize_kernel, resolve_kernel_runtime, validate_kernel_selection
from ..agent.kernels.builtin import BuiltinKernelRuntime
from ..models import ModelProviderError
from ..observability.first_token import current_timing, measure_stage
from ..observability.model_context import public_model_selection
from ..platform_ops import PlatformQuotaExceeded
from ..secret_store import SecretStoreUnavailable
from ..search_options import WebSearchOptions, legacy_web_search_mode, normalize_web_search_options
from ..research.search import validate_search_options
from ..research.web import WebResearchError
from .ag_ui import event_stream
from .image_assets import (
    build_direct_image_recovery_result,
    classify_image_request,
    legacy_image_checkpoint_missing,
    read_interrupted_direct_image_operation,
    split_mixed_image_request,
)
from .chat_image_edit import chat_edit_source, explicit_image_edit
from .image_followup import is_image_repeat, resolve_image_followup
from .image_skill import IMAGE_SKILL_ID, prepare_image_skill, run_image_skill
from .run_event_log import append_run_events, has_run_events, has_text_before, prune_run_events, read_run_events
from .run_messages import RunMessages, load_retry_user, persist_run_result, prepare_run_messages
from .run_recovery import (
    RunRecovery, can_backfill_assistant_message, load_builtin_parent_snapshot, load_run_recovery, resolve_run_resume,
)
from .service import attachment_context, default_conversation_id as _default_conversation_id, fail_image_proposal
from .studio_generate import record_chat_submission_failure, resume_chat_proposal, submission_error_message, submit_chat_proposal

log = logging.getLogger(__name__)
_IMAGE_PROPOSAL_ROUTE = "image_proposal"
_PPT_CREATION_REQUEST = re.compile(
    r"^\s*(?:请(?:你)?\s*)?(?:帮我|给我|能不能|可以)?\s*"
    r"(?:(?:用|根据|基于|把|将)[^。！？；\n]{1,80}?)?"
    r"(?:做|制作|生成|创建|准备|整理成|create\b|make\b|generate\b)"
    r"[^。！？；\n]{0,160}?(?:(?<![a-z0-9])pptx?(?![a-z0-9])|PowerPoint|演示文稿|幻灯片|slide deck)"
    r"(?!\s*(?:的(?:方法|教程)|需要什么|怎么|能不能|封面图|配图|海报|图片|大纲|提纲))",
    re.IGNORECASE,
)
_active_chat_runs: dict[tuple[int, int], asyncio.Task[None]] = {}
_active_run_hubs: dict[tuple[int, str], "_RunEventHub"] = {}
_FINISHED_HUB_TTL_SECONDS = 60.0
_MAX_FINISHED_HUBS = 32
_MAX_HUB_EVENTS = 2000
_MAX_HUB_CHARS = 512_000
_TERMINAL_STREAM_EVENTS = frozenset({"completed", "cancelled", "error", "result_persist_failed"})


class RunEventBufferEvicted(Exception):
    """事件缓存超过上限并发生滚动淘汰，需通过数据库重新同步。"""


@dataclass
class _RunEventHub:
    """将后台执行事件与单条 HTTP SSE 连接解耦，支持断线后按序号重放并续接实时流。"""

    run_id: str
    conversation_id: int
    ag_ui_input: RunAgentInput
    db_path: Path | None = None
    events: list[tuple[int, tuple[str, dict[str, Any]]]] = field(default_factory=list)
    _subscribers: set[asyncio.Queue[Any]] = field(default_factory=set)
    _seq: int = 0
    min_seq: int = 1
    evicted: bool = False
    _buffered_chars: int = 0
    done: bool = False
    finished_at: float | None = None
    first_text_seq: int | None = None
    _pending_persist: list[tuple[int, str, dict[str, Any]]] = field(default_factory=list)
    _persist_task: asyncio.Task[None] | None = None
    _last_persist_at: float = field(default_factory=time.monotonic)

    @staticmethod
    def _event_chars(item: tuple[str, dict[str, Any]]) -> int:
        if item[0] in {"text_delta", "reasoning_delta"}:
            return len(str(item[1].get("delta", "")))
        return 0

    async def _drain_persist(self) -> None:
        if self.db_path is None:
            self._pending_persist.clear()
            return
        while self._pending_persist:
            batch = self._pending_persist[:]
            self._pending_persist.clear()
            self._last_persist_at = time.monotonic()
            try:
                await asyncio.to_thread(append_run_events, self.db_path, self.run_id, batch)
            except Exception:
                log.warning("Failed to persist run events for %s", self.run_id, exc_info=True)

    def _schedule_persist(self) -> None:
        if self.db_path is None or not self._pending_persist:
            return
        if self._persist_task is not None and not self._persist_task.done():
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._persist_task = loop.create_task(self._drain_persist())

    async def flush_persisted(self, *, prune: bool = False) -> None:
        if self.db_path is None:
            self._pending_persist.clear()
            return
        if self._persist_task is not None and not self._persist_task.done():
            await self._persist_task
        await self._drain_persist()
        if prune:
            try:
                await asyncio.to_thread(prune_run_events, self.db_path)
            except Exception:
                log.warning("Failed to prune run events after %s", self.run_id, exc_info=True)

    def put_nowait(self, item: tuple[str, dict[str, Any]] | None) -> None:
        if item is None:
            self.done = True
            self.finished_at = time.monotonic()
            for sub in list(self._subscribers):
                sub.put_nowait(None)
            _prune_run_hubs()
            self._schedule_persist()
            return
        self._seq += 1
        if self.first_text_seq is None and item[0] in {"text_delta", "text_reset"}:
            self.first_text_seq = self._seq
        entry = (self._seq, item)
        self.events.append(entry)
        self._buffered_chars += self._event_chars(item)
        while len(self.events) > 1 and (len(self.events) > _MAX_HUB_EVENTS or self._buffered_chars > _MAX_HUB_CHARS):
            _, removed_item = self.events.pop(0)
            self._buffered_chars = max(0, self._buffered_chars - self._event_chars(removed_item))
            self.evicted = True
            self.min_seq = self.events[0][0]
        if self.db_path is not None:
            self._pending_persist.append((self._seq, item[0], item[1]))
            if (
                item[0] not in {"text_delta", "reasoning_delta"}
                or len(self._pending_persist) >= 32
                or (time.monotonic() - self._last_persist_at) >= 0.25
            ):
                self._schedule_persist()
        for sub in list(self._subscribers):
            sub.put_nowait(entry)

    async def put(self, item: tuple[str, dict[str, Any]] | None) -> None:
        self.put_nowait(item)

    def subscribe(self, after_seq: int = 0) -> asyncio.Queue[Any]:
        if self.evicted and after_seq + 1 < self.min_seq:
            raise RunEventBufferEvicted()
        sub: asyncio.Queue[Any] = asyncio.Queue()
        for entry in self.events:
            if entry[0] > after_seq:
                sub.put_nowait(entry)
        if self.done:
            sub.put_nowait(None)
        else:
            self._subscribers.add(sub)
        return sub

    def unsubscribe(self, sub: asyncio.Queue[Any]) -> None:
        self._subscribers.discard(sub)


def _prune_run_hubs() -> None:
    now = time.monotonic()
    finished = [
        (key, hub.finished_at or 0.0)
        for key, hub in _active_run_hubs.items()
        if hub.done
    ]
    for key, finished_at in finished:
        if now - finished_at > _FINISHED_HUB_TTL_SECONDS:
            _active_run_hubs.pop(key, None)
    remaining = sorted(
        ((key, hub.finished_at or 0.0) for key, hub in _active_run_hubs.items() if hub.done),
        key=lambda item: item[1],
    )
    while len(remaining) > _MAX_FINISHED_HUBS:
        key, _ = remaining.pop(0)
        _active_run_hubs.pop(key, None)


def require_conversation(conversation_id: int) -> dict[str, Any]:
    conversation = get_conversation(conversation_id)
    if conversation is None:
        raise HTTPException(status_code=404, detail="对话不存在")
    return conversation


def _chat_run_key(conversation_id: int) -> tuple[int, int]:
    return (current_user_id() or 0, conversation_id)


async def cancel_current_agent_task(conversation_id: int | None = None) -> dict[str, Any]:
    resolved_id = conversation_id or _default_conversation_id()
    require_conversation(resolved_id)
    cancelled = False
    if AgentRunStore().request_cancel_for_conversation(resolved_id):
        cancelled = True
    active_task = _active_chat_runs.get(_chat_run_key(resolved_id))
    if active_task is not None and not active_task.done():
        active_task.cancel()
        cancelled = True
    with connect() as conn:
        rows = conn.execute(
            "SELECT id, payload_json FROM chat_messages WHERE role = 'assistant' AND conversation_id = ? ORDER BY id DESC",
            (resolved_id,),
        ).fetchall()
        for row in rows:
            payload = json.loads(row["payload_json"] or "{}")
            agent = payload.get("agent")
            if not agent or agent.get("status") not in {"waiting_user", "failed"}:
                continue
            agent["status"] = "cancelled"
            agent["error"] = None
            payload["agent"] = agent
            conn.execute(
                "UPDATE chat_messages SET payload_json = ? WHERE id = ?",
                (json_dump(payload), row["id"]),
            )
            cancelled = True
            break

    end_active_task(resolved_id)
    clear_run_snapshot(resolved_id)
    reset_conversation_kernel_state(resolved_id)
    return {"cancelled": cancelled}


def _has_pending_image_proposal(run: dict[str, Any]) -> bool:
    if not run.get("user_message_id") or run.get("conversation_id") is None:
        return False
    with connect() as conn:
        return conn.execute(
            "SELECT 1 FROM chat_image_proposals p JOIN chat_messages m ON m.id=p.user_message_id "
            "WHERE m.id=? AND m.conversation_id=? AND m.role='user' AND p.assistant_message_id IS NULL",
            (run["user_message_id"], run["conversation_id"]),
        ).fetchone() is not None


def _durable_run_payload(run: dict[str, Any]) -> dict[str, Any]:
    run_id = str(run["run_id"])
    tool_executions = [
        {
            "tool_call_id": item.get("tool_call_id"),
            "tool_name": item.get("tool_name"),
            "risk": item.get("risk"),
            "status": item.get("status"),
            "attempt_count": item.get("attempt_count"),
            "created_at": item.get("created_at"),
            "updated_at": item.get("updated_at"),
            "completed_at": item.get("completed_at"),
        }
        for item in AgentRunStore().list_tool_executions(run_id)
    ]
    resumable = can_backfill_assistant_message(run)
    if run.get("status") == "interrupted" and not run.get("cancel_requested"):
        resumable = run.get("checkpoint") is not None
        conversation_id = run.get("conversation_id")
        builtin_reply = run.get("kernel") == "tuantuan" and run.get("parent_run_id") is not None
        if not resumable and builtin_reply and conversation_id is not None:
            resumable = load_builtin_parent_snapshot(AgentRunStore(), run, int(conversation_id)) is not None
        if not resumable and not builtin_reply and conversation_id is not None and run.get("user_message_id"):
            selection = run.get("model_selection") or {}
            resumable = (
                run.get("route_kind") == "image_skill"
                or _has_pending_image_proposal(run)
                or selection.get("image_intent") in {"direct", "mixed"}
            )
            if not resumable:
                operation = read_interrupted_direct_image_operation(run, int(conversation_id))
                resumable = operation is not None and operation.status in {"done", "pending"}
    return {
        "run_id": run_id,
        "conversation_id": run.get("conversation_id"),
        "task_id": run.get("task_id"),
        "user_message_id": run.get("user_message_id"),
        "status": run.get("status"),
        "route_kind": run.get("route_kind"),
        "round_number": run.get("round_number"),
        "model_selection": public_model_selection(run.get("model_selection")),
        "stop_reason": run.get("stop_reason"),
        "cancel_requested": bool(run.get("cancel_requested")),
        **({"partial_content": run["partial_content"]} if run.get("partial_content") else {}),
        "can_resume": resumable,
        **({"progress": run["progress"]} if run.get("progress") else {}),
        "parent_run_id": run.get("parent_run_id"),
        "resumed_by_run_id": run.get("resumed_by_run_id"),
        "steps": AgentRunStore().list_steps(run_id),
        "tool_executions": tool_executions,
        "created_at": run.get("created_at"),
        "updated_at": run.get("updated_at"),
        "completed_at": run.get("completed_at"),
        "web_search_options": run["web_search_options"].model_dump() if run.get("web_search_options") is not None else None,
    }


def current_durable_agent_run(conversation_id: int | None = None) -> dict[str, Any]:
    resolved_id = conversation_id or _default_conversation_id()
    require_conversation(resolved_id)
    run = AgentRunStore().latest_for_conversation(resolved_id)
    return {"run": _durable_run_payload(run) if run is not None else None}


def cancel_durable_agent_run(run_id: str) -> dict[str, Any]:
    store = AgentRunStore()
    run = store.get_run(run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="Agent run 不存在")
    if run.get("conversation_id") is not None:
        require_conversation(int(run["conversation_id"]))
    cancelled = store.request_cancel(run_id)
    hub = _active_run_hubs.get((current_user_id() or 0, run_id))
    if hub is not None and not hub.done:
        active_task = _active_chat_runs.get(_chat_run_key(hub.conversation_id))
        if active_task is not None and not active_task.done():
            active_task.get_loop().call_soon_threadsafe(active_task.cancel)
            cancelled = True
    refreshed = store.get_run(run_id)
    return {
        "cancelled": cancelled,
        "run": _durable_run_payload(refreshed),
    }


def require_configured_runtime(profile_id: str | None = None, *, selection: dict[str, Any] | None = None,
                               user_content: str | None = None, has_image_input: bool = False,
                               allow_chatgpt_subscription: bool = False):
    """Ensure model is configured before AG-UI streaming starts.

    Missing API key must surface as HTTP 400 (not an in-stream 200 failure or 500).
    """
    try:
        return get_agent_runtime(profile_id, selection=selection, user_content=user_content,
                                 has_image_input=has_image_input, allow_chatgpt_subscription=allow_chatgpt_subscription)
    except SecretStoreUnavailable as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except ValueError as exc:
        detail = str(exc)
        if "必须先配置模型服务 API Key" in detail or "API Key" in detail:
            raise HTTPException(status_code=400, detail="必须先配置模型服务 API Key") from exc
        raise HTTPException(status_code=400, detail=detail) from exc


@dataclass(frozen=True)
class _RunContext:
    run_id: str
    conversation_id: int
    conversation_kernel: str
    run_store: AgentRunStore
    recovery: RunRecovery
    messages: RunMessages
    kernel_runtime: KernelRuntime | None
    model_selection: dict[str, Any]
    resume_snapshot: AgentRunSnapshot | None
    dsh_waiting: bool
    routing_content: str
    search_options: WebSearchOptions
    skill_binding: dict[str, Any] | None
    local_result: AgentRunResult | None
    image_skill_request: dict[str, Any] | None = None


def _validate_run_search(
    options: WebSearchOptions, payload: ChatMessageIn, *, is_new_run: bool,
) -> WebSearchOptions:
    search_provider = get_settings().resolved_web_search_provider
    try:
        if options.enabled:
            validate_search_options(options, search_provider)
            if is_new_run and payload.web_search_provider is not None:
                validate_search_options(
                    normalize_web_search_options(base=options, provider=payload.web_search_provider),
                    search_provider,
                )
    except WebResearchError as exc:
        raise HTTPException(status_code=409 if exc.code == "web_search_provider_changed" else 422, detail=str(exc)) from exc
    if options.provider is None:
        return normalize_web_search_options(base=options, provider=search_provider)
    return options


def _resolve_skill_binding(
    payload: ChatMessageIn,
    recovery: RunRecovery,
    resume_snapshot: AgentRunSnapshot | None,
    dsh_waiting: bool,
) -> dict[str, Any] | None:
    cached_execution = recovery.cached_execution
    recovered_user_message = recovery.recovered_user_message
    skill_binding = None
    request = payload.content
    if resume_snapshot is None and current_user_id() is not None:
        # 只为技能识别跳过开头的取材约束，后续仍把完整请求传给运行时。
        from ..agent.capability_resolver import forbids_public_web

        first_clause, *remainder = re.split(r"[，,。；;\n]", request, maxsplit=1)
        if remainder and forbids_public_web(first_clause):
            request = remainder[0]
    if cached_execution is not None:
        skill_binding = (cached_execution["user_message"].get("payload") or {}).get("skill_binding")
    elif recovered_user_message is not None:
        skill_binding = (recovered_user_message.get("payload") or {}).get("skill_binding")
    elif resume_snapshot is not None and (dsh_waiting or "skill_id" not in payload.model_fields_set or (
        resume_snapshot.skill_binding is not None and (payload.skill_id == resume_snapshot.skill_binding.get("id")
        or (payload.skill_id is None and resume_snapshot.skill_binding.get("auto_selected")))
    )):
        skill_binding = resume_snapshot.skill_binding
    elif (resume_snapshot is not None and resume_snapshot.pending_search_queries
          and (payload.skill_id or resume_snapshot.skill_binding)):
        # 更换技能会丢弃等待快照，不能把确认回复交给新任务执行。
        raise HTTPException(409, "请先处理联网确认或结束当前任务，再切换技能。")
    elif payload.skill_id or (resume_snapshot is None and current_user_id() is not None
                              and _PPT_CREATION_REQUEST.match(request)):
        from ..extensions.contracts import ExtensionContext
        from ..extensions.skills import SkillService
        from ..extensions.repository import ExtensionNotFound, ExtensionUnavailable
        from ..presentations.quick_service import uses_composer

        if payload.skill_id is None and not uses_composer():
            return None
        try:
            skill_binding = SkillService().binding(payload.skill_id or "ppt-master", ExtensionContext.current())
            if payload.skill_id is None:
                skill_binding["auto_selected"] = True
        except (ExtensionNotFound, ExtensionUnavailable) as exc:
            if payload.skill_id:
                raise HTTPException(409, str(exc)) from None
    return skill_binding


def _prepare_run(payload: ChatMessageIn, run_id: str, allow_chatgpt_subscription: bool) -> _RunContext:
    conversation_id = payload.conversation_id or _default_conversation_id()
    conversation = require_conversation(conversation_id)
    conversation_kernel = normalize_kernel(conversation.get("kernel"))
    active = _active_chat_runs.get(_chat_run_key(conversation_id))
    if active is not None and not active.done():
        raise HTTPException(status_code=409, detail="当前对话已有正在执行的任务")

    run_store = AgentRunStore()
    recovery = load_run_recovery(run_store, run_id, conversation_id)
    cached_execution = recovery.cached_execution
    persisted_run = recovery.persisted_run
    if cached_execution is None and not recovery.recovering_terminal_result:
        try:
            validate_kernel_selection(conversation_kernel)
        except KernelUnavailable as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
    resume = resolve_run_resume(payload, conversation_id, conversation_kernel, run_store, recovery)
    resume_snapshot = resume.snapshot
    search_options = resume.search_options
    routing_content = resume.routing_content
    effective_content = payload.content
    image_proposal = None
    proposal_only = False
    local_notice = ''
    prepared_attachments = None
    pending_proposal = False
    legacy_operation = None
    recovered_user = recovery.recovered_user_message
    has_attachments = bool(payload.attachment_ids or payload.vision_attachment_ids)
    if recovered_user is not None and persisted_run["status"] == "interrupted":
        has_attachments = bool((recovered_user.get("payload") or {}).get("attachments"))
        if conversation_kernel == "tuantuan":
            routing_content = "" if has_attachments else recovered_user["content"]
        proposal_only = persisted_run.get("route_kind") == _IMAGE_PROPOSAL_ROUTE
        pending_proposal = _has_pending_image_proposal(persisted_run)
        if proposal_only and not pending_proposal:
            raise HTTPException(status_code=409, detail="原图片建议已经不可用")
        if pending_proposal:
            # 重连只恢复已保存的文本部分，图片描述仍由原消息持有。
            routing_content = persisted_run["user_content"]
        else:
            legacy_operation = read_interrupted_direct_image_operation(persisted_run, conversation_id)
            if legacy_operation is None and legacy_image_checkpoint_missing(persisted_run):
                raise HTTPException(status_code=409, detail="运行缺少可恢复的记录，请重新发送请求。")
        marked_image = (persisted_run.get("model_selection") or {}).get("image_intent") in {"direct", "mixed"}
        saved_edit = pending_proposal and proposal_only and (recovered_user.get('payload') or {}).get('image_edit_source')
        if (legacy_operation is not None or pending_proposal or marked_image) and ((has_attachments and not saved_edit) or conversation_kernel != "tuantuan"):
            raise HTTPException(status_code=409, detail="当前对话无法恢复这次图片任务")
        if (legacy_operation is not None or pending_proposal) and persisted_run.get("cancel_requested"):
            raise HTTPException(status_code=409, detail="本次任务已取消")
    retry_user = None
    if payload.retry_assistant_message_id is not None and persisted_run is None:
        if conversation_kernel != "tuantuan" or resume_snapshot is not None or resume.abandon_snapshot:
            raise HTTPException(409, "当前对话状态已变更，无法重试")
        retry_user = load_retry_user(run_store, conversation_id, payload)
    fresh_builtin = persisted_run is None and retry_user is None and resume_snapshot is None and conversation_kernel == 'tuantuan'
    image_skill_selected = persisted_run is None and retry_user is None and conversation_kernel == 'tuantuan' and payload.skill_id == IMAGE_SKILL_ID
    image_skill_request = None
    if recovered_user is not None and persisted_run.get('route_kind') == 'image_skill':
        image_skill_request = (recovered_user.get('payload') or {}).get('image_skill_request')
        if not image_skill_request and not recovery.recovering_terminal_result:
            raise HTTPException(status_code=409, detail="原生图请求不可用，无法恢复本次执行")
    image_skill_binding = None
    if image_skill_selected:
        image_skill_binding = _resolve_skill_binding(payload, recovery, resume_snapshot, resume.dsh_waiting)
        prepared_attachments = attachment_context(conversation_id, payload.attachment_ids, payload.vision_attachment_ids)
        # 续图请求本身没有画面描述，先沿用上一张图的要求；找不到可沿用的要求时不能把原句当作画面描述提交。
        skill_content = resolve_image_followup(payload.content, conversation_id, image_skill=True)
        if skill_content is None:
            local_notice = '上一次图片任务仍在进行或结果尚未确认，请先检查原任务；系统不会自动重新生成。'
        elif skill_content == payload.content and is_image_repeat(payload.content):
            local_notice = '对话里没有可沿用的上一张图片要求，请描述要生成的画面。'
        else:
            effective_content = skill_content
            image_skill_request, local_notice = prepare_image_skill(conversation_id, skill_content, prepared_attachments[1])
    if fresh_builtin and not image_skill_selected and explicit_image_edit(payload.content):
        if has_attachments:
            prepared_attachments = attachment_context(conversation_id, payload.attachment_ids, payload.vision_attachment_ids)
        source, local_notice = chat_edit_source(conversation_id, prepared_attachments[1] if prepared_attachments else [], payload.content)
        if source is not None:
            if len(payload.content.strip()) > 8000:
                raise HTTPException(status_code=422, detail='图片编辑要求不能超过 8000 字')
            image_proposal = {'request_id': str(uuid4()), 'prompt': payload.content.strip(), 'image_edit_source': source}
            proposal_only = True
    if fresh_builtin and not image_skill_selected and not has_attachments and not proposal_only and not local_notice:
        suggestion = resolve_image_followup(payload.content, conversation_id)
        if suggestion is None:
            local_notice = '上一次图片任务仍在进行或结果尚未确认，请先检查原任务；系统不会自动重新生成。'
        suggestion = (suggestion or "").strip()
        intent = classify_image_request(suggestion)
        if intent == "mixed":
            mixed = split_mixed_image_request(suggestion)
            if mixed is not None and len(mixed[1]) <= 8000:
                effective_content, prompt, _ = mixed
                routing_content = effective_content
                image_proposal = {"request_id": str(uuid4()), "prompt": prompt}
        elif intent == "direct" and len(suggestion) <= 8000:
            image_proposal = {"request_id": str(uuid4()), "prompt": suggestion}
            proposal_only = True

    uses_runtime = (cached_execution is None and not recovery.recovering_terminal_result
                    and not proposal_only and not local_notice and legacy_operation is None and image_skill_request is None)
    if uses_runtime:
        search_options = _validate_run_search(search_options, payload, is_new_run=persisted_run is None)

    runtime = None
    skill_binding = _resolve_skill_binding(payload, recovery, resume_snapshot, resume.dsh_waiting) if uses_runtime else image_skill_binding
    if (not resume.dsh_waiting and resume_snapshot is not None and "skill_id" in payload.model_fields_set
            and skill_binding != resume_snapshot.skill_binding and (persisted_run is None or conversation_kernel == "dsh")):
        resume_snapshot = None
    if prepared_attachments is None and uses_runtime and recovered_user is None and payload.vision_attachment_ids:
        prepared_attachments = attachment_context(conversation_id, payload.attachment_ids, payload.vision_attachment_ids)
    model_selection: dict[str, Any] = {}
    if recovery.recovering_terminal_result or legacy_operation is not None:
        model_selection = internal_model_selection(persisted_run.get("model_selection"))
    elif uses_runtime:
        persisted_selection = persisted_run.get("model_selection") if persisted_run is not None else None
        if persisted_run is not None and persisted_run.get("status") == "interrupted":
            historical_selection = persisted_selection
        elif resume_snapshot is not None:
            historical_selection = resume_snapshot.model_selection
        else:
            historical_selection = None
        if historical_selection is not None and not is_bound_selection(historical_selection) and not is_legacy_selection(historical_selection):
            raise HTTPException(status_code=409, detail="运行的模型绑定信息不完整，无法恢复")
        parallel_attachments = (
            prepared_attachments is None
            and recovered_user is None
            and bool(payload.attachment_ids)
            and not payload.vision_attachment_ids
        )
        bound_selection = is_bound_selection(historical_selection)
        profile_id = None if bound_selection else (
            getattr(payload, "model_profile_id", None)
            if "model_profile_id" in payload.model_fields_set
            else conversation.get("model_profile_id")
        )
        has_image_input = bool(
            not bound_selection and historical_selection is None and conversation_kernel == "tuantuan"
            and prepared_attachments and prepared_attachments[2]
        )
        resolve_runtime = (
            (lambda: require_configured_runtime(selection=historical_selection, allow_chatgpt_subscription=allow_chatgpt_subscription))
            if bound_selection
            else (lambda: require_configured_runtime(
                profile_id,
                user_content=None if historical_selection is not None else "",
                has_image_input=has_image_input,
                allow_chatgpt_subscription=allow_chatgpt_subscription,
            ))
        )
        if parallel_attachments:
            with ThreadPoolExecutor(max_workers=2) as pool:
                att_future = pool.submit(
                    contextvars.copy_context().run,
                    attachment_context, conversation_id, payload.attachment_ids, payload.vision_attachment_ids,
                )
                runtime_future = pool.submit(contextvars.copy_context().run, resolve_runtime)
                prepared_attachments = att_future.result()
                runtime = runtime_future.result()
        else:
            runtime = resolve_runtime()
        if bound_selection:
            model_selection = internal_model_selection(historical_selection)
        else:
            if historical_selection is not None:
                model_selection = internal_model_selection(historical_selection)
            else:
                model_selection = internal_model_selection(getattr(runtime, "model_selection", None))
                if is_bound_selection(model_selection) and model_selection.get("selection_reason") not in {"image_intent", "text_intent", "vision_default", "vision_input"}:
                    model_selection["selection_reason"] = (
                        "explicit_profile" if "model_profile_id" in payload.model_fields_set and profile_id is not None
                        else "conversation_profile" if profile_id is not None else model_selection.get("selection_reason", "default_profile")
                    )
    if resume.abandon_snapshot:
        clear_run_snapshot(conversation_id)

    kernel_runtime = None
    if uses_runtime:
        try:
            kernel_runtime = resolve_kernel_runtime(conversation_kernel, runtime)
        except KernelUnavailable as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    messages = prepare_run_messages(
        payload, conversation_id, conversation_kernel, run_store, run_id, recovery,
        effective_content=effective_content, prepared_attachments=prepared_attachments, retry_user=retry_user,
        skill_binding=skill_binding, search_options=search_options, model_selection=model_selection,
        route_kind=("image_skill" if image_skill_request else _IMAGE_PROPOSAL_ROUTE if proposal_only
                    else "chat" if conversation_kernel == "tuantuan" else ""),
        image_proposal=image_proposal, image_skill_request=image_skill_request,
        search_snapshot=resume_snapshot if resume_snapshot and resume_snapshot.pending_search_queries else None,
        restore_history=uses_runtime and pending_proposal and persisted_run.get("checkpoint") is None,
    )
    local_result = None
    if legacy_operation is not None:
        local_result = build_direct_image_recovery_result(legacy_operation, run_id=run_id, model_selection=model_selection)
    elif proposal_only:
        # 图片请求由回复落库后的流程直接提交，正文留空，进度和结果由图片任务展示。
        local_result = AgentRunResult(content="", provider="local", platform="local", rounds=0)
    elif local_notice:
        local_result = AgentRunResult(
            content=local_notice,
            provider="local", platform="local", rounds=0,
        )
    if recovered_user is not None and (local_result is not None or (image_skill_request and not recovery.recovering_terminal_result)):
        if not run_store.claim_interrupted_run(run_id, conversation_id):
            raise HTTPException(status_code=409, detail="原图片任务的运行状态已变更，请重新查询")
    return _RunContext(
        run_id=run_id,
        conversation_id=conversation_id,
        conversation_kernel=conversation_kernel,
        run_store=run_store,
        recovery=recovery,
        messages=messages,
        kernel_runtime=kernel_runtime,
        model_selection=model_selection,
        resume_snapshot=resume_snapshot,
        dsh_waiting=resume.dsh_waiting,
        routing_content=routing_content,
        search_options=search_options,
        skill_binding=skill_binding,
        local_result=local_result,
        image_skill_request=image_skill_request,
    )


def _persist_run_result(
    context: _RunContext,
    result: AgentRunResult,
    *,
    already_finished: bool = False,
) -> dict[str, Any] | None:
    """保存并绑定助手消息；写入失败时返回 None，同一 run 之后可以补写。"""
    try:
        # 保留内核的原始结果，消息写入失败时同一 run 可以补写。
        if not context.recovery.recovering_terminal_result and not already_finished:
            result = context.run_store.finish(context.run_id, result) or result
        return persist_run_result(
            context.run_store, context.run_id, context.conversation_id, context.messages, result,
        )
    except Exception:
        log.exception("Failed to persist chat result for run %s", context.run_id)
        return None


async def _persist_run_result_async(
    context: _RunContext,
    result: AgentRunResult,
    *,
    already_finished: bool = False,
) -> dict[str, Any] | None:
    """在工作线程执行落库与摘要刷新，避免阻塞事件循环。"""
    return await asyncio.to_thread(
        _persist_run_result, context, result, already_finished=already_finished,
    )


def _publish_run_result_sync(
    context: _RunContext,
    queue: asyncio.Queue[tuple[str, dict[str, Any]] | None],
    result: AgentRunResult,
    event_name: str = "completed",
    *,
    already_finished: bool = False,
) -> None:
    completed = _persist_run_result(context, result, already_finished=already_finished)
    if completed is None:
        queue.put_nowait(("result_persist_failed", {}))
        return
    if context.image_skill_request is not None:
        if progress := (context.run_store.get_run(context.run_id) or {}).get('progress'):
            queue.put_nowait(('progress', progress))
    status = completed["assistant_message"]["payload"]["agent"]["status"]
    if status != result.status:
        event_name = "cancelled" if status == "cancelled" else "completed"
    queue.put_nowait((event_name, completed))


async def _publish_run_result(
    context: _RunContext,
    queue: asyncio.Queue[tuple[str, dict[str, Any]] | None],
    result: AgentRunResult,
    event_name: str = "completed",
    *,
    already_finished: bool = False,
) -> None:
    completed = await _persist_run_result_async(context, result, already_finished=already_finished)
    if completed is None:
        queue.put_nowait(("result_persist_failed", {}))
        return
    if context.image_skill_request is not None:
        if progress := (await asyncio.to_thread(context.run_store.get_run, context.run_id) or {}).get('progress'):
            queue.put_nowait(('progress', progress))
    status = completed["assistant_message"]["payload"]["agent"]["status"]
    if status != result.status:
        event_name = "cancelled" if status == "cancelled" else "completed"
    queue.put_nowait((event_name, completed))


async def _publish_completed(
    context: _RunContext,
    queue: asyncio.Queue[tuple[str, dict[str, Any]] | None],
    result: AgentRunResult,
    *,
    already_finished: bool = False,
) -> None:
    """回复落库后，对话里的图片请求直接提交到图片服务，再通知前端读取。"""
    completed = await _persist_run_result_async(context, result, already_finished=already_finished)
    if completed is None:
        await queue.put(("result_persist_failed", {}))
        return
    assistant = completed["assistant_message"]
    proposal = assistant["payload"].get("image_proposal")
    if proposal is not None and assistant["payload"]["agent"]["status"] == "done":
        try:
            await submit_chat_proposal(assistant["id"], proposal["request_id"])
        except (ValueError, SecretStoreUnavailable, PlatformQuotaExceeded) as exc:
            # 未配置图片模型、额度用完、工作台正忙等情况下把原因写回回复，用户修正后可重新生成。
            reason = submission_error_message(exc)
            if record_chat_submission_failure(assistant["id"], proposal["request_id"], reason):
                completed = {**completed, "assistant_message": fail_image_proposal(assistant, reason)}
    await queue.put(("cancelled" if assistant["payload"]["agent"]["status"] == "cancelled" else "completed", completed))


async def _execute_run(
    context: _RunContext,
    queue: asyncio.Queue[tuple[str, dict[str, Any]] | None],
    run_key: tuple[int, int],
) -> None:
    run_id, conversation_id = context.run_id, context.conversation_id
    run_store, messages = context.run_store, context.messages
    recovery = context.recovery
    model_selection = context.model_selection
    partial_content = ""
    streamed_events: dict[str, ToolEvent] = {}
    timing = current_timing.get()

    def publish_text(delta: str) -> None:
        nonlocal timing
        # 在正文入队时冻结快照，排除 SSE 消费者等待和后续工具轮次。
        if timing is not None and delta.strip():
            queue.put_nowait(("first_token_timing", timing.snapshot(run_id, has_text=True)))
            timing = None
        queue.put_nowait(("text_delta", {"delta": delta}))

    current_task = asyncio.current_task()
    try:
        run = run_store.get_run(run_id)
        await queue.put(("run_started", {
            "user_message": messages.user_message,
            "timing": {
                "run_id": run_id,
                "started_at": run.get("started_at") if run is not None else None,
            },
        }))
        if recovery.cached_execution is not None or recovery.recovering_terminal_result:
            cached = recovery.cached_execution
            result = cached["result"] if cached is not None else recovery.persisted_run["result"]
            await queue.put(("text_reset", {}))
            if result.content:
                publish_text(result.content)
            if cached is not None:
                completed = {"user_message": cached["user_message"], "assistant_message": cached["assistant_message"]}
            else:
                completed = await _persist_run_result_async(context, result)
                if completed is None:
                    await queue.put(("result_persist_failed", {}))
                    return
            assistant = completed["assistant_message"]
            proposal = assistant["payload"].get("image_proposal")
            if (result.status == "done" and proposal is not None
                    and not await resume_chat_proposal(assistant["id"], proposal["request_id"])):
                # 只有不存在任何任务、操作或删除记录时，才能确认这次请求未提交。
                reason = "原图片任务未提交，请重新发送生成请求。"
                if record_chat_submission_failure(assistant["id"], proposal["request_id"], reason):
                    completed = {**completed, "assistant_message": fail_image_proposal(assistant, reason)}
            if recovery.persisted_run.get('progress'):
                if progress := (run_store.get_run(run_id) or {}).get('progress'):
                    queue.put_nowait(('progress', progress))
            await queue.put(("completed", completed))
            return

        if context.local_result is not None:
            if context.local_result.content:
                publish_text(context.local_result.content)
            for event in context.local_result.events:
                await queue.put(("agent_event", {"event": event.model_dump(mode="json")}))
            await _publish_completed(context, queue, context.local_result)
            return

        if context.image_skill_request is not None:
            saved_progress = (recovery.persisted_run or {}).get('progress')
            if saved_progress:
                queue.put_nowait(('progress', saved_progress))

            async def emit_image_stage(event: ToolEvent, stage: str) -> None:
                streamed_events[event.tool_call_id] = event
                progress = run_store.record_image_progress(run_id, stage)
                if progress:
                    queue.put_nowait(('progress', progress))
                await queue.put(('agent_event', {'event': event.model_dump(mode='json')}))

            result = await run_image_skill(run_id, conversation_id, context.image_skill_request, emit_image_stage)
            progress = run_store.record_image_progress(run_id, 'delivering')
            if progress:
                queue.put_nowait(('progress', progress))
            publish_text(result.content)
            await _publish_run_result(context, queue, result)
            return

        kernel_runtime = context.kernel_runtime
        assert kernel_runtime is not None
        underlying_runtime = (
            kernel_runtime._runtime
            if isinstance(kernel_runtime, BuiltinKernelRuntime)
            else kernel_runtime
        )
        runtime_finished = False
        result = None
        if (context.resume_snapshot is not None and not context.resume_snapshot.pending_search_queries
                and (recovery.persisted_run is None or (context.conversation_kernel == "dsh" and not context.dsh_waiting))):
            run_store.link_waiting_resume(conversation_id, run_id)
        attachments = messages.user_message.get("payload", {}).get("attachments", [])
        local_evidence = [card for item in attachments for card in (item.get("evidence") or [])]
        document_targets = [
            {"source_kind": "attachment", "attachment_id": item["id"], "source_revision": item["source_revision"]}
            for item in attachments if item.get("source_revision")
        ]
        async for stream_event in kernel_runtime.run_stream(
            messages.agent_input,
            history=messages.history,
            conversation_id=conversation_id,
            task_id=messages.task_id,
            image_urls=messages.image_urls,
            routing_content=context.routing_content,
            web_search_mode=legacy_web_search_mode(context.search_options),
            web_search_options=context.search_options,
            resume=context.resume_snapshot,
            run_id=run_id,
            model_selection=model_selection,
            **({"excluded_memories": tuple(excluded)} if context.conversation_kernel == "tuantuan"
               and (excluded := messages.user_message.get("payload", {}).get("context_options", {}).get("excluded_memories")) else {}),
            **({"pause_memory": True} if context.conversation_kernel == "tuantuan"
               and messages.user_message.get("payload", {}).get("context_options", {}).get("pause_memory") else {}),
            **({"chat_owns_stream_stop": True,
                "expect_interrupted": (recovery.persisted_run or {}).get("status") == "interrupted"}
               if context.conversation_kernel == "tuantuan" else {}),
            **({"skill_binding": context.skill_binding} if context.skill_binding is not None else {}),
            **({"local_evidence": local_evidence} if local_evidence else {}),
            **({"document_targets": document_targets} if document_targets else {}),
        ):
            if stream_event.type == "text_delta":
                partial_content += stream_event.delta
                publish_text(stream_event.delta)
            elif stream_event.type == "reasoning_delta":
                if stream_event.delta:
                    await queue.put(("reasoning_delta", {"delta": stream_event.delta}))
            elif stream_event.type == "text_reset":
                partial_content = ""
                await queue.put(("text_reset", {}))
            elif stream_event.type == "agent_event" and stream_event.event is not None:
                streamed_events[stream_event.event.tool_call_id] = stream_event.event
                await queue.put(
                    ("agent_event", {"event": stream_event.event.model_dump(mode="json")})
                )
            elif stream_event.type in {"completed", "error", "cancelled"} or (
                context.conversation_kernel == "dsh" and stream_event.type == "waiting_user"
            ):
                result = stream_event.result
                if (
                    stream_event.type in {"completed", "error", "cancelled"}
                    and result is not None
                    and isinstance(underlying_runtime, AgentRuntime)
                    and getattr(underlying_runtime, "_run_store", None) is not None
                ):
                    runtime_finished = True
        if result is None:
            raise RuntimeError("Agent 流已结束，但没有返回结果")

        if result.status == "done":
            await _publish_completed(context, queue, result, already_finished=runtime_finished)
            return
        await _publish_run_result(
            context,
            queue,
            result,
            "cancelled" if result.status == "cancelled" else "completed",
            already_finished=runtime_finished,
        )
    except asyncio.CancelledError:
        if context.conversation_kernel == "tuantuan" and not run_store.is_cancel_requested(run_id):
            recorded = run_store.get_run(run_id) or {}
            if (context.image_skill_request is None and context.local_result is None
                    and not model_selection.get("image_intent") and recorded.get("status") == "running"
                    and recorded.get("checkpoint") is None
                    and load_builtin_parent_snapshot(run_store, recorded, conversation_id) is None):
                message = "连接在任务准备阶段断开，尚无可继续的检查点。请重新发送原请求。"
                # 取消处理路径不让出事件循环，避免 Starlette cancel_scope 二次取消中断落库。
                _publish_run_result_sync(context, queue, AgentRunResult(
                    content=message, provider=str(model_selection.get("profile_id") or "legacy"),
                    platform="manual", rounds=0, model_selection=model_selection, status="failed",
                    stop_reason="stream_disconnected_before_checkpoint",
                    error=ToolError(code="stream_disconnected_before_checkpoint", message=message),
                ), "error")
                return
            run_store.interrupt_run(run_id, partial_content=partial_content)
            return
        if (context.image_skill_request is not None or (recovery.persisted_run or {}).get('route_kind') == 'image_skill') and (
            recovery.cached_execution is not None or recovery.recovering_terminal_result
        ):
            return
        cancel_event = ToolEvent(
            round=0,
            tool_call_id="user-cancelled",
            tool_name="model_provider",
            status="cancelled",
            message="用户已停止生成",
        )
        streamed_events[cancel_event.tool_call_id] = cancel_event
        cancelled_result = AgentRunResult(
            content=("已停止等待或检查图片。已提交的任务可能仍会完成，可在图片工作台查看。"
                     if context.image_skill_request is not None and streamed_events.keys() - {'user-cancelled'}
                     else partial_content.strip() or "已停止生成。"),
            provider=str(model_selection.get("profile_id") or "legacy"),
            model_selection=model_selection,
            platform="manual",
            rounds=0,
            status="cancelled",
            error=ToolError(code="user_cancelled", message="用户已停止生成"),
            events=list(streamed_events.values()),
        )
        if model_selection.get("image_intent") in {"direct", "mixed"}:
            state = run_store.get_run(run_id) or {}
            recorded = state.get("result")
            prepared = state.get("mixed_text_result")
            if recorded is not None and (recorded.status == "done" or any(
                event.tool_name == "image_generation" for event in recorded.events
            )):
                # A provider receipt may have landed before the stream closed.
                cancelled_result = recorded
            else:
                from ..agent.mixed_image import mixed_image_partial_result

                cancelled_result = mixed_image_partial_result(
                    prepared if prepared is not None else cancelled_result,
                    ToolError(code="user_cancelled", message="已停止等待图片；若已提交，服务端可能仍会完成，请先核对记录。"),
                    status="cancelled",
                )
        _publish_run_result_sync(context, queue, cancelled_result, "cancelled")
    except RunClaimConflict as exc:
        queue.put_nowait(("run_claim_conflict", {"message": str(exc)}))
    except Exception as exc:
        model_error = exc if isinstance(exc, ModelProviderError) else None
        failed_result = AgentRunResult(
            content=str(model_error) if model_error else "流式执行发生异常，本次任务已终止。",
            provider=str(model_selection.get("profile_id") or "legacy"),
            model_selection=model_selection,
            platform="manual",
            rounds=0,
            status="failed",
            error=ToolError(code=model_error.code if model_error else "stream_failed", message=str(exc),
                            retryable=model_error.retryable if model_error else True),
            events=list(streamed_events.values()),
        )
        await _publish_run_result(context, queue, failed_result, "error")
    finally:
        if _active_chat_runs.get(run_key) is current_task:
            _active_chat_runs.pop(run_key, None)
        if isinstance(queue, _RunEventHub):
            await queue.flush_persisted(prune=True)
        await queue.put(None)


async def stream_chat_response(
    payload: ChatMessageIn,
    *,
    ag_ui_input: RunAgentInput,
    accept: str | None = None,
    allow_chatgpt_subscription: bool = False,
) -> StreamingResponse:
    """准备并启动聊天运行，将结果事件封装为 AG-UI SSE 响应。"""
    with measure_stage("session_ms"):
        context = await asyncio.to_thread(_prepare_run, payload, ag_ui_input.run_id, allow_chatgpt_subscription)
    run_key = _chat_run_key(context.conversation_id)
    active = _active_chat_runs.get(run_key)
    if active is not None and not active.done():
        raise HTTPException(status_code=409, detail="当前对话已有正在执行的任务")
    _prune_run_hubs()
    hub = _RunEventHub(
        run_id=context.run_id,
        conversation_id=context.conversation_id,
        ag_ui_input=ag_ui_input,
        db_path=resolve_db_path(),
    )
    _active_run_hubs[(current_user_id() or 0, context.run_id)] = hub
    worker = asyncio.create_task(_execute_run(context, hub, run_key))
    _active_chat_runs[run_key] = worker
    sub = hub.subscribe(0)

    return StreamingResponse(
        event_stream(
            sub,
            worker,
            ag_ui_input,
            accept,
            timing=current_timing.get(),
            detach_on_disconnect=True,
            on_close=lambda: hub.unsubscribe(sub),
        ),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


async def _pump_persisted_run_events(
    db_path: Path,
    run_id: str,
    after_seq: int,
    queue: asyncio.Queue[Any],
) -> None:
    cursor = max(0, int(after_seq))
    saw_active = False
    terminal_wait_deadline: float | None = None
    try:
        while True:
            rows = await asyncio.to_thread(read_run_events, db_path, run_id, after_seq=cursor)
            terminal = False
            for seq, item in rows:
                cursor = seq
                queue.put_nowait((seq, item))
                if item[0] in _TERMINAL_STREAM_EVENTS:
                    terminal = True
            if terminal:
                break
            if rows:
                terminal_wait_deadline = None
                continue
            run = await asyncio.to_thread(AgentRunStore(db_path).get_run, run_id)
            if run is None:
                break
            status = run.get("status")
            if status in {"running", "queued"}:
                saw_active = True
                terminal_wait_deadline = None
                await asyncio.sleep(0.2)
                continue
            # 终态状态可能先于异步事件落盘提交；仍在补写消息或刚切换终态时短暂等待终态事件。
            if status in {"completed", "failed", "cancelled"}:
                now = time.monotonic()
                if terminal_wait_deadline is None:
                    grace = 2.0 if (saw_active or run.get("assistant_message_id") is None) else 0.15
                    terminal_wait_deadline = now + grace
                if now < terminal_wait_deadline:
                    await asyncio.sleep(0.05)
                    continue
            break
    finally:
        queue.put_nowait(None)


def stream_run_events(run_id: str, *, after_seq: int = 0, accept: str | None = None) -> StreamingResponse:
    """按 run_id 订阅已启动任务的事件流，支持内存重放及跨进程/重启后的 SQLite 事件日志续接。"""
    hub = _active_run_hubs.get((current_user_id() or 0, run_id))
    if hub is not None:
        require_conversation(hub.conversation_id)
        try:
            sub = hub.subscribe(after_seq)
        except RunEventBufferEvicted as exc:
            raise HTTPException(status_code=410, detail="运行事件缓存已滚动，请刷新对话同步最新内容") from exc
        worker = None if hub.done else _active_chat_runs.get(_chat_run_key(hub.conversation_id))
        initial_text_started = bool(
            after_seq > 0 and hub.first_text_seq is not None and after_seq >= hub.first_text_seq
        )
        return StreamingResponse(
            event_stream(
                sub,
                worker,
                hub.ag_ui_input,
                accept,
                detach_on_disconnect=True,
                on_close=lambda: hub.unsubscribe(sub),
                initial_text_started=initial_text_started,
            ),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "X-Accel-Buffering": "no",
            },
        )

    run = AgentRunStore().get_run(run_id)
    if run is None or run.get("conversation_id") is None:
        raise HTTPException(status_code=404, detail="运行事件流不可用")
    conversation_id = int(run["conversation_id"])
    require_conversation(conversation_id)
    db_path = resolve_db_path()
    is_active = run.get("status") in {"running", "queued"}
    if not is_active and not has_run_events(db_path, run_id):
        raise HTTPException(status_code=404, detail="运行事件流不可用")
    initial_text_started = after_seq > 0 and has_text_before(db_path, run_id, after_seq)
    ag_ui_input = RunAgentInput(
        threadId=str(conversation_id),
        runId=run_id,
        state={},
        messages=[],
        tools=[],
        context=[],
        forwardedProps={},
    )
    sub: asyncio.Queue[Any] = asyncio.Queue()

    async def replay_body():
        feeder = asyncio.create_task(_pump_persisted_run_events(db_path, run_id, after_seq, sub))
        try:
            async for chunk in event_stream(
                sub,
                None,
                ag_ui_input,
                accept,
                detach_on_disconnect=True,
                on_close=feeder.cancel,
                initial_text_started=initial_text_started,
            ):
                yield chunk
        finally:
            feeder.cancel()
            await asyncio.gather(feeder, return_exceptions=True)

    return StreamingResponse(
        replay_body(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


def is_chat_running(conversation_id: int) -> bool:
    task = _active_chat_runs.get(_chat_run_key(conversation_id))
    return task is not None and not task.done()

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from fastapi import HTTPException

from ..agent.resume_policy import is_explicit_abandon, matches_clarification_option, should_abandon_snapshot
from ..agent.run_store import AgentRunStore, REPLAYABLE_RUN_STATUSES
from ..agent.snapshots import load_run_snapshot
from ..db import connect, row_to_dict
from ..domain import AgentRunSnapshot
from ..search_options import WebSearchOptions, normalize_web_search_options
from .contracts import ChatMessageIn
from .service import restore_snapshot_attachment_text


@dataclass(frozen=True)
class RunRecovery:
    """已有 run 的记录、可重放消息和待补写的结果。"""

    persisted_run: dict[str, Any] | None
    cached_execution: dict[str, Any] | None
    recovered_user_message: dict[str, Any] | None
    recovering_terminal_result: bool


def can_backfill_assistant_message(run: dict[str, Any]) -> bool:
    """是否只需补写历史消息，而不再调用模型或执行工具。"""
    return bool(run["status"] in REPLAYABLE_RUN_STATUSES and run.get("result") is not None
                and run.get("user_message_id") and not run.get("assistant_message_id"))


def load_run_recovery(store: AgentRunStore, run_id: str, conversation_id: int) -> RunRecovery:
    """加载指定对话的持久化 run 和消息，拒绝冲突或损坏的 run。"""
    persisted_run = store.get_run(run_id)
    if persisted_run is not None and persisted_run.get("model_selection_invalid"):
        raise HTTPException(status_code=409, detail="运行的模型绑定信息损坏，无法恢复")
    if (
        persisted_run is not None
        and persisted_run.get("conversation_id") is not None
        and int(persisted_run["conversation_id"]) != conversation_id
    ):
        raise HTTPException(status_code=409, detail="runId 已属于其他对话")
    if persisted_run is not None and persisted_run.get("status") == "running":
        raise HTTPException(status_code=409, detail="该 Agent run 仍在其他执行器中运行")
    if persisted_run is not None and persisted_run["status"] in REPLAYABLE_RUN_STATUSES and persisted_run.get("result") is None:
        raise HTTPException(status_code=409, detail="运行结果不可用，不能重新执行同一运行")
    if persisted_run is not None and persisted_run["status"] == "interrupted" and persisted_run.get("cancel_requested"):
        raise HTTPException(status_code=409, detail="本次任务已取消")
    cached_execution: dict[str, Any] | None = None
    if (
        persisted_run is not None
        and persisted_run.get("result") is not None
        and persisted_run.get("user_message_id")
        and persisted_run.get("assistant_message_id")
    ):
        with connect() as conn:
            cached_user = conn.execute(
                "SELECT * FROM chat_messages WHERE id = ? AND conversation_id = ? AND role = 'user'",
                (persisted_run["user_message_id"], conversation_id),
            ).fetchone()
            cached_assistant = conn.execute(
                "SELECT * FROM chat_messages WHERE id = ? AND conversation_id = ?",
                (persisted_run["assistant_message_id"], conversation_id),
            ).fetchone()
        if cached_user is not None and cached_assistant is not None:
            cached_execution = {
                "result": persisted_run["result"],
                "user_message": row_to_dict(cached_user),
                "assistant_message": row_to_dict(cached_assistant),
            }

    recovered_user_message: dict[str, Any] | None = None
    if (
        cached_execution is None
        and persisted_run is not None
        and persisted_run.get("user_message_id")
        and (
            persisted_run.get("result") is not None
            or persisted_run.get("status") == "interrupted"
        )
    ):
        with connect() as conn:
            bound_user = conn.execute(
                "SELECT * FROM chat_messages WHERE id = ? AND conversation_id = ? AND role = 'user'",
                (persisted_run["user_message_id"], conversation_id),
            ).fetchone()
        if bound_user is not None:
            recovered_user_message = row_to_dict(bound_user)
    if persisted_run is not None and persisted_run.get("status") == "interrupted" and recovered_user_message is None:
        raise HTTPException(status_code=409, detail="原始用户消息不可用，无法恢复本次执行")
    recovering_terminal_result = bool(
        cached_execution is None and recovered_user_message is not None and persisted_run is not None
        and persisted_run.get("status") in REPLAYABLE_RUN_STATUSES and persisted_run.get("result") is not None
    )
    return RunRecovery(persisted_run, cached_execution, recovered_user_message, recovering_terminal_result)


def load_builtin_parent_snapshot(
    store: AgentRunStore, run: dict[str, Any], conversation_id: int,
) -> AgentRunSnapshot | None:
    """Return the waiting checkpoint owned by a built-in reply's linked parent."""
    parent_id = run.get("parent_run_id")
    if (not parent_id or run.get("kernel") != "tuantuan" or run.get("conversation_id") != conversation_id
            or not run.get("user_message_id") or not run.get("user_content") or run.get("cancel_requested")
            or run.get("checkpoint_invalid") or run.get("model_selection_invalid")):
        return None
    parent = store.get_run(parent_id)
    if (parent is None or parent["conversation_id"] != conversation_id or parent["kernel"] != "tuantuan"
            or parent["status"] != "waiting_user" or parent.get("cancel_requested")
            or parent.get("resumed_by_run_id") != run["run_id"]
            or parent.get("checkpoint_invalid") or parent.get("model_selection_invalid")):
        return None
    snapshot = parent.get("checkpoint")
    if snapshot is not None and snapshot.resume_mode == "waiting_user" and snapshot.route_kind != "dsh":
        return snapshot
    return None


@dataclass(frozen=True)
class ResumeDecision:
    """恢复运行所用的快照、路由文本和联网搜索选项。"""

    snapshot: AgentRunSnapshot | None
    abandon_snapshot: bool
    dsh_waiting: bool
    routing_content: str
    search_options: WebSearchOptions


def resolve_run_resume(
    payload: ChatMessageIn,
    conversation_id: int,
    conversation_kernel: str,
    run_store: AgentRunStore,
    recovery: RunRecovery,
) -> ResumeDecision:
    """判断当前请求是否续接旧任务，恢复适用的附件上下文和搜索选项。"""
    persisted_run = recovery.persisted_run
    recovered_user_message = recovery.recovered_user_message
    resume_snapshot = load_run_snapshot(conversation_id) if persisted_run is None else None
    if (conversation_kernel == "tuantuan" and persisted_run is not None and persisted_run["status"] == "interrupted"
            and persisted_run.get("checkpoint") is None and persisted_run.get("parent_run_id")):
        # 已绑定的回复只能继续它原来回答的任务。子检查点已落盘时由内核直接接管。
        resume_snapshot = load_builtin_parent_snapshot(run_store, persisted_run, conversation_id)
        if resume_snapshot is None:
            raise HTTPException(status_code=409, detail="原待回复任务不可用，无法恢复本次执行")
    if conversation_kernel == "dsh" and persisted_run is not None and persisted_run["status"] == "interrupted":
        parent_id = persisted_run.get("parent_run_id")
        if parent_id:
            parent = run_store.get_run(parent_id)
            if parent is not None and parent["conversation_id"] == conversation_id:
                resume_snapshot = parent.get("checkpoint")
            # A missing checkpoint may not turn an interrupted answer into a new query.
            if resume_snapshot is None or recovered_user_message is None:
                resume_snapshot = AgentRunSnapshot(route_kind="dsh", needs_plan=False)
        else:
            waiting_snapshot = load_run_snapshot(conversation_id)
            if waiting_snapshot is not None and waiting_snapshot.route_kind == "dsh":
                # The run may have crashed before the parent link was committed. Without
                # that link we cannot prove which waiting request it was answering.
                resume_snapshot = AgentRunSnapshot(route_kind="dsh", needs_plan=False)
    fields = payload.model_fields_set
    inherited_options = resume_snapshot.web_search_options if resume_snapshot is not None else None
    # Only same-run recovery retains consent. A new request can inherit
    # search preferences from a waiting task, but must opt in explicitly.
    if persisted_run is not None:
        # A run ID names an immutable turn, even if a reconnect submits changes.
        search_options = persisted_run.get("web_search_options") or WebSearchOptions()
    else:
        search_options = normalize_web_search_options(
            enabled=payload.web_search is True,
            topic=payload.web_search_topic if "web_search_topic" in fields else None,
            source_preference=payload.web_search_source_preference if "web_search_source_preference" in fields else None,
            legacy_mode=payload.web_search_mode if "web_search_mode" in fields else None,
            strategy=payload.web_search_strategy if "web_search_strategy" in fields else ...,
            time_range=payload.web_search_time_range if "web_search_time_range" in fields else ...,
            include_domains=payload.web_search_include_domains if "web_search_include_domains" in fields else ...,
            base=inherited_options,
            provider=payload.web_search_provider if inherited_options is None or inherited_options.provider is None else None,
        )
    # Consent no longer rewrites routing text; it only extends the trusted tool
    # surface inside the runtime, so the content stays verbatim.
    trusted_routing_content = payload.content
    dsh_waiting = conversation_kernel == "dsh" and resume_snapshot is not None and resume_snapshot.route_kind == "dsh"
    if dsh_waiting:
        if recovered_user_message is not None:
            trusted_routing_content = recovered_user_message["content"]
        # DSH owns its paused turn; only an explicit topic change on a new run may abandon it.
        abandon_snapshot = (
            persisted_run is None and is_explicit_abandon(payload.content)
            and not matches_clarification_option(payload.content, resume_snapshot)
        )
    elif conversation_kernel == "tuantuan" and persisted_run is not None and resume_snapshot is not None:
        trusted_routing_content = recovered_user_message["content"]
        abandon_snapshot = False
    else:
        abandon_snapshot = bool(resume_snapshot is not None and should_abandon_snapshot(
            payload.content, resume_snapshot, routing_text=trusted_routing_content,
        ))
    if abandon_snapshot:
        resume_snapshot = None
        if persisted_run is None:
            # A new topic must not inherit consent/preferences from an abandoned task.
            search_options = normalize_web_search_options(
                enabled=payload.web_search is True,
                topic=payload.web_search_topic if "web_search_topic" in fields else None,
                source_preference=payload.web_search_source_preference if "web_search_source_preference" in fields else None,
                legacy_mode=payload.web_search_mode if "web_search_mode" in fields else None,
                strategy=payload.web_search_strategy,
                time_range=payload.web_search_time_range,
                include_domains=payload.web_search_include_domains,
                provider=payload.web_search_provider,
            )
    elif resume_snapshot is not None:
        resume_snapshot = restore_snapshot_attachment_text(conversation_id, resume_snapshot)
    return ResumeDecision(resume_snapshot, abandon_snapshot, dsh_waiting, trusted_routing_content, search_options)

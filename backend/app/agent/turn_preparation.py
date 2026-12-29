"""限定本轮可用的附件版本和澄清历史。"""
from __future__ import annotations

from pathlib import Path

from ..domain import AgentMessage, AgentRunSnapshot
from ..library.attachment_readings import AttachmentReadings
from ..library.document_context import (
    bounded_document_messages, document_comparison, document_targets_in_messages, select_document_turn,
)
from .capability_resolver import attachment_only_request
from .resume_policy import user_intent_preview


def prepare_documents(
    seed: AgentMessage, history: list[AgentMessage], routing_content: str | None,
    task_context: str | None, resume: AgentRunSnapshot | None, readings: AttachmentReadings,
    conversation_id: int | None, db_path: Path | None,
) -> tuple[AgentMessage, list[AgentMessage], str]:
    """按当前任务或恢复快照登记需读取的版本，返回有长度限制的消息及路由原文。"""
    routing_text = routing_content or user_intent_preview(seed, limit=None)
    if task_context is None and resume is None:
        seed, history, routing_text = select_document_turn(seed, history, routing_text, conversation_id, db_path)
    expected = document_targets_in_messages(resume.messages if resume else [*history, seed], conversation_id, db_path=db_path)
    readings.expect(expected)
    goal = resume.contract.request if resume and resume.contract else routing_text
    readings.comparison = bool(expected) and document_comparison(task_context or goal, len(expected))
    current = bounded_document_messages([seed], conversation_id, db_path=db_path)[0]
    return current, bounded_document_messages(history, conversation_id, db_path=db_path, max_characters=None), routing_text


def scope_attachments(
    current: AgentMessage, history: list[AgentMessage], routing_text: str, original_request: str | None,
    prior_scope: tuple[tuple[str, str], ...] | None, continuing: bool,
    conversation_id: int | None, db_path: Path | None,
) -> tuple[list[AgentMessage], tuple[tuple[str, str], ...] | None]:
    """仅合并本任务用户指定的附件。空范围仍约束读取权限。"""
    if prior_scope is None and not attachment_only_request(routing_text) and not attachment_only_request(original_request or ''):
        return history, None
    selected = [message for message in history if (continuing and message.payload.get('task_user_turn'))
                or message.payload.get('selected_documents')]
    targets = [*current.payload.get('document_targets', ()),
               *document_targets_in_messages(selected, conversation_id, db_path=db_path)]
    versions = ((target['attachment_id'], target['source_revision']) for target in targets)
    return selected, tuple(dict.fromkeys((*(prior_scope or ()), *versions)))

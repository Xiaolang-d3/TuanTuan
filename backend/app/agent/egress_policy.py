from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from typing import Iterable
from uuid import uuid4

from ..domain import AgentClarification


APPROVE_OPTION_LABEL = "允许发送这条查询"
DECLINE_OPTION_LABEL = "不联网，仅用本地资料"
EXTERNAL_QUERY_NOT_APPROVED = "external_query_not_approved"
APPROVAL_REQUIRED = "external_query_approval_required"
SEARCH_TOOL_NAME = "search_public_web"
MAX_QUERY_LENGTH = 500


def normalize_query(text: str) -> str:
    return " ".join((text or "").split()).casefold()


def query_digest(text: str) -> str:
    """Stable, opaque audit identity for one outgoing query."""
    return hashlib.sha256(normalize_query(text).encode("utf-8")).hexdigest()


@dataclass
class EgressState:
    """Run-bound external-send approvals. Contains queries only, never payloads."""

    mixed: bool = False
    approved: list[str] = field(default_factory=list)
    pending: list[str] = field(default_factory=list)

    def approved_query(self, query: str) -> str | None:
        """按归一化文本查找用户确认的原文，未批准时返回 None。"""
        normalized = normalize_query(query)
        return next((item for item in self.approved if normalize_query(item) == normalized), None)

    def allows(self, query: str) -> bool:
        """判断当前任务是否允许发送该查询。"""
        return not self.mixed or self.approved_query(query) is not None

    def approve(self, queries: Iterable[str]) -> None:
        """记录已批准查询，等价查询以最近一次确认的原文为准。"""
        known = {normalize_query(item): item for item in self.approved}
        for query in queries:
            normalized = normalize_query(query)
            if normalized:
                known[normalized] = query.strip()
        self.approved = list(known.values())
        self.pending = []

    def hold(self, query: str) -> None:
        self.pending = [query.strip()] if query.strip() else []

    def revoke(self) -> None:
        self.mixed = False
        self.approved = []
        self.pending = []


@dataclass(frozen=True)
class EgressDecision:
    approved_queries: tuple[str, ...] = ()
    declined: bool = False
    cancelled: bool = False
    edited_query: str = ""


def _approval_question(query: str) -> str:
    return (
        "联网搜索会把下面这条查询发送给公开搜索服务：\n"
        f"“{query}”\n"
        "如需修改，请回复“改为：新关键词”（2–500 字），再确认新查询。回复“取消”仅用本地资料。"
    )


def approval_payload(query: str) -> dict:
    """为完整查询生成一张独立确认卡，send 随卡保存到等待快照。"""
    reply = f"{APPROVE_OPTION_LABEL}（确认单 {uuid4().hex[:16]}）"
    options = [
        {"id": "opt_1", "label": APPROVE_OPTION_LABEL, "send": reply},
        {"id": "opt_2", "label": DECLINE_OPTION_LABEL, "send": DECLINE_OPTION_LABEL},
    ]
    return {
        "clarification": {
            "question": _approval_question(query),
            "options": options,
            "allow_custom": True,
        }
    }


def is_approval_reply(text: str) -> bool:
    """识别新旧卡的允许动作，避免失效回复被作为新检索请求。"""
    reply = text.strip()
    return reply == APPROVE_OPTION_LABEL or reply.startswith(f"{APPROVE_OPTION_LABEL}（确认单 ")


def resolve_egress_reply(
    text: str, pending: list[str], card: AgentClarification | None = None,
) -> EgressDecision:
    """按当前卡和待发查询解析回复。编辑只替换预览，旧卡或含糊回复继续等待。"""
    reply = text.strip()
    if reply in {"取消整个任务", "结束任务", "取消任务", "停止任务"}:
        return EgressDecision(cancelled=True)
    if reply in {DECLINE_OPTION_LABEL, "取消", "拒绝发送", "不要发送", "不发送", "取消发送", "拒绝联网"}:
        return EgressDecision(declined=True)
    if reply.startswith(("改为：", "改为:")):
        query = reply[3:].strip()
        if 2 <= len(query) <= MAX_QUERY_LENGTH:
            return EgressDecision(edited_query=query)
    if (card and len(pending) == 1 and card.question == _approval_question(pending[0])
            and reply != APPROVE_OPTION_LABEL and is_approval_reply(reply)
            and any(option.label == APPROVE_OPTION_LABEL and option.send == reply for option in card.options)):
        return EgressDecision(approved_queries=(pending[0],))
    return EgressDecision()


def mixed_run_notice() -> str:
    return (
        "本任务同时使用本地资料与公开联网搜索。每次调用 search_public_web 前，"
        "系统会把将要发送的完整查询字符串展示给用户确认；未经确认的查询不会发送，"
        "也不要把本地资料内容拼进查询，除非用户自己明确提供了该查询。"
    )

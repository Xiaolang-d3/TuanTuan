"""Account for model context and project optional messages before dispatch."""
from __future__ import annotations

import json
from collections import Counter
from dataclasses import dataclass

from ..domain import AgentMessage, ModelRequest
from .egress_policy import SEARCH_TOOL_NAME
from .research_context import reduce_old_web_excerpts
from .web_react import LOCAL_READ_TOOLS


def request_text_breakdown(request: ModelRequest) -> dict[str, int]:
    """按来源返回压缩后请求的文本字符数，排除图片、内部标记和协议层追加的内容。"""
    from ..library.document_context import ATTACHMENT_PREFIX

    counts: Counter[str] = Counter()
    for tool in request.tools:
        counts["tools"] += len(tool.name) + len(tool.description) + len(json.dumps(tool.input_schema, ensure_ascii=False))

    # 从后向前找到本轮问题，之前的对话（包括固定、澄清轮次）属于历史。
    found_question = False
    for message in reversed(request.messages):
        payload = message.payload
        if message.role == "tool" or payload.get("retained_evidence"):
            # 工具回执发送 JSON，保留的历史证据则已嵌入正文，两者不能重复计入。
            text = json.dumps(payload, ensure_ascii=False) if message.role == "tool" else message.content
            tool_name = payload.get("tool_name")
            if tool_name == SEARCH_TOOL_NAME:
                counts["web"] += len(text)
                continue
            if tool_name in LOCAL_READ_TOOLS or (payload.get("retained_evidence") and payload.get("evidence")):
                counts["documents"] += len(text)
                continue
            counts["tools" if message.role == "tool" else "other"] += len(text)
            continue
        if message.role == "system":
            counts["memory" if message.memory_ids else "system"] += len(message.content)
            continue
        if payload.get("skill_binding") or payload.get("citation_repair"):
            counts["other"] += len(message.content)
            continue
        if message.role == "user":
            # 同一条用户消息可同时包含问题和本地解析的附件正文。
            prefix, _, _ = message.content.partition(ATTACHMENT_PREFIX)
            counts["documents"] += len(message.content) - len(prefix)
            counts["history" if found_question else "question"] += len(prefix)
            found_question = True
            continue
        for call in payload.get("tool_calls", []):
            counts["tools"] += len(call["name"]) + len(json.dumps(call.get("arguments", {}), ensure_ascii=False))
        counts["history" if found_question else "other"] += len(message.content)
    return {group: size for group, size in counts.items() if size}


@dataclass(frozen=True)
class ContextBudget:
    """Record a configured context limit and its estimated input and output use."""

    context_limit: int
    input_bound: int
    output_limit: int | float

    @classmethod
    def for_request(
        cls, request: ModelRequest, *, context_limit: int, system_bound: int, output_limit: int | float,
    ) -> ContextBudget:
        """Estimate input bytes from the full request and provider system prompt."""
        input_bound = len(request.model_dump_json(exclude={"parameters"}).encode("utf-8")) + system_bound
        return cls(context_limit, input_bound, output_limit)

    @property
    def excess_bytes(self) -> int | float:
        """Return the signed difference between estimated use and the limit."""
        return self.input_bound + self.output_limit - self.context_limit


@dataclass(frozen=True)
class WorkingMemory:
    """从当前计划、真实回执和最新复核决定重建任务进度。"""

    completed_steps: tuple[str, ...]
    pending_steps: tuple[str, ...]
    completed_tools: tuple[str, ...]
    missing_tools: tuple[str, ...]
    evidence_ids: tuple[str, ...]
    gap: str = ""


def compact_optional_messages(messages: list[AgentMessage], excess_bytes: int | float) -> list[AgentMessage]:
    """Free up to the requested budget by dropping whole optional historical turns.

    The latest user turn is always protected. Only plain turns whose user and
    assistant messages carry the runtime marker are eligible. If more room is
    needed, reduce older projected web excerpts while retaining their messages
    and call IDs. Return the original list when nothing changes.
    """
    if excess_bytes <= 0:
        return messages

    user_positions = [index for index, message in enumerate(messages) if message.role == "user"]
    discarded = set()
    for start, end in zip(user_positions, user_positions[1:]):
        # 历史轮次末尾的系统提示属于请求本身，可保留它们并独立移除历史轮次。
        while end > start + 1 and messages[end - 1].role == "system":
            end -= 1
        turn = messages[start:end]
        if len(turn) < 2 or any(message.role != "assistant" for message in turn[1:]):
            continue
        if any(message.tool_call_id is not None or message.payload.get("optional_history") is not True
               or len(message.payload) != 1 for message in turn):
            continue
        discarded.update(range(start, end))
        # 最新用户消息仍在，移除每条历史消息时也省掉一个 JSON 分隔符。
        excess_bytes -= sum(len(message.model_dump_json().encode("utf-8")) + 1 for message in turn)
        if excess_bytes <= 0:
            break

    projected = [message for index, message in enumerate(messages) if index not in discarded] if discarded else messages
    reduced = reduce_old_web_excerpts(projected, excess_bytes)
    # 摘录已有省略标记时，旧投影可能只复制列表，保留无变化时的原列表身份。
    return projected if all(before is after for before, after in zip(projected, reduced)) else reduced

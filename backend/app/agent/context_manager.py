"""Account for model context and project optional messages before dispatch."""
from __future__ import annotations

from dataclasses import dataclass

from ..domain import AgentMessage, ModelRequest
from .research_context import reduce_old_web_excerpts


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

from __future__ import annotations

from pathlib import Path

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from ..domain import AgentMessage, AgentPlan, AgentStreamEvent, ToolCall, ToolError, ToolEvent
from ..domain.agent import BriefDeliveryState, TaskContract
from ..tooling import WEB_EVIDENCE_TOOLS
from .citations import canonical_url
from .execution_budget import ExecutionBudget
from .orchestration import TaskRoute


StreamCallback = Callable[[AgentStreamEvent], Awaitable[None]]


@dataclass
class RunContext:
    """Mutable state of one run, threaded through the tool loop.

    The loop used to receive this state as two dozen keyword arguments. Keeping
    it on one object makes the boundary explicit: helpers that pause, replan or
    checkpoint read and write the same run instead of restating it.
    """

    provider: Any
    platform: str
    run_id: str | None
    user_content: str
    conversation_id: int | None
    task_id: int | None
    event_callback: StreamCallback | None
    web_search_mode: str
    route: TaskRoute
    plan: AgentPlan | None
    messages: list[AgentMessage]
    events: list[ToolEvent]
    interrupt_tools: set[str]
    contract: TaskContract | None = None
    db_path: Path | None = None
    library_read_allowed: bool = True
    resumed: bool = False
    executable_tools: set[str] = field(default_factory=set)
    tool_definitions: list[Any] = field(default_factory=list)
    completed_tools: set[str] = field(default_factory=set)
    completed_tool_calls: set[str] = field(default_factory=set)
    repeated_tool_calls: dict[str, int] = field(default_factory=dict)
    replan_used: bool = False
    citation_retry_used: bool = False
    citation_draft: str = ""
    citation_sources: list[dict[str, Any]] = field(default_factory=list)
    citation_allowed_urls: list[str] = field(default_factory=list)
    verify_web_claims: bool = False
    expects_draft: bool = False
    delivery_retry_used: bool = False
    brief_delivery: BriefDeliveryState | None = None
    task_initial_call: ToolCall | None = None
    task_step_id: str = ""
    degraded_tools: dict[str, ToolError] = field(default_factory=dict)
    budget: ExecutionBudget = field(default_factory=ExecutionBudget)


async def publish(
    callback: StreamCallback | None,
    event: AgentStreamEvent,
) -> None:
    """有订阅者时依次发送本轮流式事件。"""
    if callback is not None:
        await callback(event)


def _canonical_citation_url(value: str) -> str:
    return canonical_url(value)


def _web_source_urls(messages: list[AgentMessage]) -> set[str]:
    urls: set[str] = set()
    for message in messages:
        if (message.role != "tool" and not message.payload.get("retained_evidence")) or message.payload.get("tool_name") not in WEB_EVIDENCE_TOOLS:
            continue
        for source in message.payload.get("sources", []):
            if isinstance(source, dict) and isinstance(source.get("url"), str):
                urls.add(_canonical_citation_url(source["url"]))
    return urls

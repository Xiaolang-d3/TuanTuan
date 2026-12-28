from __future__ import annotations

from typing import Literal

from ..domain import AgentPlan, AgentPlanStep
from ..tooling import TOOL_SPECS, ToolSpec
from .capability_resolver import TaskRoute, capability_group
from .web_react import LOCAL_READ_TOOLS, WEB_TOOL


PlanMode = Literal["none", "static", "llm"]


def execution_strategy(
    route: TaskRoute, *, review_task: bool, strict: bool = False, planning: bool = False,
    dedicated: bool = False, plan: AgentPlan | None = None,
) -> tuple[str, str]:
    """按已授权工具、复核需求及实际计划返回执行策略和原因码，无额外模型调用。"""
    if dedicated:
        return "standard", "dedicated"
    if not route.allowed_tools:
        return "direct", "no_tools"
    if not review_task or not (route.allowed_tools == (WEB_TOOL,) or set(route.allowed_tools) <= LOCAL_READ_TOOLS):
        return "standard", "outside_review"
    if strict or planning:
        return "adaptive", "strict_evidence" if strict else "needs_planning"
    if plan and (len(plan.success_criteria) > 1 or any(step.depends_on for step in plan.steps)
                 or len({step.search_query for step in plan.steps if step.search_query}) > 1):
        return "adaptive", "multiple_goals"
    return "standard", "single_lookup"


def plan_mode(route: TaskRoute, tool_specs: dict[str, ToolSpec] | None = None) -> PlanMode:
    """Decide how the run obtains its plan without spending a planner call."""
    specs = tool_specs or TOOL_SPECS
    if not route.allowed_tools:
        return "none"
    groups = {capability_group(specs[name]) for name in route.allowed_tools if name in specs}
    return "llm" if route.needs_plan or len(groups) >= 2 else "static"


def fallback_plan(
    goal: str,
    route: TaskRoute,
    tool_specs: dict[str, ToolSpec] | None = None,
) -> AgentPlan:
    """Deterministic plan over the authorized surface, used for simple tasks."""
    specs = tool_specs or TOOL_SPECS
    steps = []
    for index, tool_name in enumerate(route.allowed_tools, start=1):
        policy = specs[tool_name]
        steps.append(
            AgentPlanStep(
                id=f"step-{index}",
                title=policy.title,
                tool_name=tool_name,
                risk=policy.risk,
            )
        )
    return AgentPlan(
        goal=goal.strip()[:300] or "完成当前工作任务",
        route=route.kind,
        steps=steps,
        requires_confirmation=any(step.risk == "confirmed_local_write" for step in steps),
    )

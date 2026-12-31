"""把分类结果或规划模型输出整理成已校验的计划；不调用模型，不发布事件。"""
from __future__ import annotations

from dataclasses import dataclass

from ..domain import AgentPlan, AgentPlanStep
from ..tooling import ToolSpec
from .capability_resolver import TaskRoute
from .egress_policy import SEARCH_TOOL_NAME
from .execution_mode import ExecutionMode
from .orchestration import TaskUnderstanding, refine_web_query
from .plan_builder import execution_strategy, fallback_plan
from .plan_validator import INVALID_DEPENDENCIES, validate_plan

REVIEW_CRITERION = "以可引用的证据回答任务核心问题，标明仍未核实的信息"
DRAFT_CRITERION = "交付基于已知材料的实际草稿，缺失信息明确标注，不虚构事实"


@dataclass(frozen=True)
class ReviewedPlan:
    """规划模型输出的校验结论。plan 为 None 时 error 说明拒绝原因。"""

    plan: AgentPlan | None
    strategy: str
    reason: str
    error: str = ""


def classified_plan(
    route: TaskRoute, tool_specs: dict[str, ToolSpec], *, execution: ExecutionMode,
    understanding: TaskUnderstanding | None, task_goal: str, routing_text: str, query: str,
    forced_query: str, force_web: bool, previous_query: str, web_criteria: list[str],
) -> AgentPlan | None:
    """单一检索工具且分类已给出检索词时直接生成单步计划，省去一次规划模型调用。

    参数：query 为分类给出的检索词，forced_query 为强制联网时已收窄的检索词，
    web_criteria 为逐项复核的验收条件。
    返回：通过校验的计划；不满足条件或检索词长度无效时返回 None，由调用方另行规划。
    """
    if not (execution.single_step_plan and (force_web or understanding is not None)
            and not (understanding and understanding.needs_planning)
            and len(route.allowed_tools) == 1 and route.allowed_tools[0] in {SEARCH_TOOL_NAME, "search_library"}):
        return None
    tool_name = route.allowed_tools[0]
    classified_query = forced_query if force_web else query
    if tool_name == SEARCH_TOOL_NAME and not force_web:
        classified_query = refine_web_query(routing_text, classified_query, previous_query)
    if not (2 if tool_name == SEARCH_TOOL_NAME else 1) <= len(classified_query) <= 500:
        return None
    review_task = execution.review_task
    candidate = AgentPlan(
        goal=task_goal.strip()[:300] or "完成当前工作任务",
        route=route.kind,
        expected_output=task_goal[:500],
        success_criteria=web_criteria or ([REVIEW_CRITERION] if review_task else []),
        review_web_evidence=execution.review_web_evidence,
        review_task_evidence=review_task,
        steps=[AgentPlanStep(id="step-1", tool_name=tool_name, title=tool_specs[tool_name].title,
                             search_query=classified_query, risk=tool_specs[tool_name].risk)],
    )
    plan = validate_plan(route, candidate, registered_specs=tool_specs, review_task=review_task).normalized_plan
    if plan is None:
        return None
    plan.goal = task_goal.strip()[:300] or plan.goal
    plan.review_web_evidence = execution.review_web_evidence
    plan.review_task_evidence = review_task
    plan.expected_output = plan.expected_output or task_goal[:500]
    if review_task:
        plan.strategy = execution.strategy
    return plan


def review_model_plan(
    plan: AgentPlan, route: TaskRoute, tool_specs: dict[str, ToolSpec], *,
    execution: ExecutionMode, task_goal: str, web_criteria: list[str],
) -> ReviewedPlan:
    """校验规划模型的计划，复核任务的无依赖计划未通过时退回静态计划。

    参数：plan 为解析后的模型计划，复核任务会原地补齐其验收条件；execution 提供复核需求和初始执行策略。
    返回：ReviewedPlan，复核任务的 strategy 和 reason 会按实际计划重新判定。
    """
    review_task = execution.review_task
    strategy, reason = execution.strategy, execution.reason
    if review_task:
        plan.success_criteria = plan.success_criteria or web_criteria or [REVIEW_CRITERION]
    validation = validate_plan(route, plan, registered_specs=tool_specs, review_task=review_task)
    if (review_task and not validation.valid and not any(step.depends_on for step in plan.steps)
            and validation.reason not in {"计划步骤过多", INVALID_DEPENDENCIES}):
        fallback = fallback_plan(task_goal, route, tool_specs)
        fallback.success_criteria = plan.success_criteria
        validation = validate_plan(route, fallback, registered_specs=tool_specs, review_task=True)
    if not validation.valid or validation.normalized_plan is None:
        return ReviewedPlan(None, strategy, reason, error=validation.reason or "模型计划未通过校验")
    plan = validation.normalized_plan
    if not review_task:
        return ReviewedPlan(plan, strategy, reason)
    plan.goal = task_goal.strip()[:300] or plan.goal
    plan.review_web_evidence = execution.review_web_evidence
    plan.review_task_evidence = True
    plan.expected_output = plan.expected_output or task_goal[:500]
    if strategy == "standard":
        strategy, reason = execution_strategy(route, review_task=True, plan=plan)
    plan.strategy = strategy
    return ReviewedPlan(plan, strategy, reason)


def draft_plan(
    plan: AgentPlan | None, route: TaskRoute, understanding: TaskUnderstanding | None, request_goal: str,
) -> AgentPlan:
    """起草任务没有计划时建立无工具计划，已有计划缺少预期产出时补上草稿验收条件。

    参数：plan 为当前计划，可能被原地补全；request_goal 为含原任务的完整请求。
    返回：用于起草交付的计划。
    """
    if plan is None:
        output = understanding.goal.strip() if understanding and understanding.goal.strip() else request_goal
        return AgentPlan(goal=output[:300], route=route.kind, steps=[], expected_output=output[:500],
                         success_criteria=[DRAFT_CRITERION])
    if not plan.expected_output:
        plan.expected_output = request_goal[:500]
        plan.success_criteria = [DRAFT_CRITERION]
    return plan

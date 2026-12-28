"""只读任务的就绪步骤、调用绑定和局部修订。"""
from __future__ import annotations

from collections.abc import Collection, Iterator

from pydantic import ValidationError

from ..documents.blocks import DocumentTarget
from ..domain import AgentMessage, AgentPlan, AgentPlanStep, ToolCall
from ..tooling import ToolSpec
from .capability_resolver import TaskRoute
from .egress_policy import normalize_query
from .plan_validator import MAX_PLAN_STEPS, validate_plan
from .web_react import EvidenceDecision, LOCAL_READ_TOOLS, WEB_TOOL


_READ = "read_library_source"
_SEARCH = {"search_library", WEB_TOOL}


def _target(data: dict) -> DocumentTarget | None:
    try:
        return DocumentTarget.model_validate({key: data[key] for key in DocumentTarget.model_fields if key in data})
    except ValidationError:
        return None


def _read_inputs(step: AgentPlanStep, observations: list[AgentMessage]) -> Iterator[tuple[DocumentTarget, str | None]]:
    for message in observations:
        data = message.payload
        if data["status"] != "done" or (step.depends_on and data.get("step_id") not in step.depends_on):
            continue
        if data["tool_name"] == _READ:
            # 已读页面只能提供同一版本的下一页，不把其中的摘录当成新的首页入口。
            cursor = data.get("next_cursor")
            target = _target(data) or _target(data.get("observed_arguments", {}))
            if target and isinstance(cursor, str) and cursor and data.get("has_more", True):
                yield target, cursor
            continue
        if data["tool_name"] not in LOCAL_READ_TOOLS:
            continue
        for card in data.get("evidence", []):
            if target := _target(card):
                yield target, None
        for source in data.get("sources", []):
            if target := _target({"source_kind": "library", "source_id": source.get("id"),
                                  "source_revision": source.get("source_revision")}):
                yield target, None


def ready_steps(plan: AgentPlan, observations: list[AgentMessage], allowed: Collection[str]) -> list[AgentPlanStep]:
    """按计划顺序返回获准、前置步骤有成功回执且已有必要输入的待办。"""
    done = {step.id: step.tool_name for step in plan.steps if step.status == "done"}
    usable = {message.payload.get("step_id") for message in observations
              if message.payload["status"] == "done"
              and done.get(message.payload.get("step_id")) == message.payload["tool_name"]}
    return [step for step in plan.steps
            if step.status == "pending" and step.tool_name in allowed and set(step.depends_on) <= usable
            and (step.tool_name != _READ or not step.depends_on or any(_read_inputs(step, observations)))]


def accepts_call(step: AgentPlanStep, call: ToolCall, observations: list[AgentMessage]) -> bool:
    """检查就绪步骤与本次工具、计划查询或服务端返回的资料版本和游标是否匹配。"""
    if step.status != "pending" or call.name != step.tool_name:
        return False
    if call.name in _SEARCH:
        query = call.arguments.get("query")
        return (isinstance(query, str) and 0 < len(query.strip()) <= 500
                and (not step.search_query or normalize_query(query) == normalize_query(step.search_query)))
    if call.name != _READ:
        return call.name in LOCAL_READ_TOOLS
    target = _target(call.arguments)
    cursor = call.arguments.get("cursor")
    # 独立首读可来自用户直接指定的资料，最终访问权限仍由工具核对。
    if not step.depends_on and cursor is None:
        return target is not None
    return (target, cursor) in _read_inputs(step, observations)


def revise_plan(
    plan: AgentPlan, decision: EvidenceDecision, route: TaskRoute, specs: dict[str, ToolSpec],
    observations: list[AgentMessage],
) -> tuple[AgentPlan, AgentPlanStep] | None:
    """校验局部修订并返回新计划和首个可执行步骤。拒绝时返回 None，原计划不变。"""
    call = decision.next_call
    if (decision.action != "replan" or not call or not decision.gap.strip()
            or call.name not in specs or call.name not in route.allowed_tools
            or call.name not in LOCAL_READ_TOOLS | {WEB_TOOL}):
        return None
    target = next((step for step in plan.steps if step.id == decision.step_id), None)
    if target and target.status in {"running", "blocked"}:
        return None
    replacing = target is not None and target.status in {"pending", "failed"}
    parent = decision.criterion_id or (target.criterion_id if target else "")
    if replacing and target.criterion_id and parent != target.criterion_id:
        return None
    if not parent:
        # 旧复核响应可能给追加步骤命名，仅在剩余条件唯一时才能确定归属。
        missing = [i for i in range(1, len(plan.success_criteria) + 1) if i not in decision.support]
        if len(missing) != 1:
            return None
        parent = f"evidence:{missing[0]}"
    dependencies = list(dict.fromkeys([*(target.depends_on if replacing else []), *decision.depends_on]))
    if len(dependencies) > MAX_PLAN_STEPS:
        return None
    query = call.arguments.get("query") if call.name in _SEARCH else ""
    if not isinstance(query, str) or len(query) > 500:
        return None
    split = decision.split_query
    if split and (not replacing or target.status != "pending" or call.name not in _SEARCH
                  or not split.strip() or len(split) > 500 or normalize_query(split) == normalize_query(query)):
        return None

    revision = plan.revision + 1
    first = AgentPlanStep(id=f"review-step-{revision}", criterion_id=parent,
                          title=decision.title or specs[call.name].title, tool_name=call.name,
                          expected_result=decision.gap, risk=specs[call.name].risk,
                          search_query=query, depends_on=dependencies)
    # 补读必须有实际来源。旧复核未声明依赖时，从返回该版本或游标的回执补齐。
    if call.name == _READ and not dependencies:
        wanted = (_target(call.arguments), call.arguments.get("cursor"))
        source = next((message for message in reversed(observations)
                       if wanted in _read_inputs(first, [message])), None)
        if not source or not source.payload.get("step_id"):
            return None
        first.depends_on = [source.payload["step_id"]]
    if not accepts_call(first, call, observations):
        return None
    additions = [first]
    if split:
        additions.append(first.model_copy(update={"id": f"{first.id}-2", "depends_on": [first.id],
                                                  "title": split[:100], "search_query": split}))
    if {step.id for step in additions}.intersection(step.id for step in plan.steps):
        return None
    steps = list(plan.steps)
    index = steps.index(target) if replacing else len(steps)
    if replacing:
        # 下游原先依赖整个待办，拆分后必须等最后一项完成。
        for position, step in enumerate(steps):
            if target.id not in step.depends_on:
                continue
            if step.status != "pending":
                return None
            new_ids = [additions[-1].id if key == target.id else key for key in step.depends_on]
            steps[position] = step.model_copy(update={"depends_on": new_ids})
    steps[index:index + 1] = additions
    candidate = plan.model_copy(update={"steps": steps, "revision": revision})
    validated = validate_plan(route, candidate, registered_specs=specs, review_task=True).normalized_plan
    if not validated:
        return None
    for step in ready_steps(validated, observations, route.allowed_tools):
        if step.id == first.id:
            return validated, step
    return None

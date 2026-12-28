"""验证只读步骤的回执绑定、分页和局部修订。"""
from dataclasses import replace

import pytest

from app.agent.capability_resolver import TaskRoute
from app.agent.plan_execution import accepts_call, ready_steps, revise_plan
from app.agent.web_react import EvidenceDecision, WEB_TOOL
from app.domain import AgentMessage, AgentPlan, AgentPlanStep, ToolCall
from app.tooling import TOOL_SPECS


READ = "read_library_source"
SEARCH = "search_library"
SOURCE = {"source_kind": "library", "source_id": 1, "source_revision": "a" * 64}
ROUTE = TaskRoute("web_search", True, (WEB_TOOL,), (WEB_TOOL,))


def step(key, tool=WEB_TOOL, **fields):
    return AgentPlanStep(id=key, title=key, expected_result=key, tool_name=tool, risk=TOOL_SPECS[tool].risk, **fields)


def receipt(item, **fields):
    return AgentMessage(role="tool", content="结果", tool_call_id="call-" + item.id, payload={
        "step_id": item.id, "tool_name": item.tool_name, "status": "done", **fields,
    })


def call(name, **arguments):
    return ToolCall(id="next", name=name, arguments=arguments)


def test_dependencies_need_the_matching_successful_receipt_and_current_permission():
    first = step("a", status="done")
    second = step("b", search_query="Beta", depends_on=["a"])
    third = step("c", search_query="Gamma")
    plan = AgentPlan(goal="比较", route=ROUTE.kind, steps=[first, second, third])
    allowed = {WEB_TOOL}
    for observations in ([], [receipt(first, status="failed")], [receipt(first, tool_name=READ)], [receipt(third)]):
        assert ready_steps(plan, observations, allowed) == [third]
    assert ready_steps(plan, [receipt(first)], set()) == []
    assert ready_steps(plan, [receipt(first)], allowed) == [second, third]
    assert accepts_call(second, call(WEB_TOOL, query="Beta"), [receipt(first)])
    assert not accepts_call(second, call(WEB_TOOL, query="Gamma"), [receipt(first)])
    assert not accepts_call(second, call(SEARCH, query="Beta"), [receipt(first)])
    assert not accepts_call(first, call(WEB_TOOL, query="Beta"), [receipt(first)])


@pytest.mark.parametrize("tool, result", [
    (SEARCH, {"evidence": [SOURCE]}),
    ("get_library_context", {"sources": [{"id": 1, "source_revision": SOURCE["source_revision"]}]}),
])
def test_read_requires_a_valid_version_from_the_named_dependency(tool, result):
    find = step("find", tool, status="done")
    read = step("read", READ, depends_on=[find.id])
    plan = AgentPlan(goal="签收人", route="library_search", steps=[find, read])
    for data in ({}, {"evidence": [{**SOURCE, "source_revision": "missing"}]}):
        assert not ready_steps(plan, [receipt(find, **data)], {READ, tool})
    observations = [receipt(find, **result)]
    assert ready_steps(plan, observations, {READ, tool}) == [read]
    assert accepts_call(read, call(READ, **SOURCE), observations)
    for overrides in ({"source_id": 2}, {"source_revision": "b" * 64}, {"cursor": "invented"}):
        assert not accepts_call(read, call(READ, **{**SOURCE, **overrides}), observations)


def test_cursor_is_bound_to_the_returned_document_and_page():
    first = step("first", READ, status="done")
    second = step("next", READ, depends_on=[first.id])
    plan = AgentPlan(goal="核对", route="library_search", steps=[first, second])
    target = {"source_kind": "attachment", "attachment_id": "doc", "source_revision": "b" * 64}
    assert accepts_call(step("start", READ), call(READ, **target), [])
    assert not ready_steps(plan, [receipt(first, **target, has_more=False)], {READ})
    observations = [receipt(first, observed_arguments=target, next_cursor="page2", has_more=True)]
    assert ready_steps(plan, observations, {READ}) == [second]
    assert accepts_call(second, call(READ, **target, cursor="page2"), observations)
    assert not accepts_call(second, call(READ, **target), observations)
    assert not accepts_call(second, call(READ, **target, cursor="fake"), observations)
    assert not accepts_call(second, call(READ, **SOURCE, cursor="page2"), observations)


@pytest.fixture
def plan():
    return AgentPlan(goal="分别核对", route=ROUTE.kind, strategy="adaptive", review_web_evidence=True,
                     success_criteria=["甲", "乙"], steps=[
                         step("a", criterion_id="evidence:1", status="done", search_query="甲"),
                         step("b", criterion_id="evidence:2", search_query="乙", depends_on=["a"]),
                         step("c", criterion_id="evidence:2", depends_on=["b"]),
                     ])


DECISION = EvidenceDecision(action="replan", step_id="b", gap="待核对编辑限制",
                            next_call=call(WEB_TOOL, query="编辑限制"), title="查编辑限制")


def revise(plan, **updates):
    return revise_plan(plan, replace(DECISION, **updates), ROUTE, TOOL_SPECS, [receipt(plan.steps[0])])


def test_completed_steps_keep_their_identity_across_two_revisions(plan):
    first, added = revise(plan, step_id="a")
    assert first.revision == 1 and first.steps == [*plan.steps, added]
    assert added.criterion_id == "evidence:1" and added.search_query == "编辑限制"
    second, replacement = revise(first, next_call=call(WEB_TOOL, query="乙说明"))
    assert second.revision == 2 and second.steps[2].depends_on == [replacement.id]
    assert second.steps[-1] == added and second.steps[0] == plan.steps[0]
    assert second.goal == plan.goal and second.success_criteria == plan.success_criteria
    assert second.review_web_evidence and second.strategy == "adaptive"
    assert plan.revision == 0 and plan.steps[2].depends_on == ["b"]


def test_split_rewires_dependencies_to_the_last_new_step(plan):
    updated, first = revise(plan, split_query="付费限制")
    original, left, right, downstream = updated.steps
    assert left == first and left.depends_on == [original.id]
    assert left.criterion_id == right.criterion_id == "evidence:2"
    assert right.depends_on == [left.id] and right.search_query == "付费限制"
    assert downstream.depends_on == [right.id]
    assert "b" not in {item.id for item in updated.steps}
    assert ready_steps(updated, [receipt(original)], {WEB_TOOL}) == [left]


@pytest.mark.parametrize("updates", [
    {"criterion_id": "evidence:8"}, {"criterion_id": "evidence:1"}, {"depends_on": ("c",)},
    {"next_call": call(SEARCH, query="跨域")}, {"split_query": "编辑限制"},
    {"step_id": "a", "split_query": "新查询"}, {"step_id": "unknown"},
])
def test_invalid_revision_is_atomic(plan, updates):
    before = plan.model_dump()
    assert revise(plan, **updates) is None
    assert plan.model_dump() == before


@pytest.mark.parametrize("status", ["running", "blocked"])
def test_in_flight_or_held_step_cannot_be_replaced(plan, status):
    plan.steps[1].status = status
    assert revise(plan) is None


def test_failed_step_is_replaced_without_reusing_receipt_identity(plan):
    plan.steps[1].status = "failed"
    updated, new = revise(plan)
    assert new.id != "b" and new.status == "pending" and new.depends_on == ["a"]
    assert updated.steps[2].depends_on == [new.id]
    assert plan.steps[1].status == "failed"


def test_legacy_pagination_can_append_only_with_a_unique_remaining_criterion():
    item = step("deadline", READ, status="done")
    plan = AgentPlan(goal="核实", route="library_search", success_criteria=["期限", "签收人"], steps=[item])
    route = TaskRoute(plan.route, True, (READ,))
    observations = [receipt(item, **SOURCE, next_cursor="page2", has_more=True)]
    decision = replace(DECISION, step_id="owner", next_call=call(READ, **SOURCE, cursor="page2"))
    assert revise_plan(plan, decision, route, TOOL_SPECS, observations) is None
    supported = replace(decision, support={1: ["L1"]})
    updated, added = revise_plan(plan, supported, route, TOOL_SPECS, observations)
    assert added.criterion_id == "evidence:2" and updated.steps == [item, added]


def test_revision_cannot_bypass_empty_directory_by_omitting_the_dependency():
    find = step("find", SEARCH, status="done", criterion_id="evidence:1")
    plan = AgentPlan(goal="核实", route="library_search", success_criteria=["签收人"], steps=[find])
    route = TaskRoute(plan.route, True, (READ, SEARCH))
    decision = replace(DECISION, step_id=find.id, next_call=call(READ, **SOURCE))
    assert revise_plan(plan, decision, route, TOOL_SPECS, [receipt(find)]) is None
    observations = [receipt(find, evidence=[SOURCE])]
    updated, read = revise_plan(plan, decision, route, TOOL_SPECS, observations)
    assert read.depends_on == [find.id] and ready_steps(updated, observations, route.allowed_tools) == [read]


def test_completed_steps_count_towards_the_limit(plan):
    plan.steps.extend(step(key) for key in "def")
    assert revise(plan, step_id="a") is None
    assert revise(plan, split_query="新查询") is None

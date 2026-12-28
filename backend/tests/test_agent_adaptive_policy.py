"""路由只依赖当前授权及任务信号。"""
import pytest

from app.agent.capability_resolver import TaskRoute
from app.agent.plan_builder import execution_strategy
from app.domain import AgentPlan


@pytest.mark.parametrize('tools,review,strict,planning,expected', [
    ((), False, False, False, 'direct'),
    (('search_public_web',), True, False, False, 'standard'),
    (('search_public_web',), True, True, False, 'adaptive'),
    (('search_library', 'read_library_source'), True, False, True, 'adaptive'),
    (('search_library', 'search_public_web'), True, True, True, 'standard'),
    (('create_presentation',), False, True, True, 'standard'),
    (('search_public_web',), False, True, True, 'standard'),
])
def test_strategy_respects_final_capabilities(tools, review, strict, planning, expected):
    route = TaskRoute('work', planning, tools)
    strategy, reason = execution_strategy(route, review_task=review, strict=strict, planning=planning)
    assert strategy == expected and reason
    assert route.allowed_tools == tools


def test_multiple_criteria_upgrade_single_tool():
    route = TaskRoute('work', False, ('search_library',))
    plan = AgentPlan(route='work', goal='核实', success_criteria=['日期', '负责人'])
    assert execution_strategy(route, review_task=True, plan=plan)[0] == 'adaptive'
    assert execution_strategy(TaskRoute('work', False, ()), review_task=False, dedicated=True)[0] == 'standard'

"""执行模式判定：锁定联网轻量综合、证据复核、核实与专用流程之间的优先级。"""
from __future__ import annotations

import pytest

from app.agent.capability_resolver import TaskRoute
from app.agent.execution_mode import decide_execution_mode, direct_document_turn
from app.agent.orchestration import TaskUnderstanding

WEB = TaskRoute("web_search", False, ("search_public_web",), ("search_public_web",))
LOCAL = TaskRoute("library_search", False, ("get_library_context", "search_library"), ("get_library_context",))
NONE = TaskRoute("conversation", False, ())
RECOMMEND = "推荐几款预算300元的蓝牙耳机"
STRICT = "查一下今天的最新价格"
VERIFY = "帮我核实这条新闻是否属实"
FACT = "上海今年的马拉松在哪天"


def _mode(route, goal, *, understanding=None, private=False, draft=False, presentation=False, brief=False,
          previous_query="", routing_text=None):
    return decide_execution_mode(
        route, request_goal=goal, routing_text=routing_text or goal, understanding=understanding,
        private_context=private, expects_draft=draft, presentation=presentation, brief=brief,
        previous_query=previous_query,
    )


def _understood(**values):
    return TaskUnderstanding(kind="web_search", **values)


# 列依次为：light_web、review_web_evidence、review_task、verify_web_claims、strategy、reason。
@pytest.mark.parametrize(("route", "goal", "options", "expected"), [
    (NONE, FACT, {}, (False, False, False, False, "direct", "no_tools")),
    (WEB, RECOMMEND, {}, (True, False, False, False, "standard", "outside_review")),
    (WEB, FACT, {"understanding": _understood(web_verify_mode="light")},
     (True, False, False, False, "standard", "outside_review")),
    # 分类器显式给出 strict 时，开放推荐的关键词不能降级为轻量综合。
    (WEB, RECOMMEND, {"understanding": _understood(web_verify_mode="strict")},
     (False, True, True, False, "standard", "single_lookup")),
    (WEB, FACT, {}, (False, True, True, False, "standard", "single_lookup")),
    (WEB, STRICT, {"understanding": _understood(web_verify_mode="light")},
     (False, True, True, False, "adaptive", "strict_evidence")),
    (WEB, RECOMMEND, {"understanding": _understood(needs_planning=True)},
     (False, True, True, False, "adaptive", "needs_planning")),
    (WEB, VERIFY, {}, (False, False, False, True, "standard", "dedicated")),
    (WEB, RECOMMEND, {"private": True}, (False, False, False, False, "standard", "outside_review")),
    (WEB, RECOMMEND, {"draft": True}, (False, False, False, False, "standard", "dedicated")),
    # 课件与简报流程保留网页证据复核标记，但不进入复核循环。
    (WEB, FACT, {"presentation": True}, (False, True, False, False, "standard", "dedicated")),
    (WEB, FACT, {"brief": True}, (False, True, False, False, "standard", "dedicated")),
    (LOCAL, FACT, {}, (False, False, True, False, "standard", "single_lookup")),
    (LOCAL, FACT, {"understanding": _understood(needs_planning=True)},
     (False, False, True, False, "adaptive", "needs_planning")),
    (LOCAL, VERIFY, {}, (False, False, False, True, "standard", "dedicated")),
    (LOCAL, FACT, {"draft": True}, (False, False, False, False, "standard", "dedicated")),
])
def test_execution_mode_priorities(route, goal, options, expected):
    mode = _mode(route, goal, **options)
    assert (mode.light_web, mode.review_web_evidence, mode.review_task, mode.verify_web_claims,
            mode.strategy, mode.reason) == expected
    assert mode.single_step_plan == (mode.review_task or mode.light_web or mode.verify_followup)


@pytest.mark.parametrize(("route", "text", "previous_query", "options", "expected"), [
    (WEB, "继续核实同款的价格", "蓝牙耳机 300元以内", {}, True),
    (WEB, "继续核实上次的结论", "蓝牙耳机 300元以内", {}, True),
    (WEB, "继续核实同款的价格", "", {}, False),
    (WEB, "再核实一下同款", "蓝牙耳机 300元以内", {}, False),
    (WEB, "继续核实同款的价格", "蓝牙耳机 300元以内", {"private": True}, False),
    (LOCAL, "继续核实同款的价格", "蓝牙耳机 300元以内", {}, False),
])
def test_verify_followup_requires_previous_public_query(route, text, previous_query, options, expected):
    mode = _mode(route, text, previous_query=previous_query, **options)
    assert mode.verify_followup is expected
    if expected:
        assert mode.single_step_plan


@pytest.mark.parametrize("understanding", [None, _understood(web_verify_mode="light")])
def test_resuming_previous_gaps_keeps_evidence_review_instead_of_strict_rewrite(understanding):
    mode = _mode(WEB, "继续核实上次未确认的信息", previous_query="复仇者联盟5 剧情", understanding=understanding)
    assert (mode.verify_followup, mode.verify_web_claims, mode.light_web, mode.review_web_evidence) == (True, False, False, True)
    # 没有上轮公开检索可接续时，仍按用户明确的核实要求处理。
    assert _mode(WEB, "继续核实上次未确认的信息").verify_web_claims


def _direct(text, route=NONE, **overrides):
    signals = {"single_complete_document": True, "follow_up_reply": False, "skill_bound": False,
               "has_images": False, "requested_web": False, "expects_draft": False, **overrides}
    return direct_document_turn(route, text, **signals)


def test_direct_document_turn_only_for_plain_reading_of_one_complete_document():
    assert _direct("帮我看看这份简历")
    assert _direct("总结第二段")
    assert not _direct("帮我看看这份简历，然后联网对比岗位要求")
    assert not _direct("翻译成英文")
    assert not _direct("帮我看看这份简历", route=LOCAL)
    assert not _direct("帮我看看这份简历", route=TaskRoute("web_search", False, ()))
    for signal in ("follow_up_reply", "skill_bound", "has_images", "requested_web", "expects_draft"):
        assert not _direct("帮我看看这份简历", **{signal: True})
    assert not _direct("帮我看看这份简历", single_complete_document=False)

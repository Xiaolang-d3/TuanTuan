"""验证上下文策略只处理本次输入，不写回原始消息。"""
from copy import deepcopy

import pytest

from app.chat.context_strategy import advice, auto_exclusions, compact_text, summary_text
from app.domain import AgentMessage
from app.library.document_context import ATTACHMENT_PREFIX


def test_compact_keeps_plain_preview_and_never_grows_short_input():
    assert compact_text("问题" * 100) == "问题" * 90 + "…（已压缩）"
    assert compact_text("字" * 180) == "字" * 180
    for size in range(181, 188):
        result = compact_text("字" * size)
        assert len(result) < size
        assert result.endswith("…（已压缩）")


def test_extracts_goals_constraints_decisions_and_pending_even_after_long_unbroken_text():
    text = "目标：准备路演。" + "背景" * 500 + "必须脱敏。结论：采用乙方案。待确认：上线时间。"
    result = compact_text(text)
    summary = summary_text({1: AgentMessage(role="user", content=text)})
    for part in ("目标：准备路演", "必须脱敏", "结论：采用乙方案", "待确认：上线时间"):
        assert part in result
        assert part in summary
    assert len(result) <= 180 + len("…（已压缩）")
    assert result.endswith("…（已压缩）")


def test_adjacent_key_phrases_are_not_cut_in_half():
    ending = "必须" + "检查" * 13 + "，待确认下周发货日期"
    assert ending in compact_text("背景" * 100 + ending)


def test_summary_preserves_recent_role_lines_without_attachment_text():
    turns = {i: AgentMessage(role="user", content=f"问题{i} " + "字" * 180) for i in range(1, 20)}
    turns[20] = AgentMessage(role="assistant", content="决定\n周五交付")
    turns[21] = AgentMessage(role="user", content="看附件" + ATTACHMENT_PREFIX + "结论：附件正文",
                             payload={"document_attachment_ids": ["doc"]})
    turns[22] = AgentMessage(role="user", content="继续")
    result = summary_text(turns)
    assert len(result) <= 2400
    assert result.startswith("用户目标：")
    assert "问题19 " in result
    assert result.endswith("Agent结论：决定 周五交付\n用户目标：看附件\n用户目标：继续")
    assert summary_text({}) == ""


def test_auto_drops_whole_irrelevant_turns_before_task_and_relevant_history():
    turns = {
        1: AgentMessage(role="assistant", content="半轮"),
        2: AgentMessage(role="user", content="整理报告"),
        3: AgentMessage(role="assistant", content="已汇总芯片销量"),
        4: AgentMessage(role="user", content="约束：禁止外发"),
        5: AgentMessage(role="user", content="烘焙配方"),
        6: AgentMessage(role="assistant", content="面粉" * 30),
        7: AgentMessage(role="user", content="继续"),
    }
    total = sum(len(item.content) for item in turns.values())
    assert auto_exclusions(turns, "分析芯片销量", total) == []
    assert auto_exclusions(turns, "分析芯片销量", total - 60) == [5]
    assert auto_exclusions(turns, "分析芯片销量", total - 65) == [5, 4]


def test_auto_preserves_pins_attachments_and_latest_even_if_over_budget():
    turns = {
        1: AgentMessage(role="user", content="历史"),
        2: AgentMessage(role="assistant", content="回答", payload={"pinned_history": True}),
        3: AgentMessage(role="user", content="合同", payload={"document_attachment_ids": ["a"]}),
        4: AgentMessage(role="user", content="普通问题"),
        5: AgentMessage(role="user", content="图片", payload={"attachments": [{"kind": "image"}]}),
        6: AgentMessage(role="user", content="最近一轮"),
        7: AgentMessage(role="assistant", content="最近回答"),
    }
    original = deepcopy(turns)
    assert auto_exclusions(turns, "继续", 0) == [4]
    assert turns == original


@pytest.mark.parametrize("question", ["换个话题，帮我规划杭州旅行", "规划杭州三天旅行路线"])
def test_topic_advice_targets_only_unrelated_turns(question):
    turns = {
        1: AgentMessage(role="user", content="杭州景点"),
        2: AgentMessage(role="user", content="优化数据库索引"),
        3: AgentMessage(role="assistant", content="检查慢查询"),
    }
    result = advice(turns, question, [])
    assert len(result) == 1
    assert result[0]["kind"] == "topic" and result[0]["reason"]
    assert result[0]["turn_ids"] == [2] and result[0]["memory_ids"] == []


def test_conflict_targets_only_contradictory_user_statements_and_matching_memory_ids():
    turns = {
        1: AgentMessage(role="user", content="请用英文回答"),
        2: AgentMessage(role="user", content="用中文回答" + ATTACHMENT_PREFIX + "必须用英文回答"),
        3: AgentMessage(role="assistant", content="建议用英文回答"),
    }
    memory = [AgentMessage(role="system", memory_ids=[17, 23, 31], content=(
        "以下是长期记忆\n[记忆] 用户偏好中文回答\n[记忆] 用户偏好英文回答\n"
        "[记忆] 用户喜欢滑雪\n[规则] 用户明确要求：\n用英文回答"
    ))]
    original = deepcopy((turns, memory))
    result = advice(turns, "这次请用中文回答", memory)
    assert len(result) == 1
    assert result[0]["kind"] == "conflict" and result[0]["reason"]
    assert result[0]["turn_ids"] == [1] and result[0]["memory_ids"] == [23]
    assert (turns, memory) == original


def test_advice_distinguishes_preference_changes_from_followups_and_negations():
    turns = {1: AgentMessage(role="user", content="用中文回答，不要联网")}
    memory = [AgentMessage(role="system", content="用户偏好简洁回答", memory_ids=[45])]
    assert advice(turns, "不要换话题，不使用英文回答，不需要联网", memory) == []
    assert advice(turns, "别换个话题", memory) == []
    assert advice(turns, "我在学英语", memory) == []
    assert advice(turns, "请详细回答", memory) == [{
        "kind": "conflict", "turn_ids": [], "memory_ids": [45],
        "reason": "当前回复详略与此前的要求不一致，可排除冲突项。",
    }]


def test_conflict_requires_opposing_instructions_on_same_subject():
    turns = {1: AgentMessage(role="user", content="请联网搜索，预算为500元")}
    assert advice(turns, "继续，不要联网搜索", [])[0]["turn_ids"] == [1]
    assert advice(turns, "预算改为800元", [])[0]["kind"] == "conflict"
    for question in ("", "继续", "继续展开第二点", "预算为500元", "请联网搜索，不要表格", "这次改用中文回答"):
        assert advice(turns, question, []) == []

"""本地上下文策略。"""
import re

from ..domain import AgentMessage
from ..knowledge.service import _query_terms
from ..library.document_context import ATTACHMENT_PREFIX


# 按类别保留最近表述，避免大量过程描述挤掉目标或最后的待办。
_KEY = re.compile(
    r"(?P<goal>目标|任务|需求|希望|需要|想要|\bgoal\b)|"
    r"(?P<limit>约束|限制|要求|必须|禁止|不得|不要|不能|只能|务必|预算|截止|\b(?:must|constraint)\b)|"
    r"(?P<decision>结论|决定|确定采用|最终|已完成|已确认|\b(?:conclusion|decision)\b)|"
    r"(?P<pending>待办|待确认|待处理|待解决|未完成|下一步|尚未|仍需|\b(?:todo|pending|next step)\b)", re.I,
)
_SUFFIX = "…（已压缩）"


def _extract(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    # 即使前面没有标点，也要能截取靠近末尾的关键语句。
    positions = {match.lastgroup: match.start() for match in _KEY.finditer(text)}
    if not positions or max(positions.values()) + 30 <= limit:
        return text[:limit]
    # 四类各取至多 40 字。相邻窗口合并，防止前一个窗口只截到下一个关键词的开头。
    spans: list[tuple[int, int]] = []
    for pos in sorted(positions.values()):
        lead = re.split(r"[。！？；\n]", text[max(0, pos - 10):pos])[-1]
        start = pos - len(lead)
        end = pos + len(re.split(r"(?<=[。！？；\n])", text[pos:pos + 30], maxsplit=1)[0])
        if spans and start <= spans[-1][1]:
            start = spans.pop()[0]
        spans.append((start, end))
    tail = "…".join(text[start:end].strip() for start, end in spans)
    prefix = text[:min(spans[0][0], limit - len(tail) - 1)].rstrip()
    return f"{prefix}…{tail}" if prefix else tail


def compact_text(text: str) -> str:
    """压缩早期长消息，短消息保持原样。"""
    if len(text) <= 180:
        return text
    return _extract(text, min(180, len(text) - len(_SUFFIX) - 1)) + _SUFFIX


def summary_text(turns: dict[int, AgentMessage]) -> str:
    """从历史消息生成最多 2400 字的带角色摘要。"""
    lines = []
    for item in turns.values():
        role = "用户目标" if item.role == "user" else "Agent结论"
        text = item.content.partition(ATTACHMENT_PREFIX)[0]
        lines.append(f"{role}：{' '.join(_extract(text, 180).split())}")
    summary = "\n".join(lines)
    return summary[-2401:].partition("\n")[2] if len(summary) > 2400 else summary


def _groups(turns: dict[int, AgentMessage]) -> dict[int, list[AgentMessage]]:
    # 历史窗口可能从半轮回答开始，无法定位所属用户消息时不建议排除。
    groups: dict[int, list[AgentMessage]] = {}
    for key, item in turns.items():
        if item.role == "user":
            groups[key] = [item]
            continue
        if groups and item.role == "assistant":
            groups[next(reversed(groups))].append(item)
    return groups


def _protected(group: list[AgentMessage]) -> bool:
    return any(item.payload.get("pinned_history") or item.payload.get("document_attachment_ids")
               or item.payload.get("document_targets") or item.payload.get("selected_documents")
               or item.payload.get("attachments") or ATTACHMENT_PREFIX in item.content for item in group)


def auto_exclusions(turns: dict[int, AgentMessage], content: str, budget_chars: int) -> list[int]:
    """按当前问题和历史字符预算返回建议排除的用户消息 ID，按排除优先级排列。"""
    excess = sum(len(item.content) for item in turns.values()) - budget_chars
    groups = _groups(turns)
    if excess <= 0 or not groups:
        return []
    latest = groups.popitem()[1]
    terms = _query_terms(content.partition(ATTACHMENT_PREFIX)[0]) - {"继续", "接着", "展开"}
    if not terms:
        terms = _query_terms(latest[0].content.partition(ATTACHMENT_PREFIX)[0])
    candidates = []
    for key, group in groups.items():
        if _protected(group):
            continue
        text = "\n".join(item.content for item in group)
        # 先舍弃低相关、无任务要点的轮次，同等条件下从早到晚处理。
        candidates.append((len(terms & _query_terms(text)), bool(_KEY.search(text)), key))
    excluded = []
    for _, _, key in sorted(candidates):
        excluded.append(key)
        excess -= sum(len(item.content) for item in groups[key])
        if excess <= 0:
            break
    return excluded


# 只有同一项明确要求取值相反时才提示冲突，避免把“改成”“不要”等单独当成证据。
_LANGUAGE = re.compile(
    r"(?P<negative>不要|禁止|别|不能|不再|无需|不得|不)?(?P<verb>使用|用|以|偏好|喜欢|改成|改为|切换到)?"
    r"(?P<value>中文|英文|英语)(?P<action>回答|回复|输出|作答|撰写|写|表述|(?=[，。！；,;\s]|$))"
)
_SEARCH = re.compile(
    r"(不要|不用|禁止|别|不能|不再|无需|不得|不允许|不需要|不)(?:使用|进行)?联网|(?:请|允许|需要|必须|可以)联网|联网搜索"
)
_DETAIL = re.compile(r"(不要|无需|不用|别|不)?(简洁|简短|精简|简要|详细|详尽)(?:地|要点式)?(?:回答|回复|输出|说明|解释|展开)")
_BUDGET = re.compile(r"预算(?:是|为|改为|改成|调整到|调整为|[:：])?\s*(\d+)(?:元)?(?=[，。！；,;\s]|$)")


def _requirements(text: str) -> dict[str, str]:
    values = {}
    for match in _LANGUAGE.finditer(text):
        if match["verb"] or match["action"]:
            values["回复语言"] = ("不用" if match["negative"] else "") + match["value"].replace("英语", "英文")
    for match in _DETAIL.finditer(text):
        detail = "详细" if match[2] in {"详细", "详尽"} else "简洁"
        values["回复详略"] = ("不用" if match[1] else "") + detail
    for match in _SEARCH.finditer(text):
        values["联网要求"] = "禁止" if match[1] else "允许"
    for match in _BUDGET.finditer(text):
        values["预算"] = match[1]
    return values


def _conflicts(current: str, previous: str) -> bool:
    # “不用英文”和“用中文”可同时成立，否定要求只与对应的肯定要求冲突。
    if current.startswith("不用") or previous.startswith("不用"):
        return current == "不用" + previous or previous == "不用" + current
    return current != previous


def _memory_items(memory: list[AgentMessage]):
    for item in memory:
        # 长期记忆与规则共用一条系统消息，只有 [记忆] 条目与 ID 按顺序对应。
        block = item.content.partition("[规则]")[0]
        entries = re.split(r"(?m)^\[记忆\]\s*", block)[1:] or [block]
        if len(entries) == len(item.memory_ids):
            yield from zip(item.memory_ids, entries)


def advice(turns: dict[int, AgentMessage], content: str, memory: list[AgentMessage]) -> list[dict]:
    """对照草稿、历史与记忆，返回可按轮次或记忆排除的建议。"""
    question = content.partition(ATTACHMENT_PREFIX)[0].strip()
    if not question:
        return []
    groups = _groups(turns)
    result = []
    explicit = re.search(
        r"(?:^|[，。！；,;\s])(?:请|咱们|我们|现在|我想)*(?:换(?:一?个)?新?话题|聊点别的|另一个问题|新话题|重新开始)",
        question,
    )
    # 隐式切换需要有独立任务且与最近一轮没有共同主题，短追问不触发。
    terms = _query_terms(question) - {"继续", "帮忙", "分析", "总结", "规划", "设计"}
    standalone = (len(terms) >= 4 and re.search(r"写|规划|设计|分析|帮我|推荐|介绍|查询|解释|怎么|如何", question)
                  and not re.search(r"继续|接着|上面|之前|刚才|这[个份些篇]|第[一二三四五六七八九十百\d]+[点条步]", question))
    if groups and (explicit or standalone):
        unrelated = [key for key, group in groups.items() if not _protected(group)
                     and not terms.intersection(_query_terms("\n".join(item.content for item in group)))]
        if unrelated and (explicit or next(reversed(groups)) in unrelated):
            result.append({"kind": "topic", "reason": "当前问题可能已切换话题，可排除不相关的历史轮次。",
                           "turn_ids": unrelated, "memory_ids": []})

    current = _requirements(question)
    if not current:
        return result
    previous = {key: _requirements(group[0].content.partition(ATTACHMENT_PREFIX)[0]) for key, group in groups.items()}
    recalled = {key: _requirements(text) for key, text in _memory_items(memory)}
    for field, value in current.items():
        turn_ids = [key for key, facts in previous.items() if field in facts and _conflicts(value, facts[field])]
        memory_ids = [key for key, facts in recalled.items() if field in facts and _conflicts(value, facts[field])]
        if turn_ids or memory_ids:
            result.append({"kind": "conflict", "reason": f"当前{field}与此前的要求不一致，可排除冲突项。",
                           "turn_ids": turn_ids, "memory_ids": memory_ids})
    return result

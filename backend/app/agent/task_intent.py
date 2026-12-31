"""合并当前交付要求并冻结任务契约；授权仍由各工具的服务端策略决定。"""
from __future__ import annotations

import re
from dataclasses import dataclass

from ..domain import AgentPlan
from ..domain.agent import CompletionCriterion, TaskContract
from ..tooling import ToolSpec
from .capability_resolver import TaskRoute
from .completion import contract_criteria
from .orchestration import TaskUnderstanding

_FORMAT = re.compile(r'(?<![a-z])(?:pdf|docx|word|xlsx|excel|pptx?|演示文稿|幻灯片)(?![a-z])', re.I)
_NAMES = {'word': 'docx', 'excel': 'xlsx', 'ppt': 'pptx', '演示文稿': 'pptx', '幻灯片': 'pptx'}
_ACTION = re.compile(r'生成|导出|交付|保存为|制作|提供|输出|做成|改成|改为|另存为|给我')
# 联网限制由外发策略处理，不能撤销同一句中的交付要求。
_NEGATIVE = re.compile(r'(?:不要|不用|无需|取消|不需要|先不|暂不|先别|别再|不必|不再|别(?=生成|画|制作))(?!\s*(?:联网|上网|搜索|检索))')
_CANCEL_IMAGE = re.compile(rf'(?:{_NEGATIVE.pattern})\s*(?:(?:生成|配|画)?\s*(?:[一二两三四五六七八九十\d]+\s*张)?\s*(?:图片|配图|图)|画)|只要提示词')
_TEXT_ONLY = re.compile(r'(?:只要|仅要|改成|改为|只给|仅输出|只输出)(?:给我)?(?:正文|文字|纯文本)')
_COUNT = re.compile(r'(?<!\d)([一二两三四五六七八九十]|\d{1,8})\s*张')
_ATTACHMENT_COUNT = re.compile(r'([一二两三四五六七八九十]|\d{1,4})\s*(?:份|个)附件')


def _quantity(value: str) -> int:
    return int(value) if value.isdecimal() else '零一二三四五六七八九十'.index(value.replace('两', '二'))


@dataclass(frozen=True)
class DeliveryIntent:
    """本轮需要验收的交付项，不包含执行权限。"""

    formats: tuple[str, ...]
    draft: bool
    presentation: bool
    images: int
    summary: bool
    attachments: int


def resolve_delivery(text: str, previous: TaskContract | None, understanding: TaskUnderstanding | None,
                     *, draft: bool, presentation: bool) -> DeliveryIntent:
    """按用户最新要求修订旧交付项，缺省分类字段沿用本地判断。"""
    prior = previous.criteria if previous else ()
    formats = dict.fromkeys(item.id.removeprefix('file:') for item in prior if item.kind == 'file')
    images = next((item.quantity for item in prior if item.kind == 'image'), 0)
    if (understanding and understanding.image_count and understanding.image_request not in (None, 'none')
            and not _NEGATIVE.search(text) and not re.search('提示词|如何|怎么', text)
            and not (previous and any(item.kind == 'image' for item in previous.declined))):
        images = understanding.image_count
    attachments = next((item.quantity for item in prior if item.kind == 'attachments'), 0)
    if match := _ATTACHMENT_COUNT.search(text):
        attachments = _quantity(match[1])
    if understanding and understanding.file_formats and not _FORMAT.search(text) and not _NEGATIVE.search(text):
        formats.update(dict.fromkeys(fmt for fmt in understanding.file_formats if not previous
                                     or not any(item.id == f'file:{fmt}' for item in previous.declined)))
    for clause in re.split(r'[。！？\n，；,;]', text):
        if _TEXT_ONLY.search(clause):
            formats.clear()
            images = 0
            presentation = False
            continue
        matches = list(_FORMAT.finditer(clause))
        if matches and re.search('改成|改为', clause):
            formats.clear()
        for match in matches:
            name = match[0].lower()
            fmt = _NAMES.get(name, name)
            prefix = clause[:match.start()]
            if _NEGATIVE.search(prefix) or re.search('不要了|不用了|取消', clause[match.end():]):
                if fmt == 'pptx':
                    presentation = False
                formats.pop(fmt, None)
                continue
            if re.search('如何|怎么|怎样|方法|步骤|教程', prefix) or re.match(r'\s*(?:的)?(?:方法|步骤|教程)', clause[match.end():]):
                continue
            if re.match(r'\s*(?:大纲|提纲|配图|提示词|封面图)', clause[match.end():]):
                continue
            if _ACTION.search(prefix) or (understanding and fmt in (understanding.file_formats or ())):
                formats[fmt] = None
        if _CANCEL_IMAGE.search(clause):
            images = 0
            continue
        if re.search(r'提示词|如何|怎么|教程|先别画|暂不生成', clause):
            continue
        if images or re.search(r'配图|配.{0,4}张图|生成.{0,4}张图|另附.{0,4}张图', clause):
            counts = _COUNT.findall(clause)
            if counts:
                images = _quantity(counts[-1])
            elif '配图' in clause and (presentation or draft):
                images = images or (understanding.image_count if understanding else None) or 1
    if presentation:
        formats.pop('pptx', None)
    summary = presentation and (any(item.id == 'ppt-summary' for item in prior)
                                or bool(re.search(r'摘要|概要|总结.{0,12}(?:再|然后|并)', text)))
    if re.search(r'(?:不要|不用|取消|无需)(?:写|生成)?(?:摘要|概要|总结)', text):
        summary = False
    return DeliveryIntent(tuple(formats), draft or bool(understanding and understanding.expects_draft) or summary,
                          presentation, images, summary, attachments)


def build_task_contract(
    delivery: DeliveryIntent, route: TaskRoute, plan: AgentPlan | None, tool_specs: dict[str, ToolSpec], *,
    routing_text: str, request_goal: str, original_request: str | None, previous: TaskContract | None,
    continuing: bool, offline: bool, attachment_scope: tuple[tuple[str, str], ...] | None,
    attachment_targets: list[dict],
) -> TaskContract | None:
    """冻结本轮验收条件。纠正后的契约版本加一，被移出的交付项记为已取消。

    参数：continuing 表示本轮接续澄清快照；attachment_scope 为用户限定的附件版本，
    PPT 摘要任务未限定时取本轮可读附件；attachment_targets 为本轮可读的文档句柄。
    返回：有计划、验收条件、澄清快照或附件时返回契约，否则返回 None。
    """
    criteria = contract_criteria(route, plan, tool_specs, request=request_goal, offline=offline,
                                 draft=delivery.draft, presentation=delivery.presentation,
                                 formats=delivery.formats, image=delivery.images)
    # PPT 的制作回执来自已核对附件版本的提交路径，工作进程负责读取这些版本。
    if delivery.summary:
        criteria += (CompletionCriterion(id='ppt-summary', kind='draft', requirement='给用户的摘要正文'),)
        if attachment_scope is None and (attachment_targets or delivery.attachments or '附件' in request_goal):
            attachment_scope = tuple(dict.fromkeys((item['attachment_id'], item['source_revision'])
                                                   for item in attachment_targets if item.get('source_kind') == 'attachment'))
    if attachment_scope is not None and (not delivery.presentation or delivery.summary):
        criteria += (CompletionCriterion(id='attachments', kind='attachments', requirement='缺少获准且可读取的任务附件',
                                         quantity=delivery.attachments or 1),)
    if not ((plan or criteria or continuing or attachment_targets) and (original_request or routing_text).strip()):
        return None
    return TaskContract(
        objective=previous.objective if previous else original_request or routing_text,
        clarifications=(*previous.clarifications, routing_text) if previous
        else (routing_text,) if original_request else (),
        version=previous.version + 1 if previous else 1,
        offline=offline, criteria=criteria, attachment_scope=attachment_scope,
        declined=tuple(item for item in (*previous.declined, *previous.criteria)
                       if item.kind in {'image', 'file', 'presentation', 'draft'}
                       and not any(current.id == item.id for current in criteria)) if previous else (),
    )

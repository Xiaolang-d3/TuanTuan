"""在规划前一次性判定本轮执行模式，判定本身不调用模型、不读写状态。"""
from __future__ import annotations

import re
from dataclasses import dataclass

from .capability_resolver import TaskRoute
from .citations import requests_web_fact_check
from .orchestration import TaskUnderstanding, is_open_web_recommendation, requires_strict_web_evidence
from .plan_builder import execution_strategy
from .web_react import LOCAL_READ_TOOLS, WEB_TOOL

# 单份完整短文档的阅读类请求可直接作答；出现核查、跨来源、生成或多步连接词时仍走分类与规划。
_DOCUMENT_READING = re.compile(
    r"看一下|看看|帮我看|分析|点评|评价|简历|总结|概括|优化|怎么改|建议|润色|解读|第[一二三四五六七八九十\d]+[段页]|继续"
)
_DOCUMENT_ESCALATION = re.compile(
    r"核对|核实|核查|查证|引用|逐[页条段]|对比|比较|检索|搜索|联网|生成|导出|制作|画图|知识库|资料库|并且|然后|再帮"
)
_FOLLOWUP_VERIFY_PREFIXES = ("继续核实同款", "继续核实上次")
# 部分结果的“继续核实”入口，用于补查上轮缺口，不表示要求逐句核实整篇回答。
_RESUME_GAPS_PREFIX = "继续核实上次"


@dataclass(frozen=True)
class ExecutionMode:
    """本轮运行的执行模式。

    verify_web_claims：用户要求核实，终稿走逐条引用审查。
    light_web：开放式联网推荐，单次检索后直接综合并流式输出。
    review_web_evidence：仅联网的只读任务，按验收条件逐项复核网页证据。
    review_task：只读任务按证据复核循环执行（联网或本地资料）。
    verify_followup：明确回指上轮检索的单步查证。
    strategy / reason：复核循环的执行策略及原因码。
    """

    verify_web_claims: bool
    light_web: bool
    review_web_evidence: bool
    review_task: bool
    verify_followup: bool
    strategy: str
    reason: str

    @property
    def single_step_plan(self) -> bool:
        """是否可由分类结果直接生成单步计划，省去规划模型调用。"""
        return self.review_task or self.light_web or self.verify_followup


def direct_document_turn(
    route: TaskRoute,
    routing_text: str,
    *,
    single_complete_document: bool,
    follow_up_reply: bool,
    skill_bound: bool,
    has_images: bool,
    requested_web: bool,
    expects_draft: bool,
) -> bool:
    """判断本轮是否只需阅读已随消息送入的单份完整文档，可跳过分类与读取规划。

    参数：route 为分类前的规则路由，routing_text 为本轮用户请求，其余为本轮上下文信号。
    返回：True 表示直接作答。
    """
    return bool(
        single_complete_document
        and not follow_up_reply and not skill_bound and not has_images
        and not requested_web and not expects_draft and not route.allowed_tools
        and route.kind in {"conversation", "content_creation"}
        and _DOCUMENT_READING.search(routing_text)
        and not _DOCUMENT_ESCALATION.search(routing_text)
    )


def decide_execution_mode(
    route: TaskRoute,
    *,
    request_goal: str,
    routing_text: str,
    understanding: TaskUnderstanding | None,
    private_context: bool,
    expects_draft: bool,
    presentation: bool,
    brief: bool,
    previous_query: str,
) -> ExecutionMode:
    """根据最终路由、分类结果和用户约束判定执行模式。

    参数：route 为分类与强制联网修正后的路由；request_goal 为含原任务的完整请求；
    routing_text 为本轮用户原话；understanding 为分类结果，分类未执行或失败时为 None；
    private_context 表示本轮带私人上下文；presentation、brief 表示已进入课件或简报专用流程；
    previous_query 为上轮助手记录的公开检索词。
    返回：不可变的 ExecutionMode。
    """
    strict = requires_strict_web_evidence(request_goal)
    planning = bool(understanding and understanding.needs_planning)
    web_only = route.allowed_tools == (WEB_TOOL,)
    followup = (bool(previous_query) and routing_text.strip().startswith(_FOLLOWUP_VERIFY_PREFIXES)
                and web_only and not expects_draft and not private_context)
    # 接续上轮缺口时沿用逐项证据复核；改走整篇引用修正会重写回答，且任何一条补丁出错都会拦下全文。
    resume_gaps = followup and routing_text.strip().startswith(_RESUME_GAPS_PREFIX)
    verify = requests_web_fact_check(request_goal) and not resume_gaps
    # 只联网、无私人上下文、非起草且未要求核实的任务，才在轻量综合与逐项复核之间选择。
    open_web = web_only and not private_context and not expects_draft and not verify
    verify_mode = understanding.web_verify_mode if understanding else None
    light = open_web and not strict and not planning and not resume_gaps and (
        verify_mode == "light" or (verify_mode is None and is_open_web_recommendation(request_goal))
    )
    review_web = open_web and not light
    review_task = not presentation and not brief and (review_web or (
        bool(route.allowed_tools) and set(route.allowed_tools) <= LOCAL_READ_TOOLS
        and not expects_draft and not verify
    ))
    strategy, reason = execution_strategy(
        route, review_task=review_task, strict=strict, planning=planning,
        dedicated=brief or presentation or expects_draft or verify,
    )
    return ExecutionMode(
        verify_web_claims=verify,
        light_web=light,
        review_web_evidence=review_web,
        review_task=review_task,
        verify_followup=followup,
        strategy=strategy,
        reason=reason,
    )

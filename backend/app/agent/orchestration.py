from __future__ import annotations

import json
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Literal

from pydantic import BaseModel, Field, ValidationError

from ..domain import AgentPlan, AgentPlanStep, ModelResponse
from ..tooling import TOOL_SPECS, ToolSpec
from .capability_resolver import (
    WEB_SEARCH_CAPABILITY,
    CapabilityRequest,
    TaskRoute,
    capability_request_for_content,
    forbids_public_web,
    opens_with_explanation_request,
    requests_knowledge_proposal,
    requests_private_library,
    requests_public_web,
    resolve_capabilities,
    user_urls,
)
from .plan_builder import fallback_plan
from .progress import requests_writing_output


# Compatibility name for callers while route policy migrates to capabilities.
TOOL_POLICIES: dict[str, ToolSpec] = TOOL_SPECS


# Always visible to the model, never part of a lane plan, and never blocked as
# tool_not_planned. Must not be added to allowed_tools.
INTERRUPT_TOOLS = frozenset({"ask_user", "load_skill"})


# 对话文件工具只访问本对话的隔离目录，不读取私人资料也不外发，因此不经意图路由授权。
# 规则与 INTERRUPT_TOOLS 相同：始终可见、不进入计划、不加入 allowed_tools。
WORKSPACE_TOOLS = frozenset({"list_files", "read_file", "write_file", "edit_file"})


ROUTE_LABELS = {
    "conversation": "日常问答",
    "library_search": "知识库问答",
    "library_update": "补充知识",
    "content_creation": "内容创作",
    "web_search": "联网搜索",
}

# 只匹配整句寒暄，避免跳过“哈喽，帮我……”中的实际任务。
_GREETING = re.compile(
    r"(?:hi|hello|hey|hi there|hello there|你好|您好|早上好|下午好|晚上好|早安|午安|嗨|在吗|哈喽|哈啰|哈罗)"
    r"[啊呀哇啦哦嘛]?[\s!！?？。，,.~～👋]*",
    re.IGNORECASE,
)


SIMPLE_CONVERSATION_MESSAGES = frozenset(
    {
        "拜拜",
        "再见",
        "晚安",
        "谢谢",
        "感谢",
        "测试",
        "test",
        "thanks",
        "thank you",
        "thx",
        "不客气",
        "辛苦了",
        "没事了",
    }
)

_DIRECT_TEXT_EXCLUDE_WORDS = (
    "图", "画", "海报", "照片", "壁纸", "插画", "封面", "logo", "视频",
    "简报", "报告", "简历", "资料", "笔记", "知识库", "文档", "文件",
    "附件", "邮件", "讨论", "社区", "链接", "http", "对比", "比较", "价格",
    "行情", "今天", "今年", "最新", "近期", "新闻", "联网", "网上",
)
_DIRECT_TEXT_TRANSLATION = re.compile(
    r"^(?:请\s*)?(?:帮我|给我)?(?:把(?:下面|以下|这段|这句)?)?(?:翻译|译成|译为|中译英|英译中)"
)
_DIRECT_TEXT_CODE = re.compile(
    r"^(?:请\s*)?(?:帮我|给我)?(?:用\s*[A-Za-z0-9+#.-]+\s*)?(?:写一个|写一段|实现一个|修复这段|优化这段|重构这段|格式化这段|转成\s*JSON|解析这段)"
    r".*(?:代码|函数|脚本|正则|sql|json|yaml|typescript|javascript|python|golang|go语言|rust|java|css|html)",
    re.IGNORECASE | re.DOTALL,
)
_DIRECT_TEXT_PLANNING = re.compile(
    r"^(?:请\s*)?(?:帮我|给我)?(?:规划|制定|安排|做)(?:一份|一个|一下)?.*"
    r"(?:攻略|行程|路线|时间表|时间轴|学习计划|健身计划|食谱|菜单)",
    re.DOTALL,
)
_DIRECT_TEXT_POLISH = re.compile(
    r"^(?:请\s*)?(?:帮我|给我)?(?:润色|纠错|精简|扩写|缩写|提炼要点|检查错别字)(?:下面|以下|这段|这句|一下)?"
)
_DIRECT_TEXT_ARITHMETIC = re.compile(r"^[0-9\s+\-*/().,^%=?？]+$")


def _is_unambiguous_direct_text(content: str) -> bool:
    """识别无需调用模型分类的明确纯文本请求（代码操作、显式翻译、规划攻略、纯文本润色、纯算式）。"""
    text = (content or "").strip()
    if not text or requests_private_library(text) or requests_public_web(text) or forbids_public_web(text):
        return False
    lowered = text.casefold()
    if any(word in lowered for word in _DIRECT_TEXT_EXCLUDE_WORDS):
        return False
    if (
        _DIRECT_TEXT_TRANSLATION.match(text)
        or _DIRECT_TEXT_CODE.match(text)
        or _DIRECT_TEXT_PLANNING.match(text)
        or _DIRECT_TEXT_POLISH.match(text)
    ):
        return True
    return bool(
        _DIRECT_TEXT_ARITHMETIC.match(text)
        and any(ch.isdigit() for ch in text)
        and any(op in text for op in "+-*/^%")
    )


def detect_kind(content: str) -> str:
    text = (content or "").strip().lower()
    if requests_knowledge_proposal(text):
        return "library_update"
    if not forbids_public_web(text) and any(word in text for word in ("联网", "网上查", "搜索一下", "查一下最新", "新闻")):
        return "web_search"
    if any(word in text for word in ("写文章", "改写", "总结", "大纲", "创作", "写一篇")):
        return "content_creation"
    if any(word in text for word in ("知识库", "我的资料", "我的笔记", "已保存", "这份材料", "查找资料")):
        return "library_search"
    return "conversation"


def build_task_route(
    kind: str,
    content: str,
    available_tools: set[str],
    *,
    tool_specs: dict[str, ToolSpec] | None = None,
) -> TaskRoute:
    """Resolve authorized capabilities into an explicit least-privilege route."""
    resolved = kind if kind in ROUTE_LABELS else "conversation"
    web_forbidden = forbids_public_web(content)
    if resolved == "web_search" and web_forbidden:
        resolved = "content_creation" if requests_writing_output(content) else "conversation"
    specs = tool_specs or TOOL_SPECS
    surface = {name: spec for name, spec in specs.items() if name in available_tools}
    request = capability_request_for_content(content, resolved)
    return resolve_capabilities(
        request,
        registered_specs=surface,
        web_search_allowed=not web_forbidden and any(
            WEB_SEARCH_CAPABILITY in spec.capabilities for spec in surface.values()
        ),
    )


def route_task(
    content: str,
    available_tools: set[str],
    *,
    tool_specs: dict[str, ToolSpec] | None = None,
) -> TaskRoute:
    """Build the initial route without treating a question about a source as permission to use it."""
    kind = detect_kind(content)
    if kind in {"web_search", "library_search"} and opens_with_explanation_request(content):
        # 概念问答和引用里的关键词须经语义分类。分类失败时按普通对话处理。
        return build_task_route("conversation", "", available_tools, tool_specs=tool_specs)
    return build_task_route(
        kind,
        content,
        available_tools,
        tool_specs=tool_specs,
    )


def is_greeting(content: str) -> bool:
    """判断用户原文是否只有一句问候。"""
    return _GREETING.fullmatch(content.strip()) is not None


def is_small_talk(content: str) -> bool:
    """判断用户原文是否为空，或只是“你好”“谢谢”“再见”这类问候与寒暄。"""
    normalized = (content or "").strip().lower().rstrip("!！?？。,. ")
    return not normalized or normalized in SIMPLE_CONVERSATION_MESSAGES or is_greeting(normalized)


def should_classify_kind(route: TaskRoute, content: str, *, has_context: bool = False) -> bool:
    """Understand open tasks and creation requests with unspecified sources."""
    if requests_writing_output(content) and route.kind in {"web_search", "library_search", "library_update"}:
        # 内容来源和知识操作可能只是交付物的一部分。
        return True
    if forbids_public_web(content) or any(phrase in content for phrase in ("不要", "不需要", "不用", "无需", "不围绕")):
        return True
    if route.kind not in {"conversation", "content_creation"}:
        return False
    if route.kind == "content_creation" and (requests_private_library(content) or requests_public_web(content)):
        return False
    if is_small_talk(content):
        return False
    if not has_context and route.kind == "conversation" and _is_unambiguous_direct_text(content):
        return False
    return True


def classifier_prompt(content: str) -> str:
    """Separate the user's objective from the sources needed to achieve it."""
    lanes = "\n".join(f"- {kind}: {label}" for kind, label in ROUTE_LABELS.items())
    today = datetime.now(timezone.utc).date().isoformat()
    return f"""分析用户当前要完成的任务及所需的信息来源。当前 UTC 日期：{today}。
只返回 JSON：{{"kind":"车道名","goal":"结合上下文还原的当前完整目标","sources":["private_library","public_web"],"needs_planning":false,"search_query":"","success_criteria":[],"web_verify_mode":"strict","expects_draft":false,"image_request":"none"}}
允许的车道：
{lanes}
规则：kind 描述任务类型，sources 独立描述必要的信息来源，可以为空数组。
goal 应保留用户要求的主题、范围和交付物；“继续”“第二个”等短回复须结合最近用户请求还原，不得把历史助手的推测当作用户目标。
同一话题的追问须在 goal 和 search_query 同步保留对象、预算、平台、用途、必需项与偏好，最新要求覆盖冲突条件，取消的限制不再沿用。换话题时清空旧条件。仅用适合公开的关键词，禁止带入私人资料、附件和历史原文。
例如先问300元以内的猫咪自动喂食器，再说只看京东的、最好有摄像头，最后说那预算提高到400，检索词应为“猫咪自动喂食器 京东 400元以内 摄像头”，摄像头仍为偏好。
private_library 仅用于用户要求基于已保存的私人资料；总结、写作、研究本身不意味着要读取私人资料。
public_web 用于需要核实的近期情况、市场行情、公众讨论或用户要求的公开检索。一般知识问答、改写用户已提供文本不需要搜索。
“大家的讨论”可能指公开平台，也可能指用户已有聊天记录。优先使用当前消息或上下文已给出的材料；若仍无法确定且会改变取材方式，将 sources 留空，执行阶段只在无法继续时澄清。
澄清后的最新答复优先于旧任务中的推测；不围绕个人简历、改看公开情况时应重新选择来源。
library_search 仅用于检索私人资料。不要因为历史中出现简历就选私人来源。
只选一个车道；不确定则 kind 为 conversation；不要输出工具名；不要解释。来源需求不等于联网授权，程序会另行检查许可。
image_request 描述用户当前是否要求实际生成或修改图片，须结合最近请求理解“再来一张”“按上面的描述出图”等指代：要求实际出图为 generate，沿用此前描述重新出图为 regenerate，要求修改已有图片为 edit；讨论、提问、只要提示词或文字、要求先不执行、对图片做文字分析均为 none。
研究、多维度深挖、财报/行情交叉核证与多来源复杂讨论需要 needs_planning=true；单个事实查询、一般问答、简单改写，以及只需单次检索即可综合回答的开放产品推荐、选型对比和旅游/生活攻略为 needs_planning=false。
当 needs_planning=false 且只需单步公开搜索（public_web）或知识库检索（private_library）时，在 search_query 中填写可直接检索的简洁查询词；需要多步规划、存在歧义或无需检索时留空。
公开事实查询即使只需一次搜索，也要在 success_criteria 分列用户明确要求的可独立核实项（至多 6 项），用可公开的简短关键词，尽量与 search_query 中的分词一致。时间和参与方式应分列，示例站点不等于限定站点，勿擅加要求。其他任务留空。
当使用 public_web 时，给出 web_verify_mode：开放式推荐、选型对比、攻略、经验汇总、通用教程设为 "light"；明确要求核实查证、具体日期/价格数据/政策法规/财报/人物事件核对或 needs_planning=true 设为 "strict"。不需要 public_web 时留空或设为 "strict"。
file_formats 只列本轮明确请求交付的文件格式（pdf、docx、xlsx、pptx），仅咨询、示例、否定、暂缓时留空数组。image_count 只在要求出图时填写正整数。下面的交付要求均以本轮纠正为准。
用户要求实际起草、修改、提炼成简历条目、文案、文章等成果时，expects_draft=true；仅询问写法、提供材料的方式、一般知识或调研时为 false。已有写作目标后补充材料仍为 true，除非用户明确改了目标。
用户消息：
{content}"""


class TaskUnderstanding(BaseModel):
    kind: Literal["conversation", "library_search", "library_update", "content_creation", "web_search"]
    goal: str = Field(default="", max_length=300)
    # None supports kind-only output from older configured classifiers.
    sources: list[Literal["private_library", "public_web"]] | None = Field(default=None, max_length=2)
    needs_planning: bool = Field(default=False, strict=True)
    search_query: str = Field(default="", max_length=500)
    success_criteria: list[str] = Field(default_factory=list, max_length=6)
    web_verify_mode: Literal["light", "strict"] | None = None
    expects_draft: bool | None = Field(default=None, strict=True)
    file_formats: list[Literal['pdf', 'docx', 'xlsx', 'pptx']] | None = Field(default=None, max_length=4)
    image_count: int | None = Field(default=None, ge=1, strict=True)
    # 缺省表示旧分类器未输出该字段。
    image_request: Literal["none", "generate", "edit", "regenerate"] | None = None


def parse_task_understanding(response: ModelResponse) -> TaskUnderstanding | None:
    if response.tool_calls or not response.content.strip():
        return None
    raw = response.content.strip()
    fenced = re.search(r"```(?:json)?\s*(\{.*\})\s*```", raw, re.DOTALL)
    if fenced:
        raw = fenced.group(1)
    try:
        return TaskUnderstanding.model_validate_json(raw)
    except (ValidationError, ValueError):
        return None


_OPEN_RECOMMENDATION_CUE = re.compile(
    r"预算|哪款|哪个好|选购|性价比|怎么选|买什么|值得买|避坑|推荐(?:一下|几款|几个|购买|入手|基础款|入门款|型号|品牌)"
)
_STRICT_EVIDENCE_CUE = re.compile(
    r"财报|营收|利润|政策|法规|条例|国家标准|行业标准|公告|统计|增长率|日期|具体时间|截止|签署|签收|真假"
    r"|(?:今天|今日|当前|实时|最新|现在|查准|准确)[^，。！？；\n]{0,14}(?:到手价|售价|票价|价格|报价|库存|是否有货)"
    r"|\b(?:earnings report|financial statement|effective date|current price|live price)\b",
    re.IGNORECASE,
)


def requires_strict_web_evidence(content: str) -> bool:
    """识别应优先进入严格联网核验的事实或时效要求。"""
    return bool(_STRICT_EVIDENCE_CUE.search(content))


def is_open_web_recommendation(content: str) -> bool:
    """识别开放式消费推荐或选型问题。"""
    return bool(_OPEN_RECOMMENDATION_CUE.search(content))


# 只补全明确的增量筛选和指代追问，完整新问题按本轮分类结果检索。
_WEB_REFINEMENT = re.compile(r"^(?:那就?|再)?(?:只看|只要看|最好还?有|继续(?:对比这|核实同款|查找官方资料|核对这些|核实上次))")
_BUDGET_CHANGE = re.compile(r"(?:那就?)?预算\s*(?:提高|增加|降|调|改|放宽)?(?:到|至|为)?\s*(\d+(?:\.\d+)?)\s*元?(?:以内|以下)?[呢吧？?。！!]*")
_MARKETPLACE = re.compile(r"京东|淘宝|天猫|拼多多")
_BUDGET_AMOUNT = re.compile(r"\d+(?:\.\d+)?\s*元(?:以内|以下)?|\d+(?=以内|以下)")


def refine_web_query(content: str, query: str, previous: str) -> str:
    """在单步检索词中补齐上次已公开的筛选条件，返回不超过工具上限的查询。"""
    budget = _BUDGET_CHANGE.fullmatch(content.strip())
    if not previous or len(query) < 2 or not (budget or _WEB_REFINEMENT.match(content.strip())):
        return query
    if budget:
        previous = _BUDGET_AMOUNT.sub(" ", previous)
        query = _BUDGET_AMOUNT.sub(" ", query) + f" {budget[1]}元以内"
    platform = re.search(rf"只(?:要)?看\s*({_MARKETPLACE.pattern})(?=的|[，。！？,!?]|$)", content)
    if platform:
        previous = _MARKETPLACE.sub(" ", previous)
        query = _MARKETPLACE.sub(" ", query) + f" {platform[1]}"
    missing = [term for term in previous.split() if term not in query]
    combined = " ".join((*missing, *query.split()))
    return combined if len(combined) <= 500 else query.strip()[:500]


def parse_classified_kind(response: ModelResponse) -> str | None:
    """Accept only a ROUTE_LABELS kind. Tool names and unknown keys are ignored."""
    understanding = parse_task_understanding(response)
    return understanding.kind if understanding is not None else None


def refine_route_from_classifier(
    route: TaskRoute,
    content: str,
    available_tools: set[str],
    response: ModelResponse,
    *,
    tool_specs: dict[str, ToolSpec] | None = None,
    force: bool = False,
) -> TaskRoute:
    """Resolve semantic source needs against the caller's trusted tool surface."""
    if not force and not should_classify_kind(route, content):
        return route
    understanding = parse_task_understanding(response)
    if understanding is None:
        return route
    classified = understanding.kind
    proposal_requested = requests_knowledge_proposal(content)
    if classified == "library_update" and not proposal_requested:
        classified = route.kind
    if understanding.sources is not None:
        sources = set(understanding.sources)
        if classified == "library_search" and "private_library" not in sources:
            classified = "conversation"
        web_forbidden = forbids_public_web(content)
        if classified == "web_search" and web_forbidden:
            classified = "content_creation" if understanding.expects_draft or requests_writing_output(content) else "conversation"
        specs = tool_specs or TOOL_SPECS
        surface = {name: spec for name, spec in specs.items() if name in available_tools}
        return resolve_capabilities(
            CapabilityRequest(
                intent_kind=classified,
                use_private_library="private_library" in sources,
                need_public_web="public_web" in sources,
                need_knowledge_proposal=proposal_requested,
                user_explicitly_requested_web="public_web" in sources,
                needs_synthesis=understanding.needs_planning,
                has_user_url=bool(user_urls(content)),
            ),
            registered_specs=surface,
            web_search_allowed=not web_forbidden and any(
                WEB_SEARCH_CAPABILITY in spec.capabilities for spec in surface.values()
            ),
        )
    return build_task_route(
        classified,
        content,
        available_tools,
        tool_specs=tool_specs,
    )


def route_summary(route: TaskRoute) -> str:
    label = ROUTE_LABELS.get(route.kind, route.kind)
    if route.allowed_tools:
        return f"已识别为{label}，需要先规划并限制可用工具"
    return f"已识别为{label}，无需调用工具"


def tool_progress_message(tool_name: str, arguments: dict | None = None) -> str:
    """User-visible line for a running tool, using the model's actual arguments."""
    args = arguments or {}
    query = str(args.get("query") or "").strip()
    url = str(args.get("url") or args.get("official_website") or "").strip()
    question = str(args.get("question") or "").strip()
    if tool_name == "ask_user":
        return f"需要你确认：{question}" if question else "需要你确认后才能继续"
    if query:
        return f"正在检索：{query}"
    if url:
        host = re.sub(r"^https?://", "", url, flags=re.IGNORECASE).split("/")[0]
        host = host.removeprefix("www.")
        if host:
            return f"正在阅读 {host}"
    policy = TOOL_POLICIES.get(tool_name)
    if policy:
        return f"正在执行：{policy.title}"
    return "正在执行"


def visible_tools_prompt(
    tool_names: list[str],
    tool_specs: dict[str, ToolSpec] | None = None,
) -> str:
    """Tell the model the exact tool surface for this turn. Names only come from the runtime."""
    if not tool_names:
        return "本轮没有可调用的工具。直接说明当前能力缺失，不要点名或调用未提供的工具。"
    specs = tool_specs or TOOL_SPECS
    lines = []
    for name in tool_names:
        policy = specs.get(name)
        title = policy.title if policy else name
        lines.append(f"- {name}: {title}")
    return (
        "本轮实际可用工具：\n"
        + "\n".join(lines)
        + "\n只允许调用以上工具。缺少对应能力时直接说明，不要点名未提供的工具。"
    )


def required_tools_for_route(
    route: TaskRoute,
    tool_specs: dict[str, ToolSpec] | None = None,
) -> list[str]:
    """Completion obligations are explicit on the route; empty means none."""
    del tool_specs
    return list(route.required_tools)


def replan_prompt(
    goal: str,
    route: TaskRoute,
    failed_tool: str,
    error_message: str,
    tool_specs: dict[str, ToolSpec] | None = None,
) -> str:
    """Ask for one same-lane replacement plan after a tool failure."""
    specs = tool_specs or TOOL_SPECS
    tool_lines = "\n".join(
        f"- {name}: {specs[name].title}，风险={specs[name].risk}"
        for name in route.allowed_tools
    )
    return f"""当前工作任务的一个工具失败了，请在同一车道重新生成 JSON 计划。
任务：{goal}
路由：{route.kind}
失败工具：{failed_tool}
失败原因：{error_message[:300]}
只允许使用以下工具：
{tool_lines}

返回且只返回 JSON：
{{"goal":"一句话目标","expected_output":"要交付的具体结果","success_criteria":["可检查的完成条件"],"steps":[{{"tool_name":"工具名","title":"用户可理解的步骤"}}]}}
规则：不得换车道；不得添加未列出的工具；不得把未检索到的信息写成事实；
优先选择尚未失败的工具；只有没有替代工具时才重试失败工具；不要输出思维过程。
保持用户原始范围，不要因一次检索失败扩大候选数量、分类或时间核验要求；优先使用已获得的有效证据。"""


def planner_prompt(
    goal: str,
    route: TaskRoute,
    tool_specs: dict[str, ToolSpec] | None = None,
    *, review_task: bool = False,
) -> str:
    """根据目标与授权生成规划请求，仅在证据复核任务中要求关联条件。"""
    review_rules = ("每项验收条件须可单独核实，每个步骤用 criterion_id 指明主条件（从 evidence:1 顺序编号）。"
                    "条件和步骤各最多六项，同一目标的相关查询可合并，不得省略用户要求。\n" if review_task else "")
    specs = tool_specs or TOOL_SPECS
    tool_lines = "\n".join(
        f"- {name}: {specs[name].title}，风险={specs[name].risk}"
        for name in route.allowed_tools
    )
    return f"""为下面的工作任务生成简短、可执行、可审计的 JSON 计划。当前 UTC 日期：{datetime.now(timezone.utc).date().isoformat()}。
任务：{goal}
路由：{route.kind}
只允许使用以下工具：
{tool_lines}

返回且只返回 JSON：
{{"goal":"一句话目标","expected_output":"要交付的具体结果","success_criteria":["可检查的完成条件"],"steps":[{{"id":"step-1","tool_name":"工具名","title":"要取得什么证据及用途","search_query":"公开搜索或知识库检索时的直接检索词（可选）","expected_result":"足以核对的结果","depends_on":[]}}]}}
{review_rules}规则：先明确范围、信息来源与交付物；按依赖顺序排列，depends_on 只能引用在前面的步骤 ID；不必使用所有工具；不得添加未列出的工具；不要输出思维过程。用户此次的明确要求优先于记忆中的默认偏好。
公开研究应区分事实数据与社区个体讨论，核对来源；涉及用户要求的时效性时核对时间；私人资料仅在用户要求时使用。
交付物和完成条件不得超出用户原始目标。普通推荐先筛选少量相关候选，不自行要求覆盖所有分类、逐项核实更新时间或星标数量；缺失的次要信息可标注未核实。
公开事实查询按用户要求分列 success_criteria（最多 6 项），每项用简短的公开关键词。多个条件可共用一次检索；需要不同来源且能独立查证时分别给出互不依赖的检索词。优先查官方原文，保留对象、地区、时间及用户筛选条件，勿混用不同届次或站点。
每次补查应对应一个会影响结论的具体证据缺口；已有证据足以回答时立即汇总，不为增加来源数量持续搜索。
为每个必要的公开搜索或知识库检索步骤提供 search_query，填写可直接检索且彼此不同的查询词；若存在关键歧义须先向用户澄清，或仅在额外条件成立时才需要该步骤，则省略 search_query，由后续核对或工具执行阶段决定。
检索无结果或不相关时应调整查询或使用其他已授权来源，不能把工具调用成功当作目标已完成。"""


class InvalidReviewPlan(ValueError):
    """复核计划无法保留完整条件或步骤时，向调用方返回安全的校验提示。"""


def parse_plan(
    response: ModelResponse,
    goal: str,
    route: TaskRoute,
    tool_specs: dict[str, ToolSpec] | None = None,
    *,
    review_task: bool = False,
) -> AgentPlan:
    """Parse a model plan using tool metadata supplied by the runtime."""
    specs = tool_specs or TOOL_SPECS
    if response.tool_calls or not response.content.strip():
        return fallback_plan(goal, route, specs)
    raw = response.content.strip()
    fenced = re.search(r"```(?:json)?\s*(\{.*\})\s*```", raw, re.DOTALL)
    if fenced:
        raw = fenced.group(1)
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        return fallback_plan(goal, route, specs)
    if not isinstance(payload, dict):
        return fallback_plan(goal, route, specs)

    allowed = set(route.allowed_tools)
    steps: list[AgentPlanStep] = []
    criteria = payload.get("success_criteria", [])
    if not isinstance(criteria, list):
        if review_task:
            raise InvalidReviewPlan("验收条件格式无效")
        criteria = []
    if review_task and (len(criteria) > 6 or any(not isinstance(item, str) or not item.strip() for item in criteria)):
        raise InvalidReviewPlan("验收条件无效或超过六项，请缩小任务范围后重试")
    raw_steps = payload.get("steps")
    if not isinstance(raw_steps, list):
        raw_steps = []
    # 有依赖时不能跳过畸形步骤或提前按工具去重，否则后续步骤可能失去前置约束。
    linked = any(isinstance(item, dict) and item.get("depends_on", []) != [] for item in raw_steps)
    for item in raw_steps:
        if not isinstance(item, dict):
            if review_task or linked:
                raise InvalidReviewPlan("计划步骤格式无效")
            continue
        tool_name = str(item.get("tool_name") or "").strip()
        if tool_name not in allowed:
            if linked:
                raise InvalidReviewPlan("计划包含未授权工具")
            if review_task:
                return fallback_plan(goal, route, specs).model_copy(update={"success_criteria": criteria})
            continue
        policy = specs.get(tool_name)
        if policy is None:
            continue
        query = item.get("search_query")
        query = query.strip() if isinstance(query, str) else ""
        if tool_name == "search_public_web" and len(query) < 2:
            query = ""
        try:
            step = AgentPlanStep(
                id=item.get("id", f"step-{len(steps) + 1}"),
                criterion_id=item.get("criterion_id", "") if review_task else "",
                expected_result=str(item.get("expected_result") or "")[:240] if review_task else "",
                depends_on=item.get("depends_on", []),
                search_query=query if (review_task or linked) and tool_name in {"search_public_web", "search_library"} else "",
                title=str(item.get("title") or policy.title)[:100],
                tool_name=tool_name,
                risk=policy.risk,
            )
        except ValidationError:
            if review_task or linked:
                raise InvalidReviewPlan("计划的步骤、查询或依赖无效") from None
            continue
        steps.append(step)
    for tool_name in (() if review_task or linked else required_tools_for_route(route)):
        if tool_name not in allowed or tool_name in {step.tool_name for step in steps}:
            continue
        policy = specs.get(tool_name)
        if policy is None:
            continue
        steps.append(
            AgentPlanStep(
                id=f"step-{len(steps) + 1}",
                title=policy.title,
                tool_name=tool_name,
                risk=policy.risk,
            )
        )
    if not steps:
        fallback = fallback_plan(goal, route, specs)
        return fallback.model_copy(update={"success_criteria": criteria}) if review_task else fallback
    parsed_goal = str(payload.get("goal") or goal).strip()[:300]
    return AgentPlan(
        goal=parsed_goal or "完成当前工作任务",
        route=route.kind,
        steps=steps,
        expected_output=str(payload.get("expected_output") or "")[:500],
        success_criteria=criteria if review_task else [item[:200] for item in criteria if isinstance(item, str)][:6],
        requires_confirmation=any(step.risk == "confirmed_local_write" for step in steps),
    )

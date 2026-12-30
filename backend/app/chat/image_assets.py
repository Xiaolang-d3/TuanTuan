"""Account-local generated images and durable, non-retryable generation attempts."""
from __future__ import annotations

import base64
import json
import re
import uuid
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from functools import cache, partial
from hashlib import sha256
from io import BytesIO
from itertools import islice
from os import stat_result
from pathlib import Path
from threading import BoundedSemaphore, Lock
from typing import Any, Literal

from PIL import Image, UnidentifiedImageError

from ..db import connect, json_dump
from ..domain import AgentRunResult, ModelResponse, ToolError, ToolEvent
from ..execution.workspace_files import WorkspaceFiles
from ..model_protocol import resolve_model_protocol
from ..models import ModelProviderError
from ..observability.model_context import public_model_selection
from ..workspace import bind_workspace, current_workspace_root, resolve_document_dir


ImageIntent = Literal['direct', 'mixed', 'text']
IMAGE_REPEAT_PREFIX = "生成一张图片，沿用以下画面要求，重新创作一个版本：\n\n"
IMAGE_REPEAT_SUFFIX = "\n\n仅生成一张新图片。"

_QUOTE = re.compile(r'“[^“”]*”|‘[^‘’]*’|「[^「」]*」|『[^『』]*』|"[^"]*"|(?<!\w)\x27[^\x27\n]+\x27|```[\s\S]*?(?:```|\Z)|`[^`\n]*`|(?m:^[ \t]*>[^\n]*)')
_BREAK = re.compile(r"[，,。！？!?；;\n]+|(?<!\d)[：:]|[：:](?!\d)|\.(?=\s|$)")
_ZH_FRAMING = r"请你|请|帮我|帮忙|能不能|可不可以|能否|可以|你能|你可以|麻烦你|麻烦|我想要|我想|我需要|我要|用\s*Grok|现在|立即|马上|先"
_ZH_FRAME = re.compile(rf"^(?:(?:{_ZH_FRAMING})\s*)+", re.I)
_ZH_IMAGE_FRAME = re.compile(rf"^(?:(?:{_ZH_FRAMING}|给我|为我)\s*)+", re.I)
_EN_FRAME = re.compile(r"^(?:(?:please|can you|could you|would you|first)\s+)+", re.I)
_IMAGE_NOUN = r"(?:图片|图像|插画|海报|壁纸|封面图?|照片|宣传图|配图|图|banner)"
_DIAGRAM = r"(?:图表|思维导图|流程图|时序图|架构图|折线图|柱状图|饼图|Mermaid)"
_IMAGE_VERB = r"(?:生成|绘制|画(?:一下|出)?|制作|做|设计|出|配|来)"
_COUNTER = r"(?:(?:这|那|[一二两三四五六七八九十几\d]+)?[张幅]|(?:一)?个)"
_POLITE_END = r"(?:给我)?(?:吧|好吗|可以吗|行吗)?"
_IMAGE_OBJECT = re.compile(rf"(?P<subject>.*?)(?P<noun>{_IMAGE_NOUN}|{_DIAGRAM}){_POLITE_END}$", re.I)
_DRAW_SUBJECT = re.compile(rf"画(?:出)?(?:[一二两三四五六七八九十\d]+[只条头棵座朵]|{_COUNTER})(?P<subject>.+)$")
_ZH_NON_IMAGE_OBJECT = re.compile(r"^(?:一?[个段份篇首套]|几[段篇])?\s*(?:Python|JavaScript|JS|TypeScript|TS)?\s*(?:代码|程序|脚本|接口|教程|文档|提示词|prompt|文章|视频|方案|建议|思路|文案|说明|文字|标题|PPT|演示文稿|诗)", re.I)
_EN_IMAGE_OBJECT = re.compile(
    r"(?:(?:an?|the|one|two|three|\d+)\s+)?(?:(?!\b(?:python|script|program|code|tutorial|guide|article|poem|prompt|video|presentation|document|description|story)\b)[\w-]+\s+)*?"
    r"(?P<noun>images?|pictures?|illustrations?|posters?|paintings?|photos?|banners?)\b"
    r"(?P<details>(?:\s+(?:of|for|with|showing|depicting|featuring|in|on|about)\s+.+|\s+please)?)$",
    re.I,
)
# These patterns describe a clause's role, not words disallowed inside a visual.
# E.g. a poster displaying a price can be an image request; a quote for making
# that poster, or a poster generation prompt, is not one.
_META = re.compile(
    r"这(?:个|项)?(?:句(?:话)?|需求|指令|请求|说法|命令|表达)(?:请?先记下|是(?:不是)?|有没有|有(?:没有)?语病|怎么理解|怎么改)|"
    r"(?:这|只|仅)?(?:是|作为)(?:一?个)?(?:例子|示例|引用)$|"
    r"(?:(?:大概|预计|估计)?(?:要|得|需要)?(?:花)?多少钱|多少费用|收费吗|怎么收费|(?:费用|价格|成本|预算)(?:是?多少|怎么算))$|"
    r"(?:怎么做|怎么设计|是什么意思|有什么原理|怎么生成|是否可行|能实现吗|能做到吗)$|"
    r"\b(?:how much (?:does|would|will) it (?:cost|be)|what (?:does|would) it cost|"
    r"is (?:it|that) (?:possible|grammatical)|is (?:an? )?example|as an example)$",
    re.I,
)
_NO_ACTION = re.compile(
    r"^(?:(?:请|先(?!给|写|提供)|现在|不过|但是?|实际(?:上)?|然后|之后|接着|并且?|再|but\b|however\b|please\b)\s*)*(?:"
    r"(?:只(?:需要|要|需|给)|仅(?:需要|要|需|给)|先(?:给|写|提供))(?:我|给我)?\s*(?:提示词|prompt)|"
    r"(?:请)?(?:不要|不用|不必|别|无需|先别|暂(?:时)?不)(?:真的|实际|现在|立刻|立即|马上|直接|再|去|帮我)*"
    rf"(?:生图|做图|执行|出图|(?:生成|绘制|画|制作|做)(?=\s*(?:$|[吧了，,。！!；;\n]|{_COUNTER}|{_IMAGE_NOUN}|它|这个|这幅|这张)))|"
    r"(?:(?:如果|若|等|待|只有).+|(?:确认|批准|审核|回复|授权)(?:通过)?后)(?:再|才|就)(?:生成|生图|绘制|画|制作|做图|执行|做|出图)|"
    r"(?:if|once|after)\s+(?:I|we|you)\s+(?:confirm|approve|agree|reply|say yes)\b|"
    r"(?:等|待)(?:我|你|用户)?(?:先)?(?:确认|批准|审核|回复|授权)(?:后|为止|再说)?$|"
    r"(?:please\s+)?(?:wait|hold off|pause)(?:\s+until|\s+for)\s+.*\b(?:approval|confirmation|confirm|approve|say yes)\b|"
    r"(?:only|just)\s+(?:give|write|provide|want|need)\b.*\b(?:prompt|text|instructions)\b|"
    r"(?:do not|don['’]t|no need to|not yet)\s+(?:actually\s+)?(?:generate|create|draw|paint|execute|make)\b)",
    re.I,
)
# Inspect timing controls across the whole unquoted turn before splitting the
# text and image tasks. An ordinary sequence ("write, then draw") is not a hold.
_IMAGE_TIMING_CONSTRAINT = re.compile(
    r"先(?:来|向我)?问(?:我|一下)|先(?:跟|和|找|向)我(?:确认|核实)|"
    r"(?:先|前)(?:向我)?(?:征得|征求|取得|获得)(?:我(?:的)?)?(?:同意|确认|授权|意见)|"
    r"(?:等|待)(?:我|你|用户)(?:先)?(?:说|发消息|看过|看完|过目|同意|点头|确认|批准|授权|回复|答复)|"
    r"(?:我(?:的|先)?(?:同意|点头|确认|批准|授权|回复|答复)|(?:审核|审批)(?:通过)?)(?:了|以后|之后|后)?[，,\s]*(?:再|才)(?:可以|能|允许|开始|动手|继续|做|生成|画|出图|生图|执行)|"
    r"(?:没有|未经|未获|未得到)(?:我|用户)(?:的)?(?:同意|确认|批准|授权)|"
    r"(?:别|不要|不用|不必|先别|暂(?:且|时)不)(?:现在|真(?:的)?|实际|立刻|立即|马上|直接|急着|按[^，,。；;\n]{1,24}?)?(?:就)?"
    r"(?:生图|出图|动手|开始|(?:生成|画|做)(?=这[张幅]|它|[吧了，,。！!；;\n]|$))|"
    r"(?:晚点|之后|稍后|明天|明晚|后天|下(?:周|星期|月))\s*再\s*(?:开始|动手|生成|画|出图|生图|做|执行)|"
    r"先(?:沟通|讨论|对齐|了解|澄清)[^，,。；;\n]{0,10}(?:需求|细节|方案|要求)|"
    r"(?:先(?:把.{1,24}?(?:给|发给|发|让)我|(?:给|让)我)(?:看(?:看|一下|(?:方案|草图|预览|效果))|过目|审阅|确认)|"
    r"先(?:给我|发我|提供)(?:一份|一版|个)?(?:设计|生图|出图)?方案(?=$|[。！？!?；;\n]))|"
    r"\b(?:ask (?:me|us)(?: first| for (?:permission|approval|confirmation)| before (?:you |actually )?(?:generat|creat|draw|paint|render|mak|start|proceed|do))|"
    r"(?:check with|run it by) (?:me|us)\b)|"
    r"\b(?:ask for|get|seek|request|obtain|wait for|await|need|require) (?:my|our|the user['’]s|your) (?:approval|permission|confirmation|go-ahead|sign-off)\b|"
    r"\b(?:wait|hold off|pause|(?:do not|don['’]t) (?:start|proceed|generat\w*|creat\w*|draw))\b[^;.!?\n]{0,64}\b(?:until|before)\s+(?:I|we|you|approval)\b|"
    r"\b(?:if|once|after|until)\s+(?:I|we|you)\s+(?:confirm|approve|agree|reply|say yes|give (?:you )?(?:the )?go-ahead)\b|"
    r"\b(?:show|send|give) (?:me|us) (?:the |your |a )?(?:concept|design|plan|proposal|preview) (?:first|for (?:review|approval))\b|"
    r"\b(?:not (?:yet|right now)\b|(?:only|just) (?:write|draft|show|provide|give)[^;.!?\n]{0,80}\bfor now\b|"
    r"hold off (?:on|before) (?:generating|creating|drawing|rendering)\b|"
    r"(?:do it|(?:start|generat\w*|creat\w*|draw) (?:it|the (?:image|poster))) (?:later|tomorrow|next (?:week|month))\b)",
    re.I,
)
# A cost condition in the user's instructions cannot be verified here. This is
# a routing constraint, not a checkout or an upstream price check.
_COST_CONSTRAINT = re.compile(
    r"(?:不要|不用|不能|不许|不想|无需|不接受|不允许|别|不)(?:额外|实际|真的|任何|产生)*\s*(?:付费|收费|扣费|(?:花|支出)\s*(?:钱|费用))|"
    r"(?:只(?:能|要|接受)|仅(?:限|接受)|必须|前提(?:是|要))\s*(?:免费|不收费|不扣费)|"
    r"(?:成本|费用|花费|价格|预算)\s*(?:必须是|最多|不超过|上限(?:是|为)?|控制在|不能超过)|"
    r"\b(?:do not|don['’]t|never|must not|cannot|can['’]t)\s+(?:actually\s+)?(?:spend|pay|charge|incur)\b|"
    r"\b(?:only if (?:it(?: is|'s)|you can (?:do|make|generate) it) free|only (?:if )?free|must be free|"
    r"(?:no|without) (?:any )?(?:extra |additional )?(?:fees?|charges?|(?:monetary )?costs?)|"
    r"(?:cost|budget|price|spend(?:ing)?)\s*(?:must (?:be|stay)|at most|no more than|not exceed|under|below))\b|"
    r"(?:如果|假如|若|要是)(?:需要|要|会|有|得|产生|额外)*\s*(?:收费|扣费|付费|付钱|花钱|费用)|"
    r"\bif (?:there (?:is|are) (?:an? |any )?(?:fees?|charges?)|it (?:costs|requires payment)|I (?:have|need) to pay)\b",
    re.I,
)
_ZH_TEXT_TASK = re.compile(
    r"^(?:写(?:出|下|一下)?|撰写|起草|拟定|列出|提供|给出|给|准备|整理|编写|生成|创作|输出)\s*"
    r"(?:.{0,32})(?:文案|文字|标题|标语|文章|摘要|总结|脚本|提示词|prompt|方案|建议|设计思路|说明|介绍|描述|报告|大纲|列表|邮件|文档|代码|分析|提纲)|"
    r"^(?:用文字)?(?:总结|概括|归纳|比较|对比|分析|解释|说明|描述|翻译|介绍|推荐|评价|回答|改写|润色|复述|解读|检查|识别|读出).+",
    re.I,
)
_EN_TEXT_TASK = re.compile(
    r"^(?:(?:write|draft|provide|give|list|compose|outline|produce|generate)\s+.{0,80}\b"
    r"(?:copy|captions?|titles?|headlines?|slogans?|prompts?|text|articles?|summar(?:y|ies)|reports?|scripts?|code|paragraphs?|emails?|notes?|explanations?)\b|"
    r"(?:summari[sz]e|compare|analy[sz]e|explain|describe|translate|review|recommend|answer|rewrite|evaluate)\s+\S)",
    re.I,
)
_ON_IMAGE = re.compile(
    r"^写上|(?:写|放|加|印)(?:在|到)(?:这张|该|这幅)?(?:海报|图|封面|照片|插画)(?:上|里|中)|"
    r"(?:海报|图片|画面)(?:上|里|中)(?:的)?(?:文案|文字|标题|标语)|\b(?:on|onto|inside|in)\s+(?:the|this)\s+(?:image|poster|picture|photo|illustration)\b",
    re.I,
)
_CROSS_LANE = re.compile(
    r"刚(?:刚)?(?:生成|画|制作|绘制)(?:的|好)?|上(?:面|一步)(?:生成|画|制作|绘制)(?:的|好)?|"
    r"(?:上文|刚写|刚才写|前一步(?:的)?)(?:的)?(?:标题|文案|内容|文字|分析|结论)|"
    r"(?:选(?:一个|出|中)|根据(?:以上|前面|上述)|对应的|按(?:刚|前面|上述))|"
    r"(?:解释|分析|描述|解读|评价|检查|识别|读出)(?:一下)?(?:这张|这幅|该|那张)(?:图|海报|照片|封面|插画)|"
    r"\b(?:(?:newly|just) (?:generated|created|drawn)|(?:image|picture|poster) (?:you|we) (?:just )?(?:generated|created|drew)|"
    r"(?:copy|slogans?|headlines?) (?:you|we) (?:just )?wrote|"
    r"(?:explain|analy[sz]e|describe|review|inspect) (?:the|this) (?:poster|picture|image|photo|illustration))\b",
    re.I,
)
# Trailing clauses are not extra instructions unless positively recognized.
# Quoted visual copy is opaque at this point (each quoted span is masked).
_VISUAL_COLOR = r"(?:[浅深亮暗暖冷淡粉]?[红橙黄绿青蓝紫黑白灰棕金银米奶]色|黑白|彩色|暖色|冷色|暖色调|冷色调)"
_VISUAL_POSE = r"(?:把|将)自己(?:蜷|缩|卷|团)(?:成(?:了)?(?:一[团颗个](?:毛球|小球|圆球|球|团子)?|毛球|小球|圆球)|起来(?:了)?)"
_VISUAL_POSE_WITH_IMAGE = re.compile(rf"{_VISUAL_POSE}的?{_IMAGE_NOUN}{_POLITE_END}", re.I)
_VISUAL_QUALIFIER = re.compile(
    rf"(?:{_VISUAL_POSE}|背景(?:用|为|是)?\s*{_VISUAL_COLOR}|{_VISUAL_COLOR}(?:\s*(?:背景|底色|配色|为主|主色调))?|"
    r"(?:构图(?:用|为)?\s*)?(?:竖版|横版|方形|居中(?:构图)?|对称(?:构图)?)|"
    r"(?:比例(?:为|用)?\s*)?\d{1,3}\s*[：:]\s*\d{1,3}|"
    r"(?:[铅钢毛]笔|水彩|油画|扁平|极简|写实|卡通|复古|像素|国风|赛博朋克)(?:画|风格)?|"
    r"(?:标题|主标题|副标题|文案|(?:图上|海报上|画面上)的文字|文字)\s*(?:写|用|为|是|显示|写成)?\s*\ufffc+|"
    r"(?:并\s*)?(?:写上|印上|标上|显示|排上)\s*(?:\ufffc+|[一二两三四五六七八九十\d]+句(?:宣传)?文案)|"
    r"价格\s*(?:写|标|为)\s*\d{1,8}(?:\.\d{1,2})?\s*元|"
    r"(?:不要画|不画)(?:一[座棵只条朵])?(?:山|树|人|猫|狗|花|鸟|云)|(?:不要|不加|无)(?:文字|水印|边框)|"
    r"(?:一[只座条棵朵])?(?:蓝色的)?(?:海边灯塔|小狗)|"
    r"(?:portrait|landscape|square)(?: format| orientation)?|(?:in )?(?:watercolou?r|oil paint|pixel art|minimalist style)|"
    r"(?:with (?:a )?)?(?:navy|red|orange|yellow|green|blue|black|white|gr[ae]y|pink|purple|warm|cool) (?:background|palette)|"
    r"(?:with )?(?:text|title|headline|caption)(?: reading| saying)?\s+\ufffc+)",
    re.I,
)
# 明确生图指令后，画面陈述可以描述主体的位置、构图、用光和画法。
_VISUAL_DESCRIPTION = re.compile(
    r"[^，。]{1,32}(?:里有|中有|摆在|坐在|站在|躺在|位于|倒映在).+|"
    r"(?:用|以|采用|搭配)(?![^，。]*(?:代码|脚本|接口|工具)).{0,32}"
    r"(?:线稿|配色|构图|光线|阳光|柔光|侧光|色调|光影|背景|画风|笔触|视角)"
    r"(?:\s*(?:表现|突出|营造|呈现|构图|上色).+)?|"
    r"(?:突出|表现|呈现).{1,36}(?:材质|质感|层次|氛围|光影|纹理)"
)
# These signals also matter when a qualifier is embedded without punctuation.
# The qualifier allowlist, not absence of these words, is what permits a suffix.
_INLINE_CONDITION = re.compile(
    r"(?:但是?|不过|前提是|除非|只有|如果|假如|否则|等我|收到我的|我说可以|同意后|通过后|"
    r"明天|后天|下周|下个月|稍后|不着急|不急着|先别|先只|先确定|草案后|看完再)|"
    r"\b(?:but|however|although|if|unless|until|before|once|after|whenever|when|pending|subject to|"
    r"provided that|as long as|only after|only once|not yet|later|tomorrow|approval|permission|schedule)\b",
    re.I,
)
_UNSUPPORTED_TASK = re.compile(
    r"^(?:(?:把|将).{0,32})?(?:发给|发送|上传|保存|下载|发布|删除|运行|调用|执行)|"
    r"^(?:send|save|publish|upload|download|delete|run|execute)\b", re.I,
)
_CLAUSE_EDGE = ' \t\r\n，,。；;.!！?？'
_CONNECTOR = re.compile(
    r"(?:然后再?|之后再?|接着|并且|并|同时|另外|以及|再|和)(?!次|说|比如)|"
    r"(?<!\w)(?:and(?:\s+then)?|then|also|as well as)\s+", re.I,
)


def _image_clause(clause: str, *, image_model_selected: bool) -> bool:
    head = _BREAK.split(clause, maxsplit=1)[0].strip()
    if _META.search(head):
        return False
    # A beneficiary before the verb: “请为读书会配一张封面图”。
    zh = _ZH_IMAGE_FRAME.sub('', head)
    zh = re.sub(rf"^为[^\n，,。；;]{{1,32}}?(?={_IMAGE_VERB}\s*(?:{_COUNTER}|竖版|横版|方形))", '', zh)
    based_on = _BASED_ON.sub('', zh)
    # 描述在后续片段里，指令本身只剩“生成图片”。
    bare_command = based_on != zh
    zh = based_on
    command = re.match(rf"^{_IMAGE_VERB}\s*(?P<object>.+)$", zh, re.I)
    if command or re.match(rf"^{_COUNTER}", zh):
        obj = command.group('object') if command else zh
        target = _IMAGE_OBJECT.fullmatch(obj)
        if _ZH_NON_IMAGE_OBJECT.match(obj):
            return False
        if target:
            noun, subject = target['noun'], target['subject'].strip()
            if re.fullmatch(_DIAGRAM, noun, re.I):
                return image_model_selected and command is not None
            return (bool(subject) or bare_command) and (command is not None or re.fullmatch(_COUNTER, subject) is None or zh != head)
        drawing = _DRAW_SUBJECT.fullmatch(zh)
        if drawing:
            subject = drawing['subject']
            return not re.search(rf"{_IMAGE_NOUN}|{_DIAGRAM}|(?:怎么|如何|是否|能不能|可不可以|有没有)|(?:提示词|代码|教程|文档|例子|示例|报价|预算|步骤|吗|么)$", subject, re.I)
    en = _EN_FRAME.sub('', head)
    command_en = re.match(r"^(?:generate|create|draw|paint|make|design|render)\s+(?:me\s+)?(.+)$", en, re.I)
    if command_en:
        target_en = _EN_IMAGE_OBJECT.fullmatch(command_en[1])
        if target_en:
            # A bare “Can you generate an image?” asks about capability.
            return not (re.match(r"^(?:please\s+)?(?:can|could|would) you\b", head, re.I)
                        and re.fullmatch(rf"(?:an?\s+)?{target_en['noun']}", command_en[1], re.I))
    return False


_QUESTION = re.compile(r"[?？]|吗|么|呢|还是|是否|怎么|如何|为什么|能不能|可不可以")
# 指令之后的片段若在安排执行顺序或等待用户审阅，说的是“何时做”而不是“画什么”，不能当作画面描述。
_HOLD_WORDS = re.compile(r"先(?!进|锋|生|天|前|驱|知)|之前|之后|然后|等我|等你|等到|等待|确认|通过|同意|批准|草案|草稿|预览|给我看|让我看|审阅|过目|再说|动手")
_NON_VISUAL_WORK = re.compile(
    r"代码|脚本|接口|\bAPI\b|Python|JavaScript|TypeScript|\bSQL\b|分析|统计|计算|翻译|总结|概括|搜索|检索|预算|报价", re.I)


def _other_task(part: str, image_clause) -> bool:
    """判断指令后的片段是否是另一项任务、提问或第二条生图指令，而不是对同一幅画的补充描述。"""
    return bool(_text_clause(part) or _UNSUPPORTED_TASK.match(part) or _QUESTION.search(part)
                or _NON_VISUAL_WORK.search(part) or _HOLD_WORDS.search(part) or image_clause(part))


_CANCEL = re.compile(r"^(?:请|帮我|麻烦你)?\s*(?:取消|停止|终止|撤销|中止)|^(?:不用了|算了)")
_PROMPT_WORK = re.compile(r"提示词|\bprompt\b", re.I)
# “按照下面的描述生成图片”：描述在后面的片段里，这一句只是指令。
_BASED_ON = re.compile(r"^(?:按照?|根据|依据|依照)[^，,：:。；;\n]{0,24}?(?:描述|要求|提示词|内容|说明)[，,]?\s*(?:来|去|再)?\s*")


def image_text_signals(text: str) -> tuple[bool, bool]:
    """返回（用户要求暂缓或附带条件，文字交付）。

    用户已经选择了生图技能，所以不再要求出现“生成/画”等关键词；只有这些明确的非生图信号才拦截。
    暂缓与文字交付的处理方式不同，所以分开返回。
    """
    masked = _QUOTE.sub(lambda match: '\ufffc' * len(match[0]), text.strip())
    if not masked or masked.startswith('\ufffc'):
        return False, True
    head, *rest = [part.strip() for part in _BREAK.split(masked) if part.strip()] or ['']
    parts = (head, *rest)
    deferred = bool(_IMAGE_TIMING_CONSTRAINT.search(masked) or _COST_CONSTRAINT.search(masked)
                    or any(_NO_ACTION.match(part) or _HOLD_WORDS.search(part) for part in parts))
    text_only = bool(_text_clause(head) or _QUESTION.search(masked) or _CANCEL.match(head)
                     or any(_META.match(part) or _UNSUPPORTED_TASK.match(part) or _NON_VISUAL_WORK.search(part)
                            or _PROMPT_WORK.search(part) for part in parts))
    return deferred, text_only


def declines_image_generation(text: str) -> bool:
    """显式图片技能的反向判断：文字是提问、文字任务或暂缓/付费条件时不得提交付费任务。"""
    return any(image_text_signals(text))



def _text_clause(clause: str) -> bool:
    zh = _ZH_FRAME.sub('', clause)
    if _ON_IMAGE.search(zh):
        return False
    return bool(_ZH_TEXT_TASK.match(zh) or _EN_TEXT_TASK.match(_EN_FRAME.sub('', clause)))


_MixedRequest = tuple[str, str, bool]


def _parse_image_request(text: str, *, image_model_selected: bool) -> tuple[ImageIntent, _MixedRequest | None]:
    original = text.strip()
    # Legacy composer input can start a multiline request heading with a stray
    # opening quote. A balanced quotation is never an executable instruction.
    if re.match(r'^[“"「『](?:请|帮我|麻烦|生成|绘制|画)[^\n]+[：:]\s*\n', original) and not _QUOTE.match(original):
        original = original[1:]
    original = re.sub(r"^(?:具体要求如下|要求如下|请按以下要求(?:完成|执行))[：:]\s*", '', original)
    # Keep offsets into the original so callers get the literal visual copy.
    text = _QUOTE.sub(lambda match: '\ufffc' * len(match[0]), original)
    if (not text or text.startswith(('\ufffc', '“', '"', '「', '『', "'", '`', '>'))
            or _IMAGE_TIMING_CONSTRAINT.search(text) or _COST_CONSTRAINT.search(text)):
        return 'text', None

    def image_clause(clause: str) -> bool:
        return _image_clause(clause, image_model_selected=image_model_selected)

    def clause_kind(clause: str) -> str | None:
        clauses = [part.strip() for part in _BREAK.split(clause) if part.strip()]
        if not clauses:
            return None
        head, *qualifiers = clauses
        if _INLINE_CONDITION.search(head):
            return None
        # 中文画面描述可能在逗号后继续，直到姿态描述末尾才出现图片名词。
        if (qualifiers and clause[len(head):].lstrip().startswith(('，', ','))
                and _VISUAL_POSE_WITH_IMAGE.fullmatch(qualifiers[0])
                and re.match(rf"^{_IMAGE_VERB}\s*{_COUNTER}.+", _ZH_IMAGE_FRAME.sub('', head), re.I)
                and not _text_clause(head)):
            head = f'{head} {qualifiers[0]}'
            qualifiers = qualifiers[1:]
        if image_clause(head) and all(_VISUAL_QUALIFIER.fullmatch(part) for part in qualifiers):
            return 'image'
        if not qualifiers and _text_clause(head):
            return 'text'
        return None

    parts = [part.strip() for part in _BREAK.split(text) if part.strip()]
    # An explicit deferral or text-only instruction can override an apparent
    # request. “先给我提示词” alone is a deferral, but not with “再生成…”.
    deferred = False
    for part in parts:
        if _NO_ACTION.match(part) or _META.match(part):
            if re.match(r"^先(?:给|写|提供)", part):
                deferred = True
            else:
                return 'text', None

    # Only an explicit conjunction followed by an actionable clause can split
    # a request; “a poster with a dog and a cat” is one visual description.
    # Bound the number of alternative splits examined in long pasted content.
    connectors = list(islice(_CONNECTOR.finditer(text), 65))
    if len(connectors) > 64:
        return 'text', None
    bounds = []
    start = 0
    for index, match in enumerate(connectors):
        end = connectors[index + 1].start() if index + 1 < len(connectors) else len(text)
        rest = text[match.end():end].lstrip()
        if _NO_ACTION.match(rest) or _META.match(rest.strip(_CLAUSE_EDGE)) or _UNSUPPORTED_TASK.match(rest):
            return 'text', None
        if clause_kind(rest) or _image_clause(rest, image_model_selected=image_model_selected) or _text_clause(rest):
            if text[start:match.start()].rstrip().endswith(('：', ':')):
                return 'text', None
            bounds.append((start, match.start()))
            start = end - len(rest)
    if bounds:
        bounds.append((start, len(text)))
        clauses = [text[left:right].strip(_CLAUSE_EDGE) for left, right in bounds]
        kinds = [clause_kind(clause) for clause in clauses]
        # Every clause must account for all of its qualifiers. An unknown
        # qualifier is not authorization, even after an explicit connector.
        if all(kind == 'image' for kind in kinds) and not deferred:
            return 'direct', None
        if len(kinds) == 2 and set(kinds) == {'image', 'text'} and not _CROSS_LANE.search(text):
            image_index = kinds.index('image')
            replies = [original[left:right].strip(_CLAUSE_EDGE) for left, right in bounds]
            return 'mixed', (replies[1 - image_index], replies[image_index], image_index == 0)
        return 'text', None
    if not deferred and clause_kind(text) == 'image':
        return 'direct', None
    # 明确生图指令之后的片段，只要不是另一项任务、提问或附加条件，就是画面描述，须随提示词完整保留。
    # 这里不能再用画面词白名单：用户写的描述不可穷举，漏掉一个词就会让整句退回文字回答。
    if (not deferred and len(parts) > 1 and image_clause(parts[0])
            and not _INLINE_CONDITION.search(text)
            and not any(_other_task(part, image_clause) for part in parts[1:])):
        return 'direct', None
    # Natural need + explicitly requested visual, not a request buried in prose.
    if len(parts) == 2 and re.search(rf"(?:还?缺|还?少)(?:一?[张幅]){_IMAGE_NOUN}$", parts[0], re.I) and re.fullmatch(rf"(?:帮我|请|麻烦(?:你)?){_IMAGE_VERB}{_COUNTER}{_POLITE_END}", parts[1]):
        return 'direct', None
    return 'text', None


def classify_image_request(text: str, *, image_model_selected: bool = False) -> ImageIntent:
    """Classify explicit current-turn intent, without inferring from attachments or history."""
    if text.startswith(IMAGE_REPEAT_PREFIX) and text.endswith(IMAGE_REPEAT_SUFFIX):
        # The resolver's canonical envelope is not a second task; the subject
        # must still pass the direct-request parser on its own.
        subject = text[len(IMAGE_REPEAT_PREFIX):-len(IMAGE_REPEAT_SUFFIX)]
        intent, _ = _parse_image_request(subject, image_model_selected=True)
        return 'direct' if intent == 'direct' else 'text'
    return _parse_image_request(text, image_model_selected=image_model_selected)[0]


def split_mixed_image_request(text: str, *, image_model_selected: bool = False) -> _MixedRequest | None:
    """Return (text clause, image clause, image first) only for a payable mixed request."""
    return _parse_image_request(text, image_model_selected=image_model_selected)[1]


def image_generation_intent(text: str, *, image_model_selected: bool = False) -> bool:
    return classify_image_request(text, image_model_selected=image_model_selected) == 'direct'


def _operation_selection(selection: dict[str, Any]) -> dict:
    fields = ("profile_id", "profile_revision", "connection_id", "connection_revision", "model_name", "model_protocol")
    public_details = {key: selection[key] for key in ("service_name", "selection_reason") if key in selection} if "service_name" in selection else {}
    return {**{k: selection[k] for k in fields if k in selection}, **public_details,
            **({"stages": {name: {k: stage[k] for k in fields if k in stage} for name, stage in selection["stage_selections"].items()}}
               if selection.get("stage_selections") else {})}


def _read_generation(conn, operation_id: str, conversation_id: int, selection: dict) -> dict | None:
    row = conn.execute("SELECT * FROM chat_image_operations WHERE id=?", (operation_id,)).fetchone()
    if row is None:
        return None
    if row["conversation_id"] != conversation_id:
        raise ModelProviderError("image_operation_conflict", "生图任务不属于当前对话")
    if json.loads(row["selection_json"]) != selection:
        raise ModelProviderError("image_operation_conflict", "生图任务的模型配置版本不匹配")
    if row["status"] == "done":
        result = json.loads(row["result_json"])
        if not isinstance(result, dict):
            raise ValueError("Invalid image operation result")
        return result
    raise ModelProviderError("image_generation_uncertain", "上次生图请求的执行结果尚未确认，已阻止自动重复生成。请查看服务记录后重新发起请求")


def read_generation(operation_id: str, conversation_id: int, selection: dict[str, Any], db_path=None) -> dict | None:
    with connect(db_path) as conn:
        return _read_generation(conn, operation_id, conversation_id, _operation_selection(selection))


@dataclass(frozen=True)
class DirectImageOperation:
    status: Literal["done", "pending", "missing", "conflict", "invalid"]
    receipt: dict[str, Any] | None = None
    message: str = ""


def _read_direct_image_operation(run_id: str, conversation_id: int, selection: dict, db_path=None) -> DirectImageOperation:
    try:
        receipt = read_generation(run_id, conversation_id, public_model_selection(selection), db_path)
    except ModelProviderError as exc:
        status = "pending" if exc.code == "image_generation_uncertain" else "conflict"
        return DirectImageOperation(status, message=str(exc))
    except (TypeError, ValueError):
        return DirectImageOperation("invalid")
    if receipt is None:
        return DirectImageOperation("missing")
    if (
        not isinstance(receipt, dict)
        or not isinstance(receipt.get("content"), str)
        or not receipt.get("assets")
        or any(not isinstance(receipt.get(key), list) or any(not isinstance(item, dict) for item in receipt[key])
               for key in ("assets", "output_blocks"))
        or not isinstance(receipt.get("image_generation_prompt", ""), str)
    ):
        return DirectImageOperation("invalid")
    return DirectImageOperation("done", receipt=receipt)


def read_interrupted_direct_image_operation(run: dict[str, Any], conversation_id: int, db_path=None) -> DirectImageOperation | None:
    """Identify a direct image receipt from the interrupted run's frozen binding."""
    from ..agent.model_binding import is_bound_selection

    if run.get("status") != "interrupted" or run.get("conversation_id") != conversation_id or not run.get("run_id"):
        return None
    selection = run.get("model_selection") or {}
    intent = selection.get("image_intent")
    if run.get("kernel") != "tuantuan" or intent not in (None, "direct"):
        return None
    if intent is None and run.get("route_kind"):
        return None
    operation = _read_direct_image_operation(run["run_id"], conversation_id, selection, db_path)
    if intent == "direct":
        return operation
    # 历史运行以 run ID 记账。只有能够核对原冻结绑定的回执才可恢复。
    if operation.status == "missing":
        return None
    if not (is_bound_selection(selection) and selection.get("model_name") and selection.get("model_protocol")):
        return DirectImageOperation("invalid")
    return operation


def _legacy_direct_image_prompt(text: str) -> bool:
    """Recognize a historical direct image request whose receipt may be missing."""
    # 旧版以此规则直接分流生图，部分提示词与当前的确认规则不同。
    text = text.strip()
    if "\n" in text and re.match(r'^[“"「『](?:请|帮我|麻烦|生成|绘制|画).*[：:]\s*\n', text):
        text = text[1:]
    first = text.split("\n", 1)[0]
    instruction_block = text.split("\n\n", 1)[0]
    if re.search(r"(?:图片|图像)(?:的(?:原理|功能|接口|能力)|功能|接口|能力|是什么|支持吗|怎么用)", first):
        return False
    if re.search(r"(?:图片|图像|插画|海报|壁纸|封面|照片|图)(?:的)?(?:提示词|prompt|原理|教程|代码|费用|价格)", first, re.I):
        return False
    if re.search(r"(?:只(?:要|需)|仅(?:要|需)|先(?:给|写|提供)).{0,12}(?:提示词|prompt)|不要(?:生成|绘制|画).{0,12}(?:图片|图像)", instruction_block, re.I):
        return False
    if re.search(r"(?:图表|思维导图|流程图|时序图|架构图|折线图|柱状图|饼图|Mermaid)", first, re.I) and not re.search(r"图片|图像|插画|海报", first):
        return False
    if re.match(r"^(?:请|帮我)?生成(?:图片|图像)(?:需要|有什么|怎么|是否)", first):
        return False
    instruction = re.sub(r"^(?:(?:请你|请|帮我|帮忙|给我|能不能|可不可以|能否|可以|你能|你可以|麻烦你|麻烦|我想要|我想|我要|用\s*Grok|为我)\s*)+", "", first, flags=re.I)
    if re.fullmatch(r"(?:生成|绘制|画|生图)(?:图片|图像|图)?(?:吗|么)?[?？。！!]*", instruction):
        return False
    if re.match(r"^(?:生成|制作|设计)(?:一(?:个|段|份))?\s*(?:Python|JavaScript|JS|TypeScript|TS)?\s*(?:代码|程序|脚本|接口|教程|文档|提示词|prompt)", instruction, re.I):
        return False
    if re.search(r"\b(?:image|picture|photo|poster)(?:\s+generation)?\s+(?:prompt|code|tutorial)\b", first, re.I):
        return False
    if re.match(r"^(?:(?:please|can you|could you|would you)\s+)*(?:generate|create)\s+(?:an?\s+)?(?:(?:Python|JavaScript|TypeScript)\s+)?(?:code|program|script|tutorial|prompt)\b", first, re.I):
        return False
    if re.fullmatch(r"(?:can|could|would)\s+you\s+(?:generate|create|draw|paint)\s+(?:an?\s+)?(?:images?|pictures?|photos?|illustrations?)\s*[?？]?", first, re.I):
        return False
    return bool(
        re.match(r"^(?:画(?:一|个|张|出|幅)|绘制|(?:生成|制作|做一张|设计).*(?:图片|图像|插画|海报|壁纸|封面|照片|图|banner))", instruction, re.I)
        or re.match(r"^(?:一张|一幅).+(?:图片|图像|插画|海报|壁纸|封面|照片|图)[。！!？?]*$", instruction)
        or re.match(r"^(?:(?:please|can you|could you|would you)\s+)*(?:generate|create|draw|paint)\s+.*\b(?:image|picture|illustration|poster|painting|photo)\b", first, re.I)
    )


def legacy_image_checkpoint_missing(run: dict[str, Any]) -> bool:
    """After a receipt lookup misses, block dispatch for old image-oriented bindings."""
    from ..agent.model_binding import is_bound_selection

    selection = run.get("model_selection") or {}
    if (
        run.get("status") != "interrupted"
        or run.get("kernel") != "tuantuan"
        or run.get("route_kind")
        or run.get("checkpoint") is not None
        or selection.get("image_intent") is not None
    ):
        return False
    if selection.get("selection_reason") in ("image_intent", "image_default"):
        return True
    execute = public_model_selection(selection).get("stage_selections", {}).get("execute") or selection
    model = str(execute.get("model_name") or "")
    protocol = str(execute.get("model_protocol") or "auto")
    base_url = str(execute.get("model_base_url") or "")
    if resolve_model_protocol(model, protocol, base_url) == "images":
        return True
    # 旧版可用默认生图模型提交，即使运行只冻结了普通文本模型。
    return is_bound_selection(execute) and _legacy_direct_image_prompt(run.get("user_content") or "")


def build_direct_image_recovery_result(
    operation: DirectImageOperation, *, run_id: str, model_selection: dict[str, Any],
    platform: str = "local", provider: str | None = None,
) -> AgentRunResult:
    selection = public_model_selection(model_selection)
    attrs = {"provider": provider or selection.get("model_protocol") or "legacy", "platform": platform,
             "rounds": 1, "model_selection": selection}
    if operation.status == "done" and operation.receipt is not None:
        receipt = operation.receipt
        return AgentRunResult(content=receipt["content"], assets=receipt["assets"], output_blocks=receipt["output_blocks"],
                              image_generation_prompt=receipt.get("image_generation_prompt"), **attrs)
    if operation.status == "missing":
        code, message = "chat_image_confirmation_required", "未提交本次图片请求。请确认图片建议或使用图片工作台。"
    elif operation.status == "conflict":
        code, message = "image_operation_conflict", operation.message
    else:
        code = "image_generation_uncertain"
        message = operation.message or "无法确认本次生图结果，系统不会自动重试。"
    event = ToolEvent(round=1, tool_call_id=f"image-{run_id}", tool_name="image_generation", status="failed", message=message)
    return AgentRunResult(content=message, status="failed", error=ToolError(code=code, message=message, retryable=False),
                          stop_reason=code, events=[event], **attrs)


def begin_generation(operation_id: str, conversation_id: int, selection: dict[str, Any], db_path=None,
                     *, agent_run_id: str | None = None) -> dict | None:
    """登记供应商调用或读取原回执。显式生图需在同一事务内核对停止状态。"""
    selection = _operation_selection(selection)
    with connect(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        cached = _read_generation(conn, operation_id, conversation_id, selection)
        if cached is not None:
            return cached
        if agent_run_id is not None and conn.execute(
            "SELECT 1 FROM agent_execution_runs WHERE run_id=? AND conversation_id=? "
            "AND route_kind='image_skill' AND status IN ('running','interrupted') AND cancel_requested=0",
            (agent_run_id, conversation_id),
        ).fetchone() is None:
            raise ModelProviderError("image_run_stopped", "图片任务已在调用前停止。")
        conn.execute("INSERT INTO chat_image_operations (id,conversation_id,selection_json) VALUES (?,?,?)",
                     (operation_id, conversation_id, json_dump(selection)))
    return None


def _root(db_path=None) -> Path:
    return resolve_document_dir(db_path) / "chat-images"


def _confined(root: Path, path: Path) -> Path:
    resolved = path.resolve()
    if not resolved.is_relative_to(root.resolve()) or resolved == root.resolve():
        raise ValueError("图片路径不可用")
    return resolved


def persist_images(operation_id: str, response: ModelResponse, model_name: str, db_path=None, *,
                   prompt: str | None = None, run_started_at: str | None = None) -> dict:
    """保存图片和回执，有对话开始时间时一并记录交付用时。"""
    if not response.images:
        from ..models.openai_responses import IMAGE_NOT_EXECUTED_MESSAGE
        raise ModelProviderError("image_generation_not_executed", IMAGE_NOT_EXECUTED_MESSAGE)
    if len(response.images) > 4:
        raise ModelProviderError("too_many_image_outputs", "服务返回的图片超过单次保存上限（4 张），不会自动重新生成")
    prepared = []
    seen: set[str] = set()
    try:
        for image in response.images:
            if image.item_id in seen:
                raise ValueError("重复的图片输出")
            seen.add(image.item_id)
            encoded = image.base64_data.get_secret_value()
            if len(encoded) > 28_000_000:
                raise ValueError("生成的图片超过 20 MB")
            data = base64.b64decode(encoded, validate=True)
            if len(data) > 20_000_000:
                raise ValueError("生成的图片超过 20 MB")
            with Image.open(BytesIO(data)) as decoded:
                if decoded.format not in {"PNG", "JPEG", "WEBP"} or decoded.width * decoded.height > 40_000_000:
                    raise ValueError("生成图片的格式或尺寸不受支持")
                mime, extension = {"PNG": ("image/png", "png"), "JPEG": ("image/jpeg", "jpg"), "WEBP": ("image/webp", "webp")}[decoded.format]
                width, height = decoded.size
                decoded.verify()
            aid = uuid.uuid4().hex
            asset = {"id": aid, "origin": "generated", "kind": "image", "original_filename": f"生成图片-{len(prepared)+1}.{extension}",
                     "content_type": mime, "size_bytes": len(data), "width": width, "height": height,
                     "sha256": sha256(data).hexdigest(), "parse_status": "parsed", "model_name": model_name}
            prepared.append((image.item_id, asset, data))
    except (ValueError, UnidentifiedImageError, OSError, Image.DecompressionBombError) as exc:
        raise ModelProviderError("invalid_image_output", "生图服务返回的图片无效或过大，未保存；不会自动重新生成") from exc
    written: list[Path] = []
    try:
        with connect(db_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            operation = conn.execute("SELECT * FROM chat_image_operations WHERE id=?", (operation_id,)).fetchone()
            if operation is None:
                raise ValueError("生图任务不存在")
            if operation["status"] == "done":
                return json.loads(operation["result_json"])
            root = _root(db_path)
            if root.is_symlink():
                raise ValueError("图片目录不可用")
            root.mkdir(parents=True, exist_ok=True, mode=0o700)
            root.chmod(0o700)
            for item_id, asset, data in prepared:
                suffix = Path(asset["original_filename"]).suffix
                target = _confined(root, root / f"{asset['id']}{suffix}")
                # Exclusive creation, with restrictive permissions from the start.
                import os
                fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                written.append(target)
                with os.fdopen(fd, "wb") as stream:
                    stream.write(data)
                conn.execute("INSERT INTO chat_image_assets (id,operation_id,conversation_id,provider_item_id,stored_path,metadata_json) VALUES (?,?,?,?,?,?)",
                             (asset["id"], operation_id, operation["conversation_id"], item_id, target.relative_to(resolve_document_dir(db_path)).as_posix(), json_dump(asset)))
            assets = [asset for _, asset, _ in prepared]
            blocks = [{"type": "image", "asset_id": assets[b["index"]]["id"]} if b["type"] == "image" else b for b in response.output_blocks]
            if not blocks:
                blocks = ([{"type": "text", "text": response.content}] if response.content else []) + [{"type": "image", "asset_id": asset["id"]} for asset in assets]
            result = {"content": response.content, "assets": assets, "output_blocks": blocks}
            if prompt:
                result["image_generation_prompt"] = prompt
            if run_started_at is not None:
                # 与图片一同落库，刷新或恢复任务时仍使用首次完成时间。
                result["duration_ms"] = conn.execute(
                    "SELECT CAST(ROUND((julianday('now') - julianday(?)) * 86400000) AS INTEGER)",
                    (run_started_at,),
                ).fetchone()[0]
            conn.execute("UPDATE chat_image_operations SET status='done',result_json=? WHERE id=?", (json_dump(result), operation_id))
    except OSError as exc:
        for path in written:
            path.unlink(missing_ok=True)
        raise ModelProviderError("image_storage_failed", "图片已生成，但本地保存失败。请检查磁盘；不会自动重新生成") from exc
    except Exception:
        for path in written:
            path.unlink(missing_ok=True)
        raise

    # 仅在提交后为发布者自己的工作区预热，跨库调用不向当前用户写入缓存。
    if db_path is not None and resolve_document_dir(db_path) != current_workspace_root():
        return result
    for asset in assets:
        warm_thumbnails(lambda asset_id=asset['id']: asset_file(asset_id, db_path)[0], (480, 1600))
    return result


def with_generation_prompts(messages: list[dict], conversation_id: int, db_path=None) -> list[dict]:
    """Expose the saved request for legacy image replies without reconstructing it."""
    with connect(db_path) as conn:
        rows = conn.execute(
            "SELECT r.assistant_message_id, r.user_content FROM agent_execution_runs r "
            "WHERE r.conversation_id=? AND r.status='completed' AND EXISTS "
            "(SELECT 1 FROM chat_image_assets a WHERE a.conversation_id=r.conversation_id "
            "AND a.message_id=r.assistant_message_id)", (conversation_id,),
        ).fetchall()
    prompts = {row["assistant_message_id"]: row["user_content"].strip() for row in rows}
    for message in messages:
        agent = (message.get("payload") or {}).get("agent")
        if isinstance(agent, dict) and agent.get("assets") and not agent.get("image_generation_prompt"):
            prompt = prompts.get(message["id"])
            if prompt:
                agent["image_generation_prompt"] = prompt
    return messages


def asset_metadata(asset_id: str, db_path=None) -> dict:
    with connect(db_path) as conn:
        row = conn.execute("SELECT * FROM chat_image_assets WHERE id=?", (asset_id,)).fetchone()
    if row is None:
        raise ValueError("生成图片不存在")
    return {**json.loads(row["metadata_json"]), "conversation_id": row["conversation_id"], "message_id": row["message_id"]}


def asset_file(asset_id: str, db_path=None) -> tuple[Path, str, str]:
    with connect(db_path) as conn:
        row = conn.execute("SELECT stored_path,metadata_json FROM chat_image_assets WHERE id=?", (asset_id,)).fetchone()
    if row is None:
        raise ValueError("生成图片不存在")
    path = _confined(_root(db_path), resolve_document_dir(db_path) / row["stored_path"])
    if _root(db_path).is_symlink():
        raise ValueError("图片目录不可用")
    if not path.is_file():
        raise ValueError("生成图片原文件不可用")
    metadata = json.loads(row["metadata_json"])
    return path, metadata["original_filename"], metadata["content_type"]


# 按源路径哈希首位分成 16 个目录，未命中时只清理当前目录。
_THUMBNAILS_PER_BUCKET = 32
_THUMBNAIL_MAX_BYTES = 4 * 1024 * 1024
_WARMUP_POOL = ThreadPoolExecutor(max_workers=1, thread_name_prefix='thumbnail')
_WARMUP_SLOTS = BoundedSemaphore(16)
_THUMBNAIL_LOCK = Lock()
_THUMBNAIL_PENDING: dict[tuple[Path, str], Future[bytes]] = {}


def warm_thumbnails(resolve: Callable[[], Path], sizes: tuple[int, ...]) -> None:
    """在发布者工作区重新授权获取原图并异步预热指定长边，队满或失败时留给下次请求生成。"""
    workspace = current_workspace_root()
    slots = _WARMUP_SLOTS
    if workspace is None or not slots.acquire(blocking=False):
        return

    def warm():
        path = resolve()
        # 各尺寸共用同一源版本，避免将已解码的旧像素写进替换后的文件缓存。
        source = path.stat()
        decoded = cache(partial(_decode_thumbnail, path))
        for size in sizes:
            _thumbnail(path, source, size, workspace, lambda: decoded().copy())

    try:
        task = _WARMUP_POOL.submit(bind_workspace(warm))
    except RuntimeError:
        # 线程池关闭时图片或成果已经发布成功。
        slots.release()
        return
    task.add_done_callback(lambda _: slots.release())


def asset_thumbnail(asset_id: str, db_path=None, *, size: int | None = None) -> bytes:
    """按当前工作区或指定库查找图片，返回限边 WebP，原图不可用时抛出 ValueError。"""
    return image_file_thumbnail(asset_file(asset_id, db_path)[0], size=size, db_path=db_path)


def image_file_thumbnail(path: Path, *, size: int | None = None, db_path=None) -> bytes:
    """为已授权原图返回工作区内缓存的 WebP。size 限制长边，读取失败抛出 OSError 或 ValueError。"""
    return _thumbnail(path, path.stat(), size, resolve_document_dir(db_path), partial(_decode_thumbnail, path))


def _thumbnail(path: Path, source: stat_result, size: int | None, workspace: Path,
               load: Callable[[], Image.Image]) -> bytes:
    bounds = (size, size) if size is not None else (960, 640)
    # 路径和版本信息都折入摘要，避免 Windows 深层工作区下清理文件时超长。
    key = sha256(str(path).encode())
    bucket = key.hexdigest()[0]
    key.update(f'\0{source.st_mtime_ns}:{source.st_size}:{bounds}'.encode())
    name = f'{key.hexdigest()[:32]}.webp'
    # 预热和在线请求仅共享同一工作区、同一源版本和尺寸的结果。锁不覆盖文件读写或编码。
    identity = (workspace, name)
    with _THUMBNAIL_LOCK:
        pending = _THUMBNAIL_PENDING.get(identity)
        if pending is None:
            _THUMBNAIL_PENDING[identity] = future = Future()
    if pending is not None:
        return pending.result()
    try:
        data = _cached_thumbnail(workspace, bucket, name, load, bounds)
        future.set_result(data)
        return data
    except BaseException as exc:
        future.set_exception(exc)
        raise
    finally:
        with _THUMBNAIL_LOCK:
            del _THUMBNAIL_PENDING[identity]


def _cached_thumbnail(workspace, bucket, name, load, bounds) -> bytes:
    try:
        cache = WorkspaceFiles(workspace / '.thumbnails' / bucket, boundary=workspace)
    except (OSError, ValueError):
        return _render_thumbnail(load(), bounds)
    try:
        return cache.read(name, limit=_THUMBNAIL_MAX_BYTES)
    except (OSError, ValueError):
        pass

    data = _render_thumbnail(load(), bounds)
    try:
        cache.write(name, data, limit=_THUMBNAIL_MAX_BYTES)
        entries = [entry for entry in cache.root.glob('*.webp') if entry.name != name]
        if len(entries) >= _THUMBNAILS_PER_BUCKET:
            entries.sort(key=lambda entry: entry.lstat().st_mtime_ns, reverse=True)
            for expired in entries[_THUMBNAILS_PER_BUCKET - 1:]:
                expired.unlink(missing_ok=True)
    except (OSError, ValueError):
        # 缓存写入或清理失败不影响本次预览。
        pass
    return data


def _decode_thumbnail(path: Path) -> Image.Image:
    with Image.open(path) as img:
        if img.width * img.height > 40_000_000:
            raise ValueError("图片尺寸过大")
        from PIL import ImageOps
        return ImageOps.exif_transpose(img)


def _render_thumbnail(img: Image.Image, bounds: tuple[int, int]) -> bytes:
    img.thumbnail(bounds)
    output = BytesIO()
    img.save(output, "WEBP", quality=82)
    return output.getvalue()


def delete_images(
    conversation_id: int,
    *,
    message_cutoff: int | None = None,
    message_before: int | None = None,
    db_path=None,
) -> None:
    clauses = ["conversation_id=?"]
    args: list[object] = [conversation_id]
    if message_cutoff is not None:
        clauses.append("message_id>=?")
        args.append(message_cutoff)
    if message_before is not None:
        clauses.append("message_id<?")
        args.append(message_before)
    with connect(db_path) as conn:
        rows = conn.execute(
            f"SELECT id,operation_id,stored_path FROM chat_image_assets WHERE {' AND '.join(clauses)}",
            args,
        ).fetchall()
        for row in rows:
            path = _confined(_root(db_path), resolve_document_dir(db_path) / row["stored_path"])
            path.unlink(missing_ok=True)
            conn.execute("DELETE FROM chat_image_assets WHERE id=?", (row["id"],))
        # Keep attempt markers on rewind: reconnecting the same paid run must not regenerate.
        if message_cutoff is None and message_before is None:
            conn.execute("DELETE FROM chat_image_operations WHERE conversation_id=?", (conversation_id,))

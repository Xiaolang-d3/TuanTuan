"""解析对话中的显式改图命令，并准备已授权原图的编辑请求。"""
from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Awaitable, Callable
from io import BytesIO

from ..agent.image_selection import bind_image_selection
from ..agent.model_purposes import resolve_purpose_connection
from ..agent.settings import get_agent_settings
from ..attachments.service import get_attachment, get_attachment_download
from ..config import get_settings
from ..db import connect
from ..domain import ModelResponse
from ..models.image_adapters import connection_image_adapter
from ..observability.model_context import model_call_scope
from .image_assets import _COST_CONSTRAINT, _IMAGE_TIMING_CONSTRAINT, _QUOTE, asset_file, asset_metadata
from .image_editing import load_edit_image, png_bytes

# 只接受句首的执行指令。引用、条件、讨论和识图问题都不能授权付费编辑。
_VISUAL = r'(?:图片|图像|照片|海报|画面|图中|图里|背景|前景|颜色|色调|亮度|曝光|对比度|饱和度|光线|光照|阴影|构图|画风|风格|衣服|衣领|头发|天空|水印|人物|主体|这张图|上一张图|原图)'
_EDIT = re.compile(
    r'^(?:(?:请你|请|帮我|麻烦你?|给我)\s*)*'
    r'(?:(?:在|基于|按照|用)?(?:这张|上一张|刚才的|刚生成的|这幅|原)(?:图片|图像|照片|图|画)(?:片)?(?:上|里|中)?[，,：:\s]*)?'
    rf'(?:(?:(?:把|将|给)[^。？?，,；;\n]{{0,40}})?{_VISUAL}[^。？?，,；;\n]{{0,20}}(?:改成|变成|换成|调成|调亮|调暗|改为|换为|替换为|去掉|移除|加上|换一下|换掉|调高|调低|改一下|改得|调得|变得|弄得)|'
    rf'让(?:(?:这张|上一张|刚才的|这幅|原)(?:图片|图像|照片|图|画)|{_VISUAL})[^。？?，,；;\n]{{0,10}}(?:变得|变成|更|再)[^。？?，,；;\n]{{1,20}}|'
    rf'(?:修改|编辑|调整|更换|替换|去掉|移除|擦除|删除|裁剪|裁切|调亮|调暗|模糊|虚化|改变|加深|淡化|放大|缩小|美化|抠出|保留|换)[^。？?，,；;\n]{{0,24}}{_VISUAL}|'
    r'(?:把|将)[^。？?，,；;\n]{1,40}(?:改成|换成|变成|改为|换为|替换为)(?:水彩|卡通|动漫|油画|素描|黑白|透明|[红蓝绿黄紫橙粉黑白灰]色)|'
    r'(?:在图[上里中]|给(?:这张图|图片|照片))[^。？?，,；;\n]{0,20}(?:加上?|添加|画上)|'
    r'(?:please\s+)?(?:edit|change|replace|remove|crop|brighten|darken|blur|recolor)\s+(?:(?:this|the|my|that|previous|last)\s+)?(?:image|picture|photo|background|color|lighting|subject|sky|watermark)\b)', re.I,
)
_DISCUSSION = re.compile(r'[？?]|(?:怎么|如何|为什么|能否|是否|可不可以|能不能|提示词|教程|代码|脚本|网页|文档|这句话|可以吗|行吗|吗[。！!\s]*$|(?:不用|先别|不要|别|暂不)(?:真的|直接|实际)?(?:编辑|修改|改图|执行|动手|改)|只(?:给|写|要)(?:建议|说明|步骤))|\b(?:how to|prompt|tutorial|example|do not edit)\b', re.I)


# 延后执行：“明天再编辑”等说明用户现在并不要求动手。
_DEFER = re.compile(r'(?:晚点|之后|稍后|待会儿?|等会儿?|过会儿?|等一下|明天|明晚|后天|下(?:周|星期|月))\s*再')
# 明确托付给助手的礼貌请求（“能帮我…吗？”）；不含“帮我/给我”的疑问仍视为讨论。
_POLITE = re.compile(r'^(?:请问)?(?:你)?(?:能不能|能否|可不可以|可以|可否|能)(?:请)?(?=帮我|给我)')
_POLITE_TAIL = re.compile(r'(?:吗|嘛)?[？?]?[。！!\s]*$')
# 指向更早图片的位置描述，无法可靠定位时必须让用户重新指定。
_OLDER_IMAGE = re.compile(r'第\s*[一二三四五六七八九十\d]+\s*(?:张|幅|个|版|次)|最早|最初|最开始|更早|之前(?:的|那)|倒数')


def explicit_image_edit(text: str) -> bool:
    """判断用户文本是否直接要求实际修改视觉内容。"""
    text = _QUOTE.sub('□', text.strip())
    polite = _POLITE.match(text)
    if polite:
        text = _POLITE_TAIL.sub('', text[polite.end():])
    return bool(_EDIT.match(text) and not any(pattern.search(text) for pattern in (
        _DISCUSSION, _DEFER, _IMAGE_TIMING_CONSTRAINT, _COST_CONSTRAINT,
    )))


def chat_edit_source(conversation_id: int, attachments: list[dict], text: str = '') -> tuple[dict | None, str]:
    """从本轮已校验附件或当前会话最近成功的助手图中选源，歧义时返回澄清文本。"""
    if attachments:
        images = [item for item in attachments if item['kind'] == 'image']
        if not images:
            return None, ''
        if len(images) != 1:
            return None, '本轮有多张图片，请单独发送需要修改的那一张。'
        attachment = get_attachment(images[0]['id'])
        if not attachment or attachment['conversation_id'] != conversation_id or images[0]['vision_status'] != 'consented':
            raise ValueError('原图附件不可用或未授权模型看图')
        return {'kind': 'attachment', 'id': attachment['id'], 'sha256': attachment['sha256']}, ''
    settings = get_agent_settings()
    rows = []
    if settings['conversation_memory_enabled']:
        with connect() as conn:
            rows = conn.execute('''WITH recent AS (
                SELECT m.id,m.role FROM chat_messages m JOIN conversations c ON c.id=m.conversation_id
                WHERE c.id=? AND m.id>c.context_cutoff_message_id ORDER BY m.id DESC LIMIT ?)
                SELECT a.id,a.message_id,a.metadata_json FROM recent m
                JOIN chat_image_assets a ON a.message_id=m.id AND a.conversation_id=?
                JOIN chat_image_operations o ON o.id=a.operation_id AND o.conversation_id=a.conversation_id
                LEFT JOIN image_studio_tasks t ON t.id=o.id
                WHERE m.role='assistant' AND o.status='done' AND (t.id IS NULL OR t.status='done')
                ORDER BY m.id DESC LIMIT 2''', (conversation_id, settings['context_message_limit'], conversation_id)).fetchall()
    if not rows:
        return None, '请发送需要修改的原图，并勾选“模型看图”。'
    if len(rows) == 2 and _OLDER_IMAGE.search(text):
        return None, '对话里有多张图片，无法确定指的是哪一张，请发送需要修改的那一张原图并勾选“模型看图”。'
    if len(rows) == 2 and rows[0]['message_id'] == rows[1]['message_id']:
        return None, '上次回复有多张图片，请单独发送需要修改的那一张。'
    return {'kind': 'generated', 'id': rows[0]['id'], 'sha256': json.loads(rows[0]['metadata_json'])['sha256']}, ''


def _read_source(source: dict, conversation_id: int) -> bytes:
    if source['kind'] == 'attachment':
        attachment = get_attachment(source['id'])
        if (not get_settings().attachment_vision_enabled or not attachment or attachment['conversation_id'] != conversation_id
                or attachment['kind'] != 'image' or attachment['parse_status'] != 'parsed' or attachment['vision_status'] != 'consented'):
            raise ValueError('原图附件不可用或未授权模型看图')
        original, _, _ = get_attachment_download(source['id'])
        recorded_sha = attachment['sha256']
    elif source['kind'] == 'generated':
        asset = asset_metadata(source['id'])
        if asset['conversation_id'] != conversation_id or asset['message_id'] is None:
            raise ValueError('生成原图不属于当前对话')
        original, _, _ = asset_file(source['id'])
        recorded_sha = asset['sha256']
    else:
        raise ValueError('无法识别原图来源')
    data = original if isinstance(original, bytes) else original.read_bytes()
    if recorded_sha != source['sha256'] or hashlib.sha256(data).hexdigest() != recorded_sha:
        raise ValueError('原图内容已发生变化，请重新发送原图')
    with load_edit_image(BytesIO(data)) as image:
        return png_bytes(image)


def prepare_chat_edit(source: dict, conversation_id: int, operation_id: str, prompt: str) -> tuple[dict, Callable[[], Awaitable[ModelResponse]]]:
    """校验已绑定的原图和外发授权，返回图片连接及一次编辑调用；来源失效时抛出 ValueError。"""
    try:
        image_data = _read_source(source, conversation_id)
    except ValueError:
        raise
    except Exception as exc:
        # 文件、图片解码和远端对象存储各有异常类型；都发生在提交模型之前。
        raise ValueError('原图读取失败，请重新发送原图') from exc
    connection = (bind_image_selection('image.edit', None, asset_id=source['id'], comparison_key=None, resolver=resolve_purpose_connection)
                  if source['kind'] == 'generated' else resolve_purpose_connection('image', action='image_edit'))
    adapter = connection_image_adapter(connection)
    adapter.size_for_wire('edit', 'auto')

    async def render() -> ModelResponse:
        with model_call_scope(connection, run_id=operation_id, stage='image.edit'):
            async with adapter.open_editor(connection) as provider:
                return await provider.edit_image(image_data, prompt)

    return connection, render

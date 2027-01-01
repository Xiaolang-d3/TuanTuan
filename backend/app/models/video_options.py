"""视频生成目录与提交入口共享的参数约束。"""
from __future__ import annotations

import re
from urllib.parse import urlsplit
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from ..model_protocol import video_wire_protocol

VideoAspectRatio = Literal['16:9', '9:16', '1:1', '21:9', '9:21', '4:3', '3:4']
RUNWAY_SIZES = {
    '16:9': '1280:720', '9:16': '720:1280', '1:1': '960:960', '21:9': '1584:672',
    '4:3': '1104:832', '3:4': '832:1104', '9:21': '672:1584',
}
VideoResolution = Literal['2k', '480p', '720p', '768p', '1080p', '4k']
SizeFormat = Literal['pixels', 'size', 'resolution', 'auto']


class _VideoOptions(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    modes: list[Literal['text_to_video', 'image_to_video']] = Field(default=['text_to_video', 'image_to_video'], min_length=1, max_length=2)
    aspectRatios: list[Literal['16:9', '9:16', '1:1']] = Field(default=['16:9', '9:16', '1:1'], min_length=1, max_length=3)
    durations: list[Annotated[int, Field(ge=2, le=30)]] = Field(default=[4, 5], min_length=1, max_length=29)
    resolutions: list[Literal['480p', '720p', '768p', '1080p', '4k']] = Field(default=['720p', '1080p'], min_length=1, max_length=5)
    supportsEndFrame: bool = False
    supportsAudio: bool = False
    supportsMotionLevel: bool = False
    sizeFormat: SizeFormat = 'pixels'


def validate_video_override(value: object) -> dict:
    """校验手动配置或服务声明，仅返回显式字段。无效组合抛出 ValueError。"""
    try:
        fields = _VideoOptions.model_validate(value).model_dump(exclude_unset=True)
    except ValidationError as exc:
        raise ValueError('视频参数无效，请检查分辨率、比例、时长和生成模式') from exc
    for key, items in fields.items():
        if isinstance(items, list):
            fields[key] = list(dict.fromkeys(items))
    resolutions = fields.get('resolutions', [])
    if fields.get('sizeFormat') == 'pixels' and set(resolutions) - {'720p', '1080p'}:
        raise ValueError('像素尺寸映射仅支持 720p、1080p，请调整尺寸格式')
    if fields.get('sizeFormat') == 'auto' and len(resolutions) > 1:
        raise ValueError('沿用服务默认尺寸时只能指定一个分辨率')
    return fields


# 内置适配的 FastAIToken 型号带网关后缀，界面改用展示名；其余型号继续显示接口名。
_DISPLAY_NAMES = {
    'kling-2.5-time': '可灵 2.5', 'kling-3.0-time': '可灵 3.0', 'kling-3.0-audio-time': '可灵 3.0 有声',
    'kling-4.0-time': '可灵 4.0', 'seedance-2.6-time': 'Seedance 2.6',
    'hseedance-2.0-lite-time': 'H-Seedance 2.0 Lite', 'veo3.1-time': 'Veo 3.1',
}


def video_display_name(model_name: str) -> str | None:
    """返回内置适配型号的展示名，没有时返回 None，调用方继续使用接口型号名。"""
    return _DISPLAY_NAMES.get(model_name)


def _fastaitoken_options(model_name: str) -> dict | None:
    if model_name == 'kling-2.5-time':
        return {'durations': [5], 'endFrameResolution': '1080p'}
    if model_name in {'kling-3.0-time', 'kling-3.0-audio-time', 'kling-4.0-time'}:
        return {'durations': list(range(3, 31 if model_name == 'kling-4.0-time' else 16)),
                'nativeAudio': model_name != 'kling-3.0-time'}
    ratios = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']
    if model_name == 'seedance-2.6-time':
        return {'durations': list(range(4, 31)), 'supportsAudio': True,
                'resolutions': ['720p', '1080p', '4k'], 'aspectRatios': ratios}
    if model_name == 'hseedance-2.0-lite-time':
        return {'durations': list(range(4, 16)), 'supportsOmni': True,
                'resolutions': ['768p', '480p', '1080p', '2k', '4k'], 'aspectRatios': ratios}
    return None


def resolve_video_options(model_name: str, parameters: dict, discovery: dict | None, base_url: str = '', protocol: str = 'auto', *, personal: bool = True) -> dict:
    """由模型名、目录声明和已校验的用户配置解析工作台及运行时使用的参数；内置型号附带 displayName。"""
    options = _resolve_options(model_name, parameters, discovery, base_url, protocol, personal=personal)
    display = video_display_name(model_name)
    return {**options, 'displayName': display} if display else options


def _resolve_options(model_name: str, parameters: dict, discovery: dict | None, base_url: str, protocol: str, *, personal: bool) -> dict:
    name = model_name.lower().split('/')[-1]
    options = _VideoOptions().model_dump()
    source = 'default'
    host = urlsplit(base_url).hostname
    # 官方模型的输入类型和尺寸编码不能被兼容网关的通用覆盖项改写。
    wire = video_wire_protocol(model_name, protocol, base_url)
    if host == 'api.openai.com' and re.fullmatch(r'sora-2(?:-pro)?(?:-\d{4}-\d{2}-\d{2})?', name):
        options['unavailableReason'] = 'OpenAI 已停用 Sora 视频接口，请切换模型。'
    if host == 'generativelanguage.googleapis.com' and name in {
        'veo-3.1-generate-preview', 'veo-3.1-fast-generate-preview', 'veo-3.1-lite-generate-preview',
    }:
        options['unavailableReason'] = 'Gemini API 的 Veo 3.1 预览版已停用，请切换模型。'
    # 只有个人主站连接上的指定模型可逐次授权使用独立视频网关。
    shared = (personal and wire == 'openai_videos' and base_url.rstrip('/') == 'https://www.fastaitoken.com/v1'
              and model_name in {'kling-2.5-time', 'kling-3.0-audio-time', 'kling-4.0-time',
                                 'hseedance-2.0-lite-time', 'veo3.1-time'})
    if shared or wire == 'fastaitoken':
        if model_name == 'veo3.1-time':
            return {**options, 'source': 'builtin', 'fixedParameters': True,
                    'unavailableReason': 'FastAIToken 视频网关尚未确认支持 veo3.1-time，请切换模型。'}
        model_options = _fastaitoken_options(model_name)
        if model_options:
            if shared:
                options['requiresFastAITokenGateway'] = True
            return {**options, **model_options, 'source': 'builtin', 'fixedParameters': True,
                    'sizeFormat': 'resolution', 'publicMediaUpload': True,
                    'supportsEndFrame': True, 'followsFirstFrame': True}
        if wire == 'fastaitoken':
            return {**options, 'source': 'builtin', 'fixedParameters': True,
                    'unavailableReason': '当前 FastAIToken 型号尚未适配，请选择已支持的可灵或 Seedance 型号。'}
    if wire == 'minimax':
        return {**options, 'source': 'builtin', 'fixedParameters': True, 'durations': list(range(4, 16)),
                'resolutions': ['768p', '480p', '2k'], 'aspectRatios': ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
                'supportsEndFrame': True, 'supportsAudio': True, 'followsFirstFrame': True, 'sizeFormat': 'resolution'}
    if wire == 'wan':
        global_region = any(region in host for region in ('.us-east-1.', '.eu-central-1.', '.cn-hongkong.'))
        durations, resolutions = {
            'wan2.2-t2v-plus': ([5], ['480p', '1080p']),
            'wan2.5-t2v-preview': ([5, 10], ['720p', '480p', '1080p']),
            'wan2.6-t2v': ([5, 10, 15] if global_region else list(range(2, 16)), ['720p', '1080p']),
            'wan2.7-t2v': (list(range(2, 16)), ['720p', '1080p']),
        }[name]
        return {**options, 'source': 'builtin', 'fixedParameters': True, 'modes': ['text_to_video'],
                'durations': durations, 'resolutions': resolutions, 'nativeAudio': name != 'wan2.2-t2v-plus',
                'sizeFormat': 'resolution'}
    if wire in {'runway', 'kling', 'luma'}:
        options.update(source='builtin', fixedParameters=True)
    if wire == 'runway':
        options.update(resolutions=['720p'], aspectRatios=['16:9', '9:16'])
        if name == 'klingo3_pro':
            # 参考视频决定最终时长与画幅，界面默认值不发送至上游。
            options.update(modes=['image_to_video'], supportsReferenceVideo=True, resolutions=['1080p'],
                           aspectRatios=['16:9'], durations=[5], sizeFormat='auto')
        if name == 'gen4_turbo':
            options.update(modes=['image_to_video'], durations=list(range(2, 11)), aspectRatios=list(RUNWAY_SIZES)[:-1])
        if name == 'gen4.5':
            options.update(durations=list(range(2, 11)), imageAspectRatios=list(RUNWAY_SIZES))
        return options
    if wire == 'kling':
        return {**options, 'durations': [5, 10], 'supportsEndFrame': True, 'sizeFormat': 'resolution'}
    if wire == 'luma':
        # Ray 首帧须使用公开 URL，工作台不公开托管用户上传的素材。
        return {**options, 'modes': ['text_to_video'], 'durations': [5, 9], 'resolutions': ['720p', '1080p', '4k'],
                'sizeFormat': 'resolution'}
    if name == 'minimax-h3':
        # 已知该服务仅接受 768P，未声明传输格式时留给服务选择，避免发送不兼容的像素值。
        options.update(resolutions=['768p'], sizeFormat='auto', aspectRatios=['16:9'])
        source = 'builtin' if host == 'cf.api.fan' else 'inferred'
    elif name in ('sora-2', 'sora-2-pro') and host == 'api.openai.com':
        options.update(durations=[4, 8, 12], aspectRatios=['16:9', '9:16'])
        if name == 'sora-2':
            options.update(resolutions=['720p'])
        source = 'builtin'
    elif name.startswith('veo'):
        source = 'inferred'
        options.update(durations=[8, 4, 6], aspectRatios=['16:9', '9:16'], supportsEndFrame=True, supportsAudio='veo-2' not in name)
    elif name.startswith('kling'):
        source = 'inferred'
        options.update(durations=[5, 10], supportsEndFrame=True, supportsMotionLevel=True)
    elif re.match(r'wan[-_.]?\d', name):
        source = 'inferred'
        options.update(resolutions=['720p'], aspectRatios=['16:9', '9:16'], supportsEndFrame='flf2v' in name)
        if 'i2v' in name or 'flf2v' in name:
            options.update(modes=['image_to_video'])
        if 't2v' in name:
            options.update(modes=['text_to_video'])
    elif 'sora' in name:
        source = 'inferred'
        # 兼容网关沿用原有时长，官方接口的限制不适用于所有同名模型。
        options.update(durations=[5, 10], supportsAudio=True)
    elif 'end-frame' in name or 'flf2v' in name:
        options.update(supportsEndFrame=True)
        source = 'inferred'

    # 声明可以只覆盖一部分字段。分辨率变化时不能沿用不适用的旧尺寸编码。
    for origin, patch in [('provider', (discovery or {}).get('video_options')), ('manual', (parameters or {}).get('video'))]:
        if not patch:
            continue
        source = origin
        options.update(patch)
        if 'sizeFormat' in patch and 'resolutions' not in patch:
            if patch['sizeFormat'] == 'pixels' and set(options['resolutions']) - {'720p', '1080p'}:
                options['resolutions'] = ['720p', '1080p']
            if patch['sizeFormat'] == 'auto':
                options['resolutions'] = options['resolutions'][:1]
        if 'resolutions' in patch and 'sizeFormat' not in patch:
            if options['sizeFormat'] == 'pixels' and set(options['resolutions']) - {'720p', '1080p'}:
                options['sizeFormat'] = 'resolution'
            if options['sizeFormat'] == 'auto' and len(options['resolutions']) > 1:
                options['sizeFormat'] = 'resolution'
    if 'image_to_video' not in options['modes']:
        options['supportsEndFrame'] = False
    # 跨域凭据路由和混合素材上传能力只能由内置适配声明。
    options.pop('requiresFastAITokenGateway', None)
    options.pop('supportsOmni', None)
    return {**options, 'source': source}

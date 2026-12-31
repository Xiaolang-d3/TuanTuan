"""Async video generation providers with strict SSRF and billing boundaries."""
from __future__ import annotations

import base64
import re
from dataclasses import dataclass
from time import perf_counter
from typing import Any, Literal
from urllib.parse import quote, urljoin, urlsplit

import httpx

from .video_options import RUNWAY_SIZES, SizeFormat, VideoAspectRatio, VideoResolution
from ..model_connection import normalize_api_root
from ..model_network import PublicModelTransport, hosted_models, model_address_error, model_http_client, validate_public_model_url
from ..model_protocol import VideoWireProtocol, video_wire_protocol
from ..observability.model_monitor import record_model_service_event
from ..redaction import redact_secrets, remember_secret

MAX_VIDEO_BYTES = 256 * 1024 * 1024

_OPENAI_VIDEO_SIZES: dict[tuple[str, str], str] = {
    ("16:9", "720p"): "1280x720",
    ("16:9", "1080p"): "1792x1024",
    ("9:16", "720p"): "720x1280",
    ("9:16", "1080p"): "1024x1792",
    ("1:1", "720p"): "720x720",
    ("1:1", "1080p"): "1024x1024",
}

_EXT_BY_MIME = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/webp": ".webp",
    "video/mp4": ".mp4",
    "audio/mpeg": ".mp3",
    "audio/wav": ".wav",
}


class VideoRequestError(ValueError):
    """Explicit provider failure separating definite rejections from uncertain outcomes."""

    def __init__(self, code: str, message: str, *, definitely_rejected: bool) -> None:
        super().__init__(redact_secrets(message))
        self.code = code
        self.definitely_rejected = definitely_rejected


@dataclass(frozen=True)
class VideoFrameInput:
    data: bytes
    mime_type: str


@dataclass(frozen=True)
class VideoGenerationParams:
    """视频生成参数。首尾帧、单段 MP4 编辑和有序混合参考素材互斥。"""

    mode: Literal["text_to_video", "image_to_video"]
    prompt: str
    negative_prompt: str = ""
    aspect_ratio: VideoAspectRatio = "16:9"
    duration_sec: int = 5
    resolution: VideoResolution = "720p"
    size_format: SizeFormat = "pixels"
    with_audio: bool = False
    motion_level: str | None = None
    seed: str = ""
    first_frame: VideoFrameInput | None = None
    last_frame: VideoFrameInput | None = None
    reference_video: bytes | None = None
    request_id: str = ''
    omni_media: tuple[VideoFrameInput, ...] = ()


@dataclass(frozen=True)
class UpstreamVideoCreate:
    job_id: str
    status: Literal["queued", "running"]
    progress: int = 0


@dataclass(frozen=True)
class UpstreamVideoStatus:
    status: Literal["queued", "running", "done", "failed", "cancelled"]
    progress: int = 0
    download_url: str | None = None
    inline_bytes: bytes | None = None
    mime_type: str | None = None
    error: str | None = None


def _origin_key(url: str) -> tuple[str, str, int | None] | None:
    try:
        parsed = urlsplit(url)
    except ValueError:
        return None
    if not parsed.scheme or not parsed.hostname:
        return None
    scheme = parsed.scheme.lower()
    port = parsed.port or (443 if scheme == "https" else 80 if scheme == "http" else None)
    return (scheme, parsed.hostname.lower(), port)


def _validate_download_target(url: str) -> None:
    if any(ord(ch) <= 32 or ord(ch) == 127 for ch in url):
        raise VideoRequestError("invalid_video_url", "视频下载地址包含非法字符", definitely_rejected=False)
    try:
        parsed = urlsplit(url)
    except ValueError as exc:
        raise VideoRequestError("invalid_video_url", "视频下载地址格式无效", definitely_rejected=False) from exc
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
        raise VideoRequestError("invalid_video_url", "视频下载地址必须是有效的 HTTP/HTTPS 地址", definitely_rejected=False)
    if parsed.username is not None or parsed.password is not None:
        raise VideoRequestError("invalid_video_url", "视频下载地址不能包含账号或密码", definitely_rejected=False)
    if hosted_models():
        try:
            validate_public_model_url(url)
        except ValueError as exc:
            raise VideoRequestError("unsafe_model_address", str(exc), definitely_rejected=False) from exc


async def _download_video_url(
    url: str,
    *,
    api_headers: dict[str, str],
    same_origin_root: str,
    transport: httpx.AsyncBaseTransport | None = None,
    max_bytes: int = MAX_VIDEO_BYTES,
    secret: str = "",
) -> tuple[bytes, str]:
    """Download video bytes safely, stripping API credentials on cross-origin URLs or redirects."""
    root_origin = _origin_key(same_origin_root)
    current_url = url
    timeout = httpx.Timeout(120, connect=15)
    client_kwargs: dict[str, Any] = {"timeout": timeout, "follow_redirects": False}
    if transport is not None:
        client_kwargs["transport"] = transport
    client_factory = (
        (lambda: httpx.AsyncClient(**client_kwargs))
        if transport is not None
        else (lambda: model_http_client(**client_kwargs))
    )

    try:
        async with client_factory() as client:
            for hop in range(3):
                _validate_download_target(current_url)
                headers = dict(api_headers) if (root_origin and _origin_key(current_url) == root_origin) else {}
                async with client.stream("GET", current_url, headers=headers) as response:
                    if 300 <= response.status_code < 400 and response.headers.get("location"):
                        if hop >= 2:
                            raise VideoRequestError("video_download_failed", "视频下载重定向次数过多，请稍后查询状态", definitely_rejected=False)
                        current_url = urljoin(current_url, response.headers["location"])
                        continue
                    response.raise_for_status()
                    declared = response.headers.get("content-length", "")
                    if declared.isdigit() and int(declared) > max_bytes:
                        raise VideoRequestError("video_download_too_large", "生成的视频体积超过 256 MB 限制", definitely_rejected=False)
                    buf = bytearray()
                    async for chunk in response.aiter_bytes():
                        buf.extend(chunk)
                        if len(buf) > max_bytes:
                            raise VideoRequestError("video_download_too_large", "生成的视频体积超过 256 MB 限制", definitely_rejected=False)
                    if not buf:
                        raise VideoRequestError("video_download_failed", "服务返回的生成视频内容为空", definitely_rejected=False)
                    mime = (response.headers.get("content-type") or "video/mp4").split(";", 1)[0].strip().lower()
                    return bytes(buf), mime
    except VideoRequestError:
        raise
    except (httpx.HTTPError, ValueError) as exc:
        policy = model_address_error(exc)
        if policy is not None:
            raise VideoRequestError(policy.code, str(policy), definitely_rejected=False) from exc
        msg = redact_secrets(f"视频下载失败（{type(exc).__name__}），请稍后查询任务状态")
        if secret:
            msg = msg.replace(secret, "[REDACTED]")
        raise VideoRequestError("video_download_failed", msg, definitely_rejected=False) from exc

    raise VideoRequestError("video_download_failed", "视频下载未返回有效响应", definitely_rejected=False)


def _extract_error_message(response: httpx.Response, secret: str) -> str:
    detail = ""
    try:
        payload = response.json()
        if isinstance(payload, dict):
            err = payload.get("error", payload)
            if isinstance(err, dict):
                detail = str(err.get("message") or err.get("detail") or err.get("status") or err.get("code") or "")
            elif isinstance(err, str):
                detail = err
    except Exception:
        detail = ""
    if not detail:
        try:
            detail = response.text[:240]
        except Exception:
            detail = ""
    cleaned = redact_secrets(detail.strip())
    if secret:
        cleaned = cleaned.replace(secret, "[REDACTED]")
    return cleaned


def _map_http_status_error(exc: httpx.HTTPStatusError, secret: str, *, route_hint: str) -> VideoRequestError:
    status = exc.response.status_code
    detail = _extract_error_message(exc.response, secret)
    if status in {401, 403}:
        return VideoRequestError("authentication_failed", "视频模型认证失败，请检查 API Key 权限或服务配置", definitely_rejected=True)
    if status in {404, 405}:
        suffix = f"：{detail}" if detail else ""
        return VideoRequestError("route_not_found", f"当前模型服务不支持{route_hint}（{status}）{suffix}", definitely_rejected=True)
    if status in {408, 429} or status >= 500:
        suffix = f"：{detail}" if detail else ""
        return VideoRequestError("provider_transient", f"视频服务暂未确认响应（{status}）{suffix}", definitely_rejected=False)
    suffix = f"：{detail}" if detail else ""
    if status in (400, 422) and any(key in suffix.lower() for key in ('size', 'resolution', 'duration', 'seconds', 'aspect_ratio', '分辨率', '时长', '比例')):
        suffix += '。请在模型设置中核对视频参数和尺寸传参方式。'
    return VideoRequestError("provider_rejected", f"视频生成请求被服务拒绝（{status}）{suffix}", definitely_rejected=True)


def _clamp_progress(value: Any, fallback: int = 0) -> int:
    try:
        num = int(float(value))
    except (TypeError, ValueError):
        return fallback
    return max(0, min(100, num))


class _BaseVideoProvider:
    protocol: VideoWireProtocol

    def __init__(
        self,
        *,
        api_key: str,
        model: str,
        base_url: str,
        headers: dict[str, str],
        timeout: float = 60,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._model = model
        self._secret = api_key
        if api_key:
            remember_secret(api_key)
        self._base_url = base_url
        self._auth_headers = dict(headers)
        client_kwargs: dict[str, Any] = {"headers": headers, "timeout": timeout}
        if transport is not None:
            client_kwargs["transport"] = transport
            self._client = httpx.AsyncClient(**client_kwargs)
        else:
            self._client = model_http_client(**client_kwargs)
        self._transport = transport

    async def aclose(self) -> None:
        await self._client.aclose()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        await self.aclose()

    def _record(self, request_kind: str, started_at: float, *, status: str = "success", error_code: str = "") -> None:
        try:
            record_model_service_event(
                request_kind=request_kind,
                status=status,
                error_code=error_code,
                latency_ms=round((perf_counter() - started_at) * 1000),
                model_name=self._model,
                base_url=self._base_url,
                protocol=self.protocol,
            )
        except Exception:
            pass


class OpenAIVideosProvider(_BaseVideoProvider):
    """OpenAI `/v1/videos` async video generation provider."""

    protocol: VideoWireProtocol = "openai_videos"

    def __init__(
        self,
        *,
        api_key: str,
        model: str,
        base_url: str | None = None,
        timeout: float = 60,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        if not api_key:
            raise VideoRequestError("credential_missing", "启用视频生成前请先配置 API Key", definitely_rejected=True)
        normalized = normalize_api_root(base_url or "", "images")
        super().__init__(
            api_key=api_key,
            model=model,
            base_url=normalized,
            headers={"Authorization": f"Bearer {api_key}"},
            timeout=timeout,
            transport=transport,
        )

    async def create_video(self, params: VideoGenerationParams) -> UpstreamVideoCreate:
        started_at = perf_counter()
        prompt_text = f"{params.prompt}\nAvoid: {params.negative_prompt}" if params.negative_prompt else params.prompt
        multipart: list[tuple[str, tuple[str | None, Any, str | None] | tuple[str | None, Any]]] = [
            ("model", (None, self._model)),
            ("prompt", (None, prompt_text)),
            ("seconds", (None, str(params.duration_sec))),
        ]
        if params.size_format == 'pixels':
            multipart.append(('size', (None, _OPENAI_VIDEO_SIZES[params.aspect_ratio, params.resolution])))
        if params.size_format in ('size', 'resolution'):
            multipart.append((params.size_format, (None, params.resolution.upper())))
        if params.size_format != 'pixels' and (params.size_format != 'auto' or params.aspect_ratio != '16:9'):
            multipart.append(('aspect_ratio', (None, params.aspect_ratio)))
        if params.with_audio:
            multipart.append(('with_audio', (None, 'true')))
        if params.motion_level:
            multipart.append(('motion_level', (None, params.motion_level)))
        if params.last_frame:
            ext = _EXT_BY_MIME[params.last_frame.mime_type]
            multipart.append(('last_frame', (f'last_frame{ext}', params.last_frame.data, params.last_frame.mime_type)))
        if params.first_frame is not None:
            ext = _EXT_BY_MIME.get(params.first_frame.mime_type, ".png")
            multipart.append(("input_reference", (f"first_frame{ext}", params.first_frame.data, params.first_frame.mime_type)))

        try:
            response = await self._client.post(f"{self._base_url}/videos", files=multipart)
            response.raise_for_status()
            payload = response.json()
            if not isinstance(payload, dict):
                raise ValueError("expected JSON object")
            job_id = str(payload.get("id") or payload.get("video_id") or "").strip()
            if not job_id:
                raise VideoRequestError("invalid_provider_response", "视频服务未返回有效任务编号", definitely_rejected=False)
            raw_status = str(payload.get("status") or "queued").lower()
            status: Literal["queued", "running"] = "running" if raw_status in {"in_progress", "processing", "running"} else "queued"
            progress = _clamp_progress(payload.get("progress"), 5 if status == "running" else 0)
            self._record("video_create", started_at)
            return UpstreamVideoCreate(job_id=job_id, status=status, progress=progress)
        except VideoRequestError as exc:
            self._record("video_create", started_at, status="error", error_code=exc.code)
            raise
        except httpx.HTTPStatusError as exc:
            mapped = _map_http_status_error(exc, self._secret, route_hint=" OpenAI Videos（/videos）接口")
            self._record("video_create", started_at, status="error", error_code=mapped.code)
            raise mapped from exc
        except (httpx.HTTPError, ValueError) as exc:
            policy = model_address_error(exc)
            mapped = (
                VideoRequestError(policy.code, str(policy), definitely_rejected=False)
                if policy is not None
                else VideoRequestError("service_unavailable", "视频服务连接异常，提交状态未确认；请稍后核对任务", definitely_rejected=False)
            )
            self._record("video_create", started_at, status="error", error_code=mapped.code)
            raise mapped from exc

    async def poll_video(self, job_id: str) -> UpstreamVideoStatus:
        try:
            response = await self._client.get(f"{self._base_url}/videos/{quote(job_id, safe='')}")
            response.raise_for_status()
            payload = response.json()
            if not isinstance(payload, dict):
                raise ValueError("expected JSON object")
        except httpx.HTTPStatusError as exc:
            raise _map_http_status_error(exc, self._secret, route_hint="视频状态查询") from exc
        except (httpx.HTTPError, ValueError) as exc:
            policy = model_address_error(exc)
            if policy is not None:
                raise VideoRequestError(policy.code, str(policy), definitely_rejected=False) from exc
            raise VideoRequestError("poll_unavailable", "查询视频任务状态时连接失败", definitely_rejected=False) from exc

        raw_status = str(payload.get("status") or "running").strip().lower()
        error_obj = payload.get("error")
        error_msg = (
            str(error_obj.get("message") or error_obj.get("detail") or error_obj.get("code") or "")
            if isinstance(error_obj, dict)
            else str(error_obj or "")
        ).strip()
        if raw_status in {"failed", "error"}:
            return UpstreamVideoStatus(
                status="failed",
                progress=_clamp_progress(payload.get("progress"), 0),
                error=redact_secrets(error_msg) or "上游视频生成失败",
            )
        if raw_status in {"cancelled", "canceled"}:
            return UpstreamVideoStatus(status="cancelled", progress=_clamp_progress(payload.get("progress"), 0))
        if raw_status in {"completed", "succeeded", "done"}:
            inline_bytes = None
            b64 = payload.get("b64_json") or payload.get("video_b64")
            if isinstance(b64, str) and b64:
                inline_bytes = base64.b64decode(b64)
            download_url = payload.get("url") or payload.get("video_url") or payload.get("download_url")
            return UpstreamVideoStatus(
                status="done",
                progress=100,
                download_url=str(download_url) if isinstance(download_url, str) and download_url else None,
                inline_bytes=inline_bytes,
            )
        mapped: Literal["queued", "running"] = "queued" if raw_status in {"queued", "pending", "submitted"} else "running"
        return UpstreamVideoStatus(
            status=mapped,
            progress=_clamp_progress(payload.get("progress"), 5 if mapped == "queued" else 25),
        )

    async def download_video(self, job_id: str, download_url: str | None = None) -> tuple[bytes, str]:
        target = download_url or f"{self._base_url}/videos/{quote(job_id, safe='')}/content"
        return await _download_video_url(
            target,
            api_headers=self._auth_headers,
            same_origin_root=self._base_url,
            transport=self._transport,
            secret=self._secret,
        )

    async def cancel_video(self, job_id: str) -> None:
        try:
            await self._client.delete(f"{self._base_url}/videos/{quote(job_id, safe='')}")
        except httpx.HTTPError:
            return


_FASTAI_HINTS = {
    'missing_api_key': '请配置视频生成分组的密钥',
    'invalid_api_key': '密钥无效，请核对视频生成分组的密钥',
    'api_key_disabled': '密钥已停用', 'account_disabled': '账号已停用',
    'api_key_expired': '密钥已过期', 'api_key_ip_restricted': '请核对服务端出口 IP 白名单',
    'api_key_group_unavailable': '请核对密钥所属的视频生成分组是否可用',
    'subscription_invalid': '请检查套餐有效期', 'subscription_media_unavailable': '请检查套餐的视频生成权限与剩余次数',
    'insufficient_balance': '余额不足', 'subscription_quota_exceeded': '套餐额度已用完',
    'api_key_quota_exhausted': '密钥额度已用完', 'reference_media_unavailable': '素材链接不可用，请重新上传',
    'unsupported_model': '请核对模型名称和可用性', 'unsupported_mode': '请核对生成模式与素材数量',
    'invalid_image_count': '请检查参考图片数量', 'invalid_image_url': '请重新上传参考图片',
    'invalid_video_count': '请检查参考视频数量', 'invalid_video_url': '请重新上传参考视频',
    'invalid_audio_count': '请检查参考音频数量', 'invalid_audio_url': '请重新上传参考音频',
    'resolution_unavailable': '当前分辨率暂不可用，请切换分辨率',
    'content_policy_violation': '请检查提示词和素材是否符合内容要求',
    'invalid_resolution': '请核对分辨率',
    'invalid_ratio': '请核对画面比例', 'invalid_duration': '请核对视频时长',
    'idempotency_conflict': '请求编号已被使用，请核对原任务',
    'model_unavailable': '模型暂不可用', 'pricing_unavailable': '模型尚未配置价格',
    'settlement_reserve_failed': '预扣失败，请核对模型名称和计费设置',
}


def _fastai_error(response: httpx.Response, payload: dict, stage: str) -> VideoRequestError:
    # 上游原文可能包含出口 IP、签名地址或密钥，只展示已知原因。
    error = payload.get('error')
    code = str(error.get('code') if isinstance(error, dict) else payload.get('error_code'))
    status = response.status_code
    hint = _FASTAI_HINTS.get(code) or {
        401: '请核对视频生成分组的密钥', 403: '请检查分组、IP 白名单和套餐权限',
        429: '服务限流，请稍后再试', 400: '请核对模型参数和参考素材',
    }.get(status, '请在视频网关核对任务及模型参数' if response.is_success else f'网关返回 HTTP {status}')
    rejected = (stage == '上传素材' or payload.get('status') == 'failed' or
                (400 <= status < 500 and status not in {408, 429}) or
                (stage == '创建任务' and (status == 429 or code in _FASTAI_HINTS)))
    return VideoRequestError(code if code in _FASTAI_HINTS else 'video_gateway_error',
                             f'{stage}失败，{hint}', definitely_rejected=rejected)


class _FastAITokenVideoProvider(OpenAIVideosProvider):
    """视频网关使用独立的素材上传路径，成片下载复用同源鉴权规则。"""

    protocol: VideoWireProtocol = 'fastaitoken'

    @property
    def poll_timeout_seconds(self) -> int:
        """按模型返回网关建议的最短轮询窗口，单位为秒。"""
        return 3600 if self._model == 'seedance-2.6-time' else 1200

    async def _request(self, request: httpx.Request, stage: str) -> dict:
        try:
            response = await self._client.send(request)
        except httpx.HTTPError as exc:
            raise VideoRequestError('video_gateway_unavailable', f'{stage}时连接异常，请核对任务状态',
                                    definitely_rejected=stage == '上传素材') from exc
        try:
            payload = response.json()
        except ValueError:
            payload = None
        if not response.is_success:
            raise _fastai_error(response, payload if isinstance(payload, dict) else {}, stage)
        if not isinstance(payload, dict):
            raise VideoRequestError('invalid_provider_response', f'{stage}时网关响应格式无效',
                                    definitely_rejected=stage == '上传素材')
        if payload.get('status') == 'failed' and stage != '查询任务':
            raise _fastai_error(response, payload, stage)
        return payload

    async def create_video(self, params: VideoGenerationParams) -> UpstreamVideoCreate:
        started = perf_counter()
        body: dict[str, object] = {
            'model': self._model, 'duration': params.duration_sec, 'resolution': params.resolution,
            'prompt': f'{params.prompt}\nAvoid: {params.negative_prompt}' if params.negative_prompt else params.prompt,
            'mode': 'first_last_frame' if params.last_frame else params.mode,
        }
        if self._model == 'seedance-2.6-time':
            body['generate_audio'] = params.with_audio
        if params.omni_media:
            body['mode'] = 'omni'
        if params.omni_media or not params.first_frame:
            body['ratio'] = params.aspect_ratio
        references: dict[str, list[str]] = {}
        try:
            for frame in params.omni_media or (params.first_frame, params.last_frame):
                if not frame:
                    continue
                file = ('frame' + _EXT_BY_MIME[frame.mime_type], frame.data, frame.mime_type)
                uploaded = await self._request(self._client.build_request(
                    'POST', urljoin(self._base_url, '/api/v1/uploads'), files={'file': file}), '上传素材')
                url = uploaded.get('url')
                try:
                    validate_public_model_url(url if isinstance(url, str) else '')
                except ValueError as exc:
                    raise VideoRequestError('invalid_upload', '上传素材后未获得可用的公网 HTTPS 地址',
                                            definitely_rejected=True) from exc
                field = {'image': 'images', 'video': 'videos', 'audio': 'audio'}[frame.mime_type.split('/')[0]]
                references.setdefault(field, []).append(url)
            body.update(references)
            # 同一任务只发送一次创建请求，幂等键不能替代状态查询。
            payload = await self._request(self._client.build_request(
                'POST', f'{self._base_url}/videos/generations', json=body,
                headers={'Idempotency-Key': params.request_id} if params.request_id else {}), '创建任务')
            job_id = payload.get('task_id') or payload.get('id')
            if not isinstance(job_id, str) or not job_id.strip():
                raise VideoRequestError('invalid_provider_response', '网关未返回任务编号，请先核对生成记录',
                                        definitely_rejected=False)
        except VideoRequestError as exc:
            self._record('video_create', started, status='error', error_code=exc.code)
            raise
        self._record('video_create', started)
        return UpstreamVideoCreate(job_id, 'running', _clamp_progress(payload.get('progress'), 0))

    async def poll_video(self, job_id: str) -> UpstreamVideoStatus:
        payload = await self._request(self._client.build_request(
            'GET', f"{self._base_url}/videos/{quote(job_id, safe='')}"), '查询任务')
        if payload.get('status') == 'failed':
            hint = _FASTAI_HINTS.get(str(payload.get('error_code')), '请在视频网关查看失败原因')
            return UpstreamVideoStatus('failed', error=f'视频生成失败，{hint}')
        if payload.get('status') in {'canceled', 'cancelled'}:
            return UpstreamVideoStatus('cancelled')
        if payload.get('status') == 'completed':
            url = payload.get('video_url') or payload.get('download_url') or payload.get('result_url')
            return UpstreamVideoStatus('done', 100, download_url=url)
        return UpstreamVideoStatus('running', _clamp_progress(payload.get('progress'), 0))

    async def cancel_video(self, job_id: str) -> None:
        # 网关未提供远程取消接口，工作台只停止本地跟踪。
        return


class GeminiVeoProvider(_BaseVideoProvider):
    """Gemini Veo `:predictLongRunning` async video generation provider."""

    protocol: VideoWireProtocol = "gemini_veo"

    def __init__(
        self,
        *,
        api_key: str,
        model: str,
        base_url: str | None = None,
        timeout: float = 60,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        if not api_key:
            raise VideoRequestError("credential_missing", "启用 Gemini Veo 视频生成前请先配置 API Key", definitely_rejected=True)
        normalized = normalize_api_root(base_url or "", "gemini")
        super().__init__(
            api_key=api_key,
            model=model.removeprefix("models/"),
            base_url=normalized,
            headers={"x-goog-api-key": api_key, "content-type": "application/json"},
            timeout=timeout,
            transport=transport,
        )

    async def create_video(self, params: VideoGenerationParams) -> UpstreamVideoCreate:
        started_at = perf_counter()
        instance: dict[str, Any] = {"prompt": params.prompt}
        if params.first_frame is not None:
            instance["image"] = {
                "bytesBase64Encoded": base64.b64encode(params.first_frame.data).decode("ascii"),
                "mimeType": params.first_frame.mime_type,
            }
        if params.last_frame is not None:
            instance["lastFrame"] = {
                "bytesBase64Encoded": base64.b64encode(params.last_frame.data).decode("ascii"),
                "mimeType": params.last_frame.mime_type,
            }
        parameters: dict[str, Any] = {
            "aspectRatio": params.aspect_ratio,
            "durationSeconds": params.duration_sec,
            "resolution": params.resolution,
        }
        if params.size_format == 'auto':
            del parameters['resolution']
        if params.motion_level:
            parameters['motionLevel'] = params.motion_level
        if params.negative_prompt:
            parameters["negativePrompt"] = params.negative_prompt
        if params.with_audio:
            parameters["generateAudio"] = True
        if params.seed and params.seed.strip().isdigit():
            parameters["seed"] = int(params.seed.strip())

        url = f"{self._base_url}/models/{quote(self._model, safe='')}:predictLongRunning"
        try:
            response = await self._client.post(url, json={"instances": [instance], "parameters": parameters})
            response.raise_for_status()
            payload = response.json()
            if not isinstance(payload, dict):
                raise ValueError("expected JSON object")
            job_id = str(payload.get("name") or payload.get("id") or "").strip()
            if not job_id:
                raise VideoRequestError("invalid_provider_response", "Veo 服务未返回有效操作编号", definitely_rejected=False)
            self._record("video_create", started_at)
            return UpstreamVideoCreate(job_id=job_id, status="running", progress=10)
        except VideoRequestError as exc:
            self._record("video_create", started_at, status="error", error_code=exc.code)
            raise
        except httpx.HTTPStatusError as exc:
            mapped = _map_http_status_error(exc, self._secret, route_hint=" Gemini Veo（predictLongRunning）接口")
            self._record("video_create", started_at, status="error", error_code=mapped.code)
            raise mapped from exc
        except (httpx.HTTPError, ValueError) as exc:
            policy = model_address_error(exc)
            mapped = (
                VideoRequestError(policy.code, str(policy), definitely_rejected=False)
                if policy is not None
                else VideoRequestError("service_unavailable", "Veo 服务连接异常，提交状态未确认；请稍后核对任务", definitely_rejected=False)
            )
            self._record("video_create", started_at, status="error", error_code=mapped.code)
            raise mapped from exc

    def _operation_url(self, job_id: str) -> str:
        clean = job_id.strip().lstrip("/")
        if not clean or "://" in clean or clean.startswith("//"):
            raise VideoRequestError("invalid_job_id", "视频操作路径无效", definitely_rejected=False)
        return f"{self._base_url}/{clean}"

    async def poll_video(self, job_id: str) -> UpstreamVideoStatus:
        url = self._operation_url(job_id)
        try:
            response = await self._client.get(url)
            response.raise_for_status()
            payload = response.json()
            if not isinstance(payload, dict):
                raise ValueError("expected JSON object")
        except httpx.HTTPStatusError as exc:
            raise _map_http_status_error(exc, self._secret, route_hint=" Veo 操作状态查询") from exc
        except (httpx.HTTPError, ValueError) as exc:
            policy = model_address_error(exc)
            if policy is not None:
                raise VideoRequestError(policy.code, str(policy), definitely_rejected=False) from exc
            raise VideoRequestError("poll_unavailable", "查询 Veo 任务状态时连接失败", definitely_rejected=False) from exc

        if payload.get("done") is not True:
            meta = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
            progress = _clamp_progress(meta.get("progressPercent") or payload.get("progress"), 30)
            return UpstreamVideoStatus(status="running", progress=progress)

        if payload.get("error"):
            err = payload["error"]
            msg = str(err.get("message") or err.get("status") or "") if isinstance(err, dict) else str(err)
            return UpstreamVideoStatus(status="failed", progress=0, error=redact_secrets(msg) or "Veo 视频生成失败")

        body = payload.get("response") if isinstance(payload.get("response"), dict) else {}
        video_obj = _extract_veo_video(body)
        if not video_obj:
            return UpstreamVideoStatus(status="failed", progress=0, error="Veo 任务已完成但未返回视频文件")
        encoded = video_obj.get("bytesBase64Encoded")
        mime = str(video_obj.get("mimeType") or "video/mp4")
        if isinstance(encoded, str) and encoded:
            return UpstreamVideoStatus(status="done", progress=100, inline_bytes=base64.b64decode(encoded), mime_type=mime)
        uri = video_obj.get("uri") or video_obj.get("url")
        if isinstance(uri, str) and uri:
            return UpstreamVideoStatus(status="done", progress=100, download_url=uri, mime_type=mime)
        return UpstreamVideoStatus(status="failed", progress=0, error="Veo 响应中缺少视频数据或下载地址")

    async def download_video(self, job_id: str, download_url: str | None = None) -> tuple[bytes, str]:
        if not download_url:
            raise VideoRequestError("video_download_failed", "Veo 未返回可下载的视频地址", definitely_rejected=False)
        return await _download_video_url(
            download_url,
            api_headers={"x-goog-api-key": self._secret},
            same_origin_root=self._base_url,
            transport=self._transport,
            secret=self._secret,
        )

    async def cancel_video(self, job_id: str) -> None:
        try:
            await self._client.post(f"{self._operation_url(job_id)}:cancel", json={})
        except (httpx.HTTPError, VideoRequestError):
            return


def _extract_veo_video(body: dict[str, Any]) -> dict[str, Any] | None:
    gen_resp = body.get("generateVideoResponse")
    if isinstance(gen_resp, dict):
        samples = gen_resp.get("generatedSamples")
        if isinstance(samples, list) and samples and isinstance(samples[0], dict):
            video = samples[0].get("video")
            if isinstance(video, dict):
                return video
    for key in ("videos", "predictions"):
        items = body.get(key)
        if isinstance(items, list) and items and isinstance(items[0], dict):
            return items[0]
    return None


class _NativeVideoProvider(_BaseVideoProvider):
    """原生视频服务的异步 JSON 任务，共用轮询和下载边界。"""

    def __init__(self, protocol: VideoWireProtocol, model: str, api_key: str, base_url: str,
                 transport: httpx.AsyncBaseTransport | None) -> None:
        if not api_key:
            raise VideoRequestError('credential_missing', '启用视频生成前请先配置 API Key', definitely_rejected=True)
        self.protocol = protocol
        headers = {'Authorization': f'Bearer {api_key}'}
        if protocol == 'runway':
            headers['X-Runway-Version'] = '2024-11-06'
        root = {'runway': '/v1', 'kling': '', 'luma': '/dream-machine/v1', 'minimax': '/v2', 'wan': '/api/v1'}[protocol]
        super().__init__(api_key=api_key, model=model, base_url=f'https://{urlsplit(base_url).hostname}{root}',
                         headers=headers, transport=transport)

    async def _upload(self, name: str, data: bytes, mime: str) -> str:
        # 临时素材上传发生在创建计费任务之前。预签名表单不能携带模型服务的凭据。
        try:
            response = await self._client.post(f'{self._base_url}/uploads', json={'filename': name, 'type': 'ephemeral'})
            upload = response.raise_for_status().json()
            validate_public_model_url(upload['uploadUrl'])
            async with httpx.AsyncClient(transport=self._transport or PublicModelTransport(), timeout=120) as client:
                saved = await client.post(upload['uploadUrl'], data=upload['fields'], files={'file': (name, data, mime)})
                saved.raise_for_status()
            return upload['runwayUri']
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
            raise VideoRequestError('upload_failed', 'Runway 临时素材上传失败，尚未提交生成', definitely_rejected=True) from exc

    async def _submit(self, params: VideoGenerationParams) -> httpx.Response:
        prompt = f'{params.prompt}\nAvoid: {params.negative_prompt}' if params.negative_prompt else params.prompt
        if self.protocol == 'minimax':
            content = [{'type': 'text', 'text': prompt}]
            for role, frame in [('first_frame', params.first_frame), ('last_frame', params.last_frame)]:
                if frame:
                    uri = f'data:{frame.mime_type};base64,{base64.b64encode(frame.data).decode("ascii")}'
                    content.append({'type': 'image_url', 'image_url': {'url': uri}, 'role': role})
            return await self._client.post(f'{self._base_url}/video_generation', json={
                'model': 'MiniMax-H3', 'content': content, 'ratio': 'adaptive' if params.first_frame else params.aspect_ratio,
                'duration': params.duration_sec, 'resolution': params.resolution.upper(), 'generate_audio': params.with_audio,
            })
        if self.protocol == 'wan':
            inputs = {'prompt': params.prompt}
            if params.negative_prompt:
                inputs['negative_prompt'] = params.negative_prompt
            parameters = {'duration': params.duration_sec}
            if self._model == 'wan2.7-t2v':
                parameters.update(resolution=params.resolution.upper(), ratio=params.aspect_ratio)
            if self._model != 'wan2.7-t2v':
                # 旧万相接口只接受像素尺寸，480P 横向实际为 832 像素。
                sizes = {'480p': ('832*480', '480*832', '624*624'), '720p': ('1280*720', '720*1280', '960*960'),
                         '1080p': ('1920*1080', '1080*1920', '1440*1440')}
                parameters['size'] = sizes[params.resolution][('16:9', '9:16', '1:1').index(params.aspect_ratio)]
            return await self._client.post(f'{self._base_url}/services/aigc/video-generation/video-synthesis',
                                           headers={'X-DashScope-Async': 'enable'},
                                           json={'model': self._model, 'input': inputs, 'parameters': parameters})
        if self.protocol == 'runway':
            payload = {'model': self._model, 'promptText': prompt}
            if self._model == 'klingO3_pro':
                if not params.reference_video:
                    raise VideoRequestError('missing_reference', '请上传参考视频', definitely_rejected=True)
                payload['promptVideo'] = await self._upload('reference.mp4', params.reference_video, 'video/mp4')
                return await self._client.post(f'{self._base_url}/video_to_video', json=payload)
            payload.update(duration=params.duration_sec, ratio=RUNWAY_SIZES[params.aspect_ratio])
            if params.first_frame:
                image = params.first_frame
                payload['promptImage'] = await self._upload('first' + _EXT_BY_MIME[image.mime_type], image.data, image.mime_type)
            return await self._client.post(f'{self._base_url}/{params.mode}', json=payload)
        if self.protocol == 'kling':
            settings = {'duration': params.duration_sec, 'resolution': params.resolution}
            payload = {'settings': settings}
            if params.first_frame:
                # 图生视频画幅由首帧决定，只有文生接口接受 aspect_ratio。
                payload['contents'] = [{'type': 'prompt', 'text': prompt}] + [
                    {'type': kind, 'url': base64.b64encode(frame.data).decode('ascii')}
                    for kind, frame in [('first_frame', params.first_frame), ('last_frame', params.last_frame)] if frame
                ]
                return await self._client.post(f'{self._base_url}/image-to-video/kling-2.6', json=payload)
            settings['aspect_ratio'] = params.aspect_ratio
            payload['prompt'] = prompt
            return await self._client.post(f'{self._base_url}/text-to-video/kling-2.6', json=payload)
        return await self._client.post(f'{self._base_url}/generations/video', json={
            'model': self._model, 'prompt': prompt, 'duration': f'{params.duration_sec}s',
            'aspect_ratio': params.aspect_ratio, 'resolution': params.resolution,
        })

    async def create_video(self, params: VideoGenerationParams) -> UpstreamVideoCreate:
        """提交生成参数并返回任务号。响应未确认时标记为不确定，不自动重发。"""
        started = perf_counter()
        try:
            response = await self._submit(params)
            body = response.raise_for_status().json()
            if self.protocol == 'kling':
                if body['code'] != 0:
                    raise VideoRequestError('provider_rejected', '可灵拒绝生成请求，请检查参数与额度', definitely_rejected=True)
                body = body['data']
            if self.protocol == 'wan':
                body = body['output']
            task = body['task_id' if self.protocol in {'minimax', 'wan'} else 'id']
            if not isinstance(task, str) or not re.fullmatch(r'[a-zA-Z0-9_-]{1,256}', task):
                raise ValueError('无效任务编号')
            self._record('video_create', started)
            return UpstreamVideoCreate(task, 'queued')
        except VideoRequestError as exc:
            self._record('video_create', started, status='error', error_code=exc.code)
            raise
        except httpx.HTTPStatusError as exc:
            error = _map_http_status_error(exc, self._secret, route_hint='视频生成接口')
            self._record('video_create', started, status='error', error_code=error.code)
            raise error from exc
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
            self._record('video_create', started, status='error', error_code='service_unavailable')
            raise VideoRequestError('service_unavailable', '视频提交状态未确认，请核对任务', definitely_rejected=False) from exc

    async def poll_video(self, job_id: str) -> UpstreamVideoStatus:
        """查询任务状态及下载地址，查询异常保留原任务号供稍后恢复。"""
        task = quote(job_id, safe='')
        path = {'runway': f'tasks/{task}', 'kling': f'tasks?task_ids={task}', 'luma': f'generations/{task}',
                'minimax': f'query/video_generation/{task}', 'wan': f'tasks/{task}'}
        try:
            response = await self._client.get(f'{self._base_url}/{path[self.protocol]}')
            body = response.raise_for_status().json()
            if self.protocol == 'kling':
                body = next(item for item in body['data'] if item['id'] == job_id)
            if self.protocol == 'minimax':
                body = body.get('task', body)
            if self.protocol == 'wan':
                body = body['output']
                body['status'] = body['task_status']
            status = str(body['state' if self.protocol == 'luma' else 'status']).lower()
            if status in {'failed', 'expired'}:
                return UpstreamVideoStatus('failed', error='上游视频生成失败，请检查提示词和参考素材')
            if status in {'cancelled', 'canceled'}:
                return UpstreamVideoStatus('cancelled')
            if status in {'submitted', 'pending', 'queued', 'throttled'}:
                return UpstreamVideoStatus('queued')
            if status in {'running', 'processing', 'dreaming'}:
                progress = body.get('progress')
                return UpstreamVideoStatus('running', _clamp_progress(progress * 100 if isinstance(progress, float) else progress, 25))
            if status not in {'succeeded', 'completed'}:
                raise ValueError('未知任务状态')
            if self.protocol == 'minimax':
                return UpstreamVideoStatus('done', 100, download_url=body['content']['url'])
            if self.protocol == 'wan':
                return UpstreamVideoStatus('done', 100, download_url=body['video_url'])
            if self.protocol == 'runway':
                return UpstreamVideoStatus('done', 100, download_url=body['output'][0])
            if self.protocol == 'kling':
                video = next(item for item in body['outputs'] if item['type'] == 'video')
                return UpstreamVideoStatus('done', 100, download_url=video['url'])
            return UpstreamVideoStatus('done', 100, download_url=body['assets']['video'])
        except (httpx.HTTPError, ValueError, KeyError, TypeError, IndexError, StopIteration) as exc:
            raise VideoRequestError('poll_unavailable', '暂时无法查询视频任务状态', definitely_rejected=False) from exc

    async def download_video(self, job_id: str, download_url: str | None = None) -> tuple[bytes, str]:
        """按任务返回的预签名地址下载内容和 MIME 类型，禁止转发 API Key。"""
        if not download_url:
            raise VideoRequestError('video_download_failed', '服务商未返回下载地址', definitely_rejected=False)
        return await _download_video_url(download_url, api_headers={}, same_origin_root=self._base_url,
                                         transport=self._transport or PublicModelTransport())

    async def cancel_video(self, job_id: str) -> None:
        """仅 Runway 支持此任务取消请求，其余服务仅在本地停止轮询。"""
        if self.protocol != 'runway':
            return
        try:
            await self._client.delete(f"{self._base_url}/tasks/{quote(job_id, safe='')}")
        except httpx.HTTPError:
            return


def build_video_provider(
    connection: dict[str, Any],
    *,
    transport: httpx.AsyncBaseTransport | None = None,
) -> OpenAIVideosProvider | GeminiVeoProvider | _NativeVideoProvider:
    """Instantiate the matching async video provider for a resolved model connection."""
    protocol = video_wire_protocol(
        connection["model_name"],
        connection.get("model_protocol", "auto"),
        connection.get("model_base_url", ""),
    )
    if protocol in {'runway', 'kling', 'luma', 'wan', 'minimax'}:
        return _NativeVideoProvider(protocol, connection['model_name'], connection.get('api_key', ''),
                                    connection['model_base_url'], transport)
    if protocol == "gemini_veo":
        return GeminiVeoProvider(
            api_key=connection.get("api_key", ""),
            model=connection["model_name"],
            base_url=connection.get("model_base_url"),
            transport=transport,
        )
    if protocol in {'openai_videos', 'fastaitoken'}:
        provider = _FastAITokenVideoProvider if protocol == 'fastaitoken' else OpenAIVideosProvider
        return provider(
            api_key=connection.get("api_key", ""),
            model=connection["model_name"],
            base_url=connection.get("model_base_url"),
            transport=transport,
        )
    raise VideoRequestError("operation_unsupported", "当前连接协议暂不支持视频生成", definitely_rejected=True)

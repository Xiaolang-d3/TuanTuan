"""视频服务适配器。仅向明确匹配模型的官方地址发送连接凭据。"""
from __future__ import annotations

import asyncio
import base64
import re
from itertools import product
from pathlib import Path

import httpcore
import httpx

from ..model_network import PublicModelBackend, PublicModelTransport, validate_public_model_url

_MAX_VIDEO = 64 * 1024 * 1024
_WIDE = ("16:9", "9:16")
_ENDPOINTS = {
    "google": "https://generativelanguage.googleapis.com/v1beta",
    "runway": "https://api.dev.runwayml.com/v1",
    "kling": "https://api-singapore.klingai.com",
    "luma": "https://api.lumalabs.ai/dream-machine/v1",
    "openai": "https://api.openai.com/v1",
}


class VideoRejected(Exception):
    """确定未受理或生成失败，消息可直接展示，不包含上游响应。"""


def _variants(modes, durations, ratios=_WIDE, resolutions=("720p",)) -> list[dict]:
    return [dict(mode=mode, duration=seconds, ratio=ratio, resolution=resolution)
            for mode, seconds, ratio, resolution in product(modes, durations, ratios, resolutions)]


_BOTH = ("text", "image")
_VEO31 = _variants(_BOTH, (4, 6, 8)) + _variants(_BOTH, (8,), _WIDE, ("1080p", "4k"))
_VEO30 = _variants(_BOTH, (8,), ("16:9",), ("720p", "1080p"))
_RAY = _variants(("text",), (5, 9), (*_WIDE, "1:1", "4:3", "3:4", "21:9", "9:21"), ("540p", "720p", "1080p", "4k"))
_SORA = _variants(_BOTH, (4, 8, 12))
_MODELS = {
    "veo-3.1-generate-preview": ("google", _VEO31),
    "veo-3.1-fast-generate-preview": ("google", _VEO31),
    "veo-3.0-generate-001": ("google", _VEO30),
    "veo-3.0-fast-generate-001": ("google", _VEO30),
    "gen4.5": ("runway", _variants(_BOTH, range(2, 11))),
    "gen4_turbo": ("runway", _variants(("image",), (5, 10))),
    # 编辑原视频时由源文件确定时长和画幅，0 表示不向服务商指定秒数。
    "klingO3_pro": ("runway", _variants(("video",), (0,), ("source",), ("1080p",))),
    "kling-v2-6": ("kling", _variants(("text",), (5, 10), (*_WIDE, "1:1"), ("720p", "1080p"))
                  + _variants(("image",), (5, 10), ("source",), ("720p", "1080p"))),
    "ray-2": ("luma", _RAY),
    "ray-flash-2": ("luma", _RAY),
    "sora-2": ("openai", _SORA),
    "sora-2-pro": ("openai", _SORA + _variants(_BOTH, (4, 8, 12), _WIDE, ("1024p",))),
}


def _base(profile: dict) -> str:
    return (profile.get("connection_effective_base_url") or profile.get("model_base_url") or "").rstrip("/")


def capabilities(profile: dict) -> dict | None:
    """按配置中的模型名和服务地址返回可用参数组合，不匹配时返回 None。"""
    model = _MODELS.get(profile.get("model_name"))
    if not model:
        return None
    provider, variants = model
    root = _ENDPOINTS[provider].split("/", 3)[2]
    allowed = {_ENDPOINTS[provider], f"https://{root}", f"https://{root}/v1"}
    if provider == "kling":
        allowed.update(("https://api-beijing.klingai.com", "https://api-beijing.klingai.com/v1"))
    if provider == "google":
        allowed.add(f"https://{root}/v1beta/openai")
    if _base(profile) not in allowed:
        return None
    return {"provider": provider, "variants": variants}


def _connection(connection: dict) -> tuple[str, str, dict]:
    config = capabilities(connection)
    key = connection.get("api_key")
    if not config or not key:
        raise VideoRejected("请检查视频模型、服务地址和 API Key")
    provider = config["provider"]
    base = _base(connection).removesuffix("/v1") if provider == "kling" else _ENDPOINTS[provider]
    headers = {"x-goog-api-key": key} if provider == "google" else {"Authorization": f"Bearer {key}"}
    if provider == "runway":
        headers["X-Runway-Version"] = "2024-11-06"
    return provider, base, headers


def _client() -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=PublicModelTransport(), timeout=120, trust_env=False)


def _accepted(response: httpx.Response) -> dict:
    # 超时、网关故障和缺少任务号时无法确定是否扣费，不得自动重发。
    if response.status_code in (401, 403):
        raise VideoRejected("服务商拒绝访问，请检查 API Key 和模型权限")
    if response.status_code in (400, 402, 404, 413, 422, 429):
        raise VideoRejected(f"视频服务未受理请求（HTTP {response.status_code}），请检查素材、模型和额度")
    return response.raise_for_status().json()


def _task_id(provider: str, model: str, value: str) -> str:
    # 仅允许当前模型的操作路径，避免上游返回的任务号改变请求目标。
    prefix = rf"(?:models/{re.escape(model)}/)?operations/" if provider == "google" else ""
    if not isinstance(value, str) or not re.fullmatch(prefix + r"[A-Za-z0-9_-]{1,256}", value):
        raise ValueError("视频服务返回的任务号无效")
    return value


async def _runway_upload(client: httpx.AsyncClient, base: str, headers: dict, filename: str, content: bytes, mime: str) -> str:
    upload = _accepted(await client.post(f"{base}/uploads", headers=headers,
                                         json={"filename": filename, "type": "ephemeral"}))
    # 预签名表单只携带上游下发的字段，不能转发模型凭据。
    validate_public_model_url(upload["uploadUrl"])
    response = await client.post(upload["uploadUrl"], data=upload["fields"], files={"file": (filename, content, mime)})
    response.raise_for_status()
    return upload["runwayUri"]


async def submit(connection: dict, request: dict, reference: Path | None, mime: str) -> str:
    """用模型连接、生成参数和可选素材提交一次，返回任务号。明确拒绝抛 VideoRejected，其他错误表示结果未知。"""
    provider, base, headers = _connection(connection)
    model, prompt = connection["model_name"], request["prompt"]
    mode, duration = request["mode"], request["duration"]
    ratio, resolution = request["ratio"], request["resolution"]
    content = await asyncio.to_thread(reference.read_bytes) if reference else b""
    filename = "reference." + mime.removeprefix("image/").removeprefix("video/")
    async with _client() as client:
        if provider == "google":
            instance = {"prompt": prompt}
            if reference:
                instance["image"] = {"bytesBase64Encoded": base64.b64encode(content).decode(), "mimeType": mime}
            payload = {"instances": [instance], "parameters": {
                "durationSeconds": duration, "aspectRatio": ratio, "resolution": resolution,
            }}
            result = _accepted(await client.post(f"{base}/models/{model}:predictLongRunning", headers=headers, json=payload))
            return _task_id(provider, model, result["name"])
        if provider == "kling":
            settings = {"duration": duration, "resolution": resolution}
            payload = {"settings": settings}
            if reference:
                payload["contents"] = [{"type": "prompt", "text": prompt},
                                       {"type": "first_frame", "url": base64.b64encode(content).decode()}]
            if mode == "text":
                payload["prompt"] = prompt
                settings["aspect_ratio"] = ratio
            result = _accepted(await client.post(f"{base}/{mode}-to-video/kling-2.6", headers=headers, json=payload))
            if result["code"] != 0:
                raise VideoRejected("可灵未受理请求，请检查模型、素材和额度")
            return _task_id(provider, model, result["data"]["id"])
        if provider == "luma":
            payload = {"model": model, "prompt": prompt, "duration": f"{duration}s",
                       "aspect_ratio": ratio, "resolution": resolution}
            result = _accepted(await client.post(f"{base}/generations/video", headers=headers, json=payload))
            return _task_id(provider, model, result["id"])
        dimensions = (1792, 1024) if resolution == "1024p" else (1280, 720)
        size = dimensions if ratio == "16:9" else dimensions[::-1]
        if provider == "runway":
            payload = {"model": model, "promptText": prompt}
            if mode != "video":
                payload.update(duration=duration, ratio=f"{size[0]}:{size[1]}")
            if reference:
                try:
                    uri = await _runway_upload(client, base, headers, filename, content, mime)
                except (httpx.HTTPError, KeyError, ValueError) as exc:
                    raise VideoRejected("Runway 临时素材上传失败，尚未提交生成") from exc
                payload["promptVideo" if mode == "video" else "promptImage"] = uri
            result = _accepted(await client.post(f"{base}/{mode}_to_video", headers=headers, json=payload))
            return _task_id(provider, model, result["id"])
        # Sora 的历史 Videos API 使用 multipart 表单，包括纯文本请求。
        files = {name: (None, value) for name, value in {
            "model": model, "prompt": prompt, "seconds": str(duration), "size": f"{size[0]}x{size[1]}",
        }.items()}
        if reference:
            files["input_reference"] = (filename, content, mime)
        result = _accepted(await client.post(f"{base}/videos", headers=headers, files=files))
        return _task_id(provider, model, result["id"])


class _DownloadTransport(httpx.AsyncHTTPTransport):
    # 文件下载可能跳转至 CDN，复用模型传输层的 DNS 校验与 IP 固定，逐跳检查 URL。
    def __init__(self) -> None:
        self._pool = httpcore.AsyncConnectionPool(network_backend=PublicModelBackend(), retries=0)


async def _download(url: str, headers: dict, output: Path) -> bool:
    for _ in range(4):
        validate_public_model_url(url)
        # 每跳使用独立客户端，不转发 API Key 和 Cookie。
        async with httpx.AsyncClient(transport=_DownloadTransport(), timeout=120, trust_env=False) as client:
            async with client.stream("GET", url, headers={**headers, "Accept-Encoding": "identity"}) as response:
                if response.has_redirect_location:
                    url = str(response.url.join(response.headers["location"]))
                    headers = {}
                    continue
                response.raise_for_status()
                if int(response.headers.get("content-length", 0)) > _MAX_VIDEO:
                    raise VideoRejected("生成视频超过 64 MiB")
                # 限制实际写入量，不依赖服务端声明的文件长度。发布前还会用 PyAV 解码首帧。
                with output.open("xb") as stream:
                    async for chunk in response.aiter_bytes(64 * 1024):
                        if stream.tell() + len(chunk) > _MAX_VIDEO:
                            raise VideoRejected("生成视频超过 64 MiB")
                        if not stream.tell() and chunk[4:8] != b"ftyp":
                            raise VideoRejected("服务商返回的文件不是 MP4 视频")
                        stream.write(chunk)
                    if stream.tell() < 12:
                        raise VideoRejected("服务商返回的视频不完整")
                return True
    raise ValueError("视频下载跳转次数过多")


async def poll(connection: dict, remote_id: str, output: Path) -> bool:
    """查询远程任务，等待时返回 False，写入 MP4 后返回 True，确定失败时抛 VideoRejected。"""
    provider, base, headers = _connection(connection)
    task = _task_id(provider, connection["model_name"], remote_id)
    path = {"google": task, "openai": f"videos/{task}", "runway": f"tasks/{task}",
            "kling": f"tasks?task_ids={task}", "luma": f"generations/{task}"}[provider]
    async with _client() as client:
        response = await client.get(f"{base}/{path}", headers=headers)
        result = response.raise_for_status().json()
        download_headers = {}
        if provider == "google":
            if result.get("error"):
                raise VideoRejected("Veo 视频生成失败，请检查提示词和参考素材")
            if not result.get("done"):
                return False
            video = result["response"]["generateVideoResponse"]
            if video.get("raiMediaFilteredCount"):
                raise VideoRejected("Veo 已过滤本次生成内容")
            url = video["generatedSamples"][0]["video"]["uri"]
            if url.startswith(base + "/"):
                download_headers = headers
            return await _download(url, download_headers, output)
        if provider == "kling":
            result = result["data"][0]
        status = result["state" if provider == "luma" else "status"].lower()
        if status in ("failed", "canceled", "cancelled", "expired"):
            raise VideoRejected("视频服务商未能完成生成，请检查提示词和参考素材")
        if status not in ("completed", "succeeded"):
            return False
        if provider == "openai":
            return await _download(f"{base}/{path}/content", headers, output)
        if provider == "runway":
            return await _download(result["output"][0], {}, output)
        if provider == "kling":
            url = next(item["url"] for item in result["outputs"] if item["type"] == "video")
            return await _download(url, {}, output)
        return await _download(result["assets"]["video"], {}, output)

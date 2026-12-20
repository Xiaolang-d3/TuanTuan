"""Configurable asynchronous video provider contract."""
from __future__ import annotations

import base64
import os
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlparse

import httpx


class VideoProviderError(RuntimeError):
    """Provider rejected a request or returned an unusable response."""


class VideoProviderUnavailable(VideoProviderError):
    """No video provider is configured for this workspace."""


@dataclass(frozen=True)
class VideoSubmission:
    provider_job_id: str
    status: str


@dataclass(frozen=True)
class VideoStatus:
    status: str
    output_url: str | None = None
    error: str = ""


class VideoProvider:
    name = "http-video"

    async def submit(self, payload: dict[str, Any]) -> VideoSubmission:
        raise NotImplementedError

    async def status(self, provider_job_id: str) -> VideoStatus:
        raise NotImplementedError


class HttpVideoProvider(VideoProvider):
    """Use a provider exposing POST /v1/videos and GET /v1/videos/{id}."""

    def __init__(self, base_url: str, token: str = "") -> None:
        self.base_url = base_url.rstrip("/")
        self.token = token

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token}"} if self.token else {}

    async def submit(self, payload: dict[str, Any]) -> VideoSubmission:
        async with httpx.AsyncClient(timeout=60, follow_redirects=True) as client:
            response = await client.post(f"{self.base_url}/v1/videos", json=payload, headers=self._headers())
        if response.status_code >= 400:
            raise VideoProviderError(_provider_error(response))
        body = _json_object(response)
        job_id = str(body.get("id") or body.get("job_id") or "")
        if not job_id:
            raise VideoProviderError("视频服务没有返回任务编号")
        return VideoSubmission(job_id, _normalize_status(body.get("status", "queued")))

    async def status(self, provider_job_id: str) -> VideoStatus:
        async with httpx.AsyncClient(timeout=60, follow_redirects=True) as client:
            response = await client.get(f"{self.base_url}/v1/videos/{provider_job_id}", headers=self._headers())
        if response.status_code >= 400:
            raise VideoProviderError(_provider_error(response))
        body = _json_object(response)
        return VideoStatus(
            _normalize_status(body.get("status", "generating")),
            str(body.get("output_url") or body.get("video_url") or "") or None,
            str(body.get("error") or ""),
        )


def get_video_provider() -> VideoProvider:
    """Build the provider from process configuration without exposing credentials."""
    base_url = os.environ.get("TUANTUAN_VIDEO_PROVIDER_URL", "").strip()
    if not base_url:
        raise VideoProviderUnavailable("未配置视频模型服务，请在服务端设置 TUANTUAN_VIDEO_PROVIDER_URL")
    parsed = urlparse(base_url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise VideoProviderUnavailable("视频模型服务地址无效")
    return HttpVideoProvider(base_url, os.environ.get("TUANTUAN_VIDEO_PROVIDER_TOKEN", ""))


def decode_output_url(output_url: str) -> tuple[bytes, str]:
    """Read a data URL output used by local providers and deterministic tests."""
    if output_url.startswith("data:") and ";base64," in output_url:
        header, encoded = output_url.split(";base64,", 1)
        return base64.b64decode(encoded), header.removeprefix("data:") or "video/mp4"
    raise VideoProviderError("视频服务返回了不可用的结果地址")


def _normalize_status(value: Any) -> str:
    status = str(value or "queued").lower()
    return {
        "pending": "queued", "submitted": "queued", "processing": "generating",
        "completed": "ready", "succeeded": "ready", "success": "ready",
        "error": "failed", "failure": "failed",
    }.get(status, status if status in {"queued", "preparing", "generating", "post_processing", "ready", "failed", "cancelled", "uncertain"} else "generating")


def _json_object(response: httpx.Response) -> dict[str, Any]:
    try:
        body = response.json()
    except ValueError as exc:
        raise VideoProviderError("视频服务返回了无效响应") from exc
    if not isinstance(body, dict):
        raise VideoProviderError("视频服务返回了无效响应")
    return body


def _provider_error(response: httpx.Response) -> str:
    try:
        body = response.json()
        detail = body.get("error") if isinstance(body, dict) else None
        message = detail.get("message") if isinstance(detail, dict) else detail
        if isinstance(message, str) and message.strip():
            return message[:300]
    except ValueError:
        pass
    return f"视频模型服务请求失败（HTTP {response.status_code}）"

"""Video studio background task lifecycle, polling recovery, storage and archiving."""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import shutil
import threading
from fractions import Fraction
from pathlib import Path
from sqlite3 import Connection, Row
from time import monotonic
from typing import Any, Literal
from weakref import WeakValueDictionary

from pydantic import BaseModel, ConfigDict, Field, field_validator

from ..agent.model_catalog import get_profile_connection
from ..agent.model_purposes import resolve_purpose_connection
from ..chat.artifacts import ArtifactConflict, write_archive_snapshot
from ..db import connect, json_dump
from ..library.sources import _safe_filename, get_source_file
from ..models.video_options import VideoAspectRatio, VideoResolution, video_display_name
from ..models.video_providers import (
    VideoFrameInput,
    VideoGenerationParams,
    VideoRequestError,
    build_video_provider,
)
from ..observability.model_context import model_call_scope
from ..platform_ops import PlatformQuotaExceeded, media_charge
from ..redaction import redact_secrets
from ..workspace import resolve_db_path, resolve_document_dir
from .media import decode_frame_data_url, decode_omni_media, decode_reference_video, extract_video_thumbnail, make_frame_preview_data_url, sniff_video_mime

log = logging.getLogger(__name__)

MAX_ACTIVE_TASKS = 2
POLL_INTERVAL_SECONDS = 3.0
MAX_POLL_SECONDS = 900.0
FASTAITOKEN_POLL_INTERVAL_SECONDS = 10.0
_FASTAITOKEN_VIDEO_ROOT = 'https://video.fastaitoken.com/v1'
_MAX_TRANSIENT_POLL_ERRORS = 3
# 仅在服务商明确返回 cancelled 时记录，历史空值不能证明上游已取消。
_PROVIDER_CANCELLED = "服务商已确认取消生成"

_TASK_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$")
_LOCAL_ENDPOINT_RE = re.compile(r"^https?://(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:/|$)", re.IGNORECASE)
_UNCERTAIN_MESSAGE = "暂未确认上游生成结果，可稍后点击「查询任务状态」核对，不会自动重复提交。"

_active: dict[tuple[Path, str], asyncio.Task[None]] = {}
_lock = threading.RLock()
_refresh_locks: WeakValueDictionary[tuple[Path, str], asyncio.Lock] = WeakValueDictionary()


class VideoStudioConflict(ValueError):
    def __init__(self, message: str, code: str = "video_studio_conflict") -> None:
        super().__init__(message)
        self.code = code

    def detail(self) -> dict[str, str]:
        return {"code": self.code, "message": str(self)}


class VideoStudioBusy(VideoStudioConflict):
    def __init__(self, message: str) -> None:
        super().__init__(message, code="video_studio_busy")


class VideoTaskNotFound(ValueError):
    pass


class VideoFramePayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    label: str = Field(default="参考帧", min_length=1, max_length=200)
    data_url: str = Field(min_length=1)
    width: int = Field(ge=1, le=16384)
    height: int = Field(ge=1, le=16384)


class VideoGenerateIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: str = Field(min_length=1, max_length=120, pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$")
    mode: Literal["text_to_video", "image_to_video"]
    prompt: str = Field(min_length=1, max_length=8000)
    negative_prompt: str = Field(default="", max_length=2000)
    profile_id: str = Field(min_length=1, max_length=120)
    aspect_ratio: VideoAspectRatio = "16:9"
    duration_sec: int = Field(default=5, ge=2, le=30)
    resolution: VideoResolution = "720p"
    with_audio: bool = False
    motion_level: Literal["gentle", "normal", "dynamic"] | None = None
    seed: str = Field(default="", max_length=64)
    parent_task_id: str | None = Field(default=None, min_length=1, max_length=120)
    confirm_data_boundary: bool | None = None
    confirm_fastaitoken_gateway: bool = Field(default=False, strict=True)
    first_frame: VideoFramePayload | None = None
    last_frame: VideoFramePayload | None = None
    reference_video: str | None = None
    omni_media: list[str] | None = Field(default=None, min_length=1, max_length=15)

    @field_validator("prompt")
    @classmethod
    def _nonblank_prompt(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("请填写视频画面描述")
        return stripped


def _is_local_endpoint(url: str) -> bool:
    return bool(_LOCAL_ENDPOINT_RE.match(url.strip()))


def _video_root(db_path: Path | None = None) -> Path:
    root = resolve_document_dir(db_path) / "video-studio"
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    return root


def _confined(root: Path, path: Path) -> Path:
    resolved_root = root.resolve()
    resolved_target = path.resolve()
    if not resolved_target.is_relative_to(resolved_root):
        raise ValueError("非法的视频存储路径")
    return resolved_target


def _task_dir(task_id: str, db_path: Path | None = None, *, create: bool = False) -> Path:
    if not _TASK_ID_RE.fullmatch(task_id) or ".." in task_id:
        raise ValueError("视频任务编号格式无效")
    root = _video_root(db_path)
    target = _confined(root, root / task_id)
    if create:
        target.mkdir(parents=True, exist_ok=True, mode=0o700)
    return target


def _write_atomic(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name(f".{path.name}.tmp-{os.getpid()}")
    tmp.write_bytes(data)
    tmp.chmod(0o600)
    tmp.replace(path)


def _format_timestamp(value: str) -> str:
    return value.replace(" ", "T") + "Z" if "T" not in value else value


def _display_status(status: str, has_upstream: bool, is_live: bool) -> str:
    if status in {"queued", "running"} and not has_upstream and not is_live:
        return "uncertain"
    return status


def _task_to_dict(row: Row | dict[str, Any], *, is_live: bool = True) -> dict[str, Any]:
    data = dict(row)
    first_frame = json.loads(data["first_frame_json"]) if data.get("first_frame_json") else None
    last_frame = json.loads(data["last_frame_json"]) if data.get("last_frame_json") else None
    status = _display_status(data["status"], bool(data.get("upstream_job_id")), is_live)
    error = data.get("error") or ""
    if status == "uncertain" and not data.get("upstream_job_id"):
        error = "未收到上游任务编号，无法查询生成结果。请先到服务商核对任务和扣费记录，避免重复提交。"
    item: dict[str, Any] = {
        "id": data["id"],
        "mode": data["mode"],
        "prompt": data["prompt"],
        "status": status,
        "progress": int(data["progress"] or 0),
        "elapsedSec": int(data["elapsed_sec"] or 0),
        "createdAt": _format_timestamp(str(data["created_at"])),
        "durationSec": int(data["duration_sec"]),
        "aspectRatio": data["aspect_ratio"],
        "resolution": data["resolution"],
        "withAudio": bool(data["with_audio"]),
        "modelId": data["profile_id"],
        "modelName": data["model_name"],
        "serviceName": data["service_name"] or "模型连接",
        "archived": bool(data.get("work_id") and not data.get("work_trashed")),
        "starred": bool(data.get("work_starred")),
    }
    if data.get("work_title"):
        item["title"] = data["work_title"]
    if display := video_display_name(data["model_name"]):
        item["modelDisplayName"] = display
    if status == "uncertain":
        item["canQuery"] = bool(data.get("upstream_job_id"))
    if data.get("negative_prompt"):
        item["negativePrompt"] = data["negative_prompt"]
    if data.get("motion_level"):
        item["motionLevel"] = data["motion_level"]
    if data.get("seed"):
        item["seed"] = data["seed"]
    if first_frame and 'omniMedia' in first_frame:
        item['omniMedia'] = first_frame['omniMedia']
    if first_frame and 'omniMedia' not in first_frame:
        item['firstFrame'] = first_frame
    if last_frame:
        item["lastFrame"] = last_frame
    if data.get("parent_task_id"):
        item["parentTaskId"] = data["parent_task_id"]
    if status == "cancelled" and error == _PROVIDER_CANCELLED:
        item["providerCancelled"] = True
    elif error:
        item["error"] = error
    return item


# 名称和收藏与「我的作品」共用作品状态，键为 video_task:<任务编号>。
_TASK_SELECT = """
SELECT t.*,
       w.id AS work_id,
       json_extract(s.metadata_json, '$.organization.trashed_at') AS work_trashed,
       ws.custom_title AS work_title,
       ws.starred AS work_starred
FROM video_studio_tasks t
LEFT JOIN video_studio_works w ON w.task_id = t.id
LEFT JOIN library_sources s ON s.id = w.source_id
LEFT JOIN work_item_states ws ON ws.work_key = 'video_task:' || t.id
"""


def _read_task_row(conn, task_id: str) -> Row | None:
    return conn.execute(_TASK_SELECT + " WHERE t.id = ?", (task_id,)).fetchone()


def _is_task_live(workspace: Path, task_id: str) -> bool:
    with _lock:
        task = _active.get((workspace, task_id))
        return bool(task and not task.done())


def register_video_status(conn: Connection) -> None:
    """为当前账户的只读索引注册视频状态函数，复用工作台的失联判定，不探测上游。"""
    workspace = resolve_db_path()

    def video_status(task_id: str, status: str, has_upstream: bool) -> str:
        return _display_status(status, has_upstream, _is_task_live(workspace, task_id))

    conn.create_function("video_status", 3, video_status)


def _active_count_for_workspace(workspace: Path) -> int:
    with _lock:
        stale = [key for key, task in _active.items() if key[0] == workspace and task.done()]
        for key in stale:
            del _active[key]
        return sum(1 for key in _active if key[0] == workspace)


def _retire_task(workspace: Path, task_id: str, finished: asyncio.Task[None]) -> None:
    with _lock:
        current = _active.get((workspace, task_id))
        if current is finished:
            del _active[(workspace, task_id)]
    if not finished.cancelled() and finished.exception() is not None:
        log.error("视频生成后台任务异常结束 (%s): %s", task_id, finished.exception())


def _request_digest(
    request: VideoGenerateIn,
    first_sha: str | None,
    last_sha: str | None,
) -> str:
    payload = [
        request.mode,
        request.prompt,
        request.negative_prompt.strip(),
        request.profile_id,
        request.aspect_ratio,
        request.duration_sec,
        request.resolution,
        request.with_audio,
        request.motion_level,
        request.seed.strip(),
        request.parent_task_id,
        first_sha,
        last_sha,
    ]
    return hashlib.sha256(json_dump(payload).encode("utf-8")).hexdigest()


def _mark_terminal_error(
    task_id: str,
    *,
    status: Literal["failed", "uncertain"],
    error: str,
    elapsed_sec: int,
    db_path: Path,
) -> None:
    cleaned = redact_secrets(error).strip()[:500]
    with connect(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """UPDATE video_studio_tasks
               SET status = ?, error = ?, elapsed_sec = MAX(elapsed_sec, ?),
                   updated_at = CURRENT_TIMESTAMP
               WHERE id = ? AND status IN ('queued', 'running', 'uncertain')""",
            (status, cleaned, elapsed_sec, task_id),
        )


async def _finalize_video(
    task_id: str,
    provider,
    job_id: str,
    download_url: str | None,
    inline_bytes: bytes | None,
    elapsed_sec: int,
    db_path: Path,
) -> None:
    if inline_bytes is not None:
        video_bytes = inline_bytes
    else:
        video_bytes, _ = await provider.download_video(job_id, download_url)

    try:
        mime_type, ext = sniff_video_mime(video_bytes)
        thumb_bytes = await asyncio.to_thread(extract_video_thumbnail, video_bytes, ext)
    except ValueError as exc:
        raise VideoRequestError('invalid_video', str(exc), definitely_rejected=False) from exc
    task_dir = _task_dir(task_id, db_path, create=True)
    video_file_path = task_dir / f"video{ext}"
    await asyncio.to_thread(_write_atomic, video_file_path, video_bytes)
    thumb_file_path = task_dir / "thumbnail.webp"
    await asyncio.to_thread(_write_atomic, thumb_file_path, thumb_bytes)

    doc_root = resolve_document_dir(db_path).resolve()
    rel_video = video_file_path.resolve().relative_to(doc_root).as_posix()
    rel_thumb = thumb_file_path.resolve().relative_to(doc_root).as_posix()
    digest = hashlib.sha256(video_bytes).hexdigest()

    with connect(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT status FROM video_studio_tasks WHERE id = ?", (task_id,)).fetchone()
        if row is None or row["status"] == "cancelled":
            return
        conn.execute(
            """UPDATE video_studio_tasks
               SET status = 'done',
                   progress = 100,
                   elapsed_sec = MAX(elapsed_sec, ?),
                   video_path = ?,
                   video_mime = ?,
                   video_sha256 = ?,
                   video_size_bytes = ?,
                   thumbnail_path = ?,
                   error = '',
                   updated_at = CURRENT_TIMESTAMP
               WHERE id = ?""",
            (elapsed_sec, rel_video, mime_type, digest, len(video_bytes), rel_thumb, task_id),
        )


async def _poll_until_settled(
    task_id: str,
    provider,
    job_id: str,
    db_path: Path,
    started_monotonic: float,
    initial_elapsed: int = 0,
) -> None:
    gateway = provider.protocol == 'fastaitoken'
    interval = FASTAITOKEN_POLL_INTERVAL_SECONDS if gateway else POLL_INTERVAL_SECONDS
    timeout = provider.poll_timeout_seconds if gateway else MAX_POLL_SECONDS
    transient_failures = 0
    while True:
        elapsed = initial_elapsed + max(0, int(monotonic() - started_monotonic))
        # 手动恢复查询后重新计时，累计耗时仅用于展示。
        if elapsed - initial_elapsed > timeout:
            _mark_terminal_error(
                task_id,
                status="uncertain",
                error="上游生成耗时超出自动轮询窗口，请点击「查询任务状态」核对最新结果。",
                elapsed_sec=elapsed,
                db_path=db_path,
            )
            return

        await asyncio.sleep(interval)
        elapsed = initial_elapsed + max(0, int(monotonic() - started_monotonic))
        try:
            polled = await provider.poll_video(job_id)
            transient_failures = 0
        except VideoRequestError as exc:
            transient_failures += 1
            # 查询被拒仅说明本次查询失败，不能推断上游生成任务已失败。
            if exc.definitely_rejected or transient_failures >= _MAX_TRANSIENT_POLL_ERRORS:
                _mark_terminal_error(task_id, status='uncertain', error=f'{exc}。{_UNCERTAIN_MESSAGE}',
                                     elapsed_sec=elapsed, db_path=db_path)
                return
            continue

        if polled.status in {"queued", "running"}:
            with connect(db_path) as conn:
                conn.execute("BEGIN IMMEDIATE")
                conn.execute(
                    """UPDATE video_studio_tasks
                       SET status = ?, progress = MAX(progress, ?), elapsed_sec = MAX(elapsed_sec, ?),
                           updated_at = CURRENT_TIMESTAMP
                       WHERE id = ? AND status IN ('queued', 'running')""",
                    (polled.status, polled.progress, elapsed, task_id),
                )
            continue

        if polled.status == "failed":
            _mark_terminal_error(
                task_id,
                status="failed",
                error=polled.error or "视频生成失败",
                elapsed_sec=elapsed,
                db_path=db_path,
            )
            return

        if polled.status == "cancelled":
            with connect(db_path) as conn:
                conn.execute("BEGIN IMMEDIATE")
                conn.execute(
                    """UPDATE video_studio_tasks
                       SET status = 'cancelled', error = ?, elapsed_sec = MAX(elapsed_sec, ?), updated_at = CURRENT_TIMESTAMP
                       WHERE id = ? AND status IN ('queued', 'running', 'uncertain')""",
                    (_PROVIDER_CANCELLED, elapsed, task_id),
                )
            return

        await _finalize_video(
            task_id,
            provider,
            job_id,
            polled.download_url,
            polled.inline_bytes,
            elapsed,
            db_path,
        )
        return


async def _run_video_task(
    task_id: str,
    connection: dict[str, Any],
    params: VideoGenerationParams,
    db_path: Path,
) -> None:
    started = monotonic()
    job_id = ""
    try:
        async with build_video_provider(connection) as provider:
            with connect(db_path) as conn:
                # 有参考视频时该列保存的是参考视频时长，否则是请求时长。
                seconds = conn.execute("SELECT duration_sec FROM video_studio_tasks WHERE id = ?", (task_id,)).fetchone()[0]
            with model_call_scope(connection, task_id, selection_reason=connection.get("selection_reason", "")), \
                    media_charge(connection, task_id, "video", seconds):
                created = await provider.create_video(params)
            job_id = created.job_id
            with connect(db_path) as conn:
                conn.execute("BEGIN IMMEDIATE")
                current = conn.execute("SELECT status FROM video_studio_tasks WHERE id = ?", (task_id,)).fetchone()
                if current is None or current["status"] == "cancelled":
                    if job_id:
                        await provider.cancel_video(job_id)
                    return
                conn.execute(
                    """UPDATE video_studio_tasks
                       SET status = ?, progress = ?, upstream_protocol = ?, upstream_job_id = ?,
                           updated_at = CURRENT_TIMESTAMP
                       WHERE id = ? AND status IN ('queued', 'running')""",
                    (created.status, created.progress,
                     'fastaitoken_shared' if connection['video_options'].get('requiresFastAITokenGateway') else provider.protocol,
                     job_id, task_id),
                )
            await _poll_until_settled(
                task_id,
                provider,
                job_id,
                db_path,
                started,
            )
    except asyncio.CancelledError:
        elapsed = max(0, int(monotonic() - started))
        with connect(db_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT status, upstream_job_id FROM video_studio_tasks WHERE id = ?", (task_id,)).fetchone()
            if row is not None and row["status"] in {"queued", "running"}:
                has_upstream = bool(job_id or row["upstream_job_id"])
                conn.execute(
                    """UPDATE video_studio_tasks
                       SET status = ?, error = ?, elapsed_sec = MAX(elapsed_sec, ?), updated_at = CURRENT_TIMESTAMP
                       WHERE id = ?""",
                    (
                        "uncertain" if has_upstream else "failed",
                        _UNCERTAIN_MESSAGE if has_upstream else "任务在提交上游前已停止。",
                        elapsed,
                        task_id,
                    ),
                )
        raise
    except PlatformQuotaExceeded as exc:
        _mark_terminal_error(task_id, status="failed", error=str(exc),
                             elapsed_sec=max(0, int(monotonic() - started)), db_path=db_path)
    except VideoRequestError as exc:
        elapsed = max(0, int(monotonic() - started))
        _mark_terminal_error(
            task_id,
            status="failed" if not job_id and exc.definitely_rejected else "uncertain",
            error=f'{exc}。{_UNCERTAIN_MESSAGE}' if job_id else str(exc),
            elapsed_sec=elapsed,
            db_path=db_path,
        )
    except Exception:
        elapsed = max(0, int(monotonic() - started))
        log.exception("视频任务执行发生未预期异常 (%s)", task_id)
        _mark_terminal_error(
            task_id,
            status="uncertain" if job_id else "failed",
            error=_UNCERTAIN_MESSAGE if job_id else "视频服务内部处理异常，尚未提交到上游服务。",
            elapsed_sec=elapsed,
            db_path=db_path,
        )


async def _resume_polling_task(
    task_id: str,
    connection: dict[str, Any],
    job_id: str,
    initial_elapsed: int,
    db_path: Path,
) -> None:
    started = monotonic()
    try:
        async with build_video_provider(connection) as provider:
            await _poll_until_settled(
                task_id,
                provider,
                job_id,
                db_path,
                started,
                initial_elapsed=initial_elapsed,
            )
    except asyncio.CancelledError:
        elapsed = initial_elapsed + max(0, int(monotonic() - started))
        with connect(db_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT status FROM video_studio_tasks WHERE id = ?", (task_id,)).fetchone()
            if row is not None and row["status"] in {"queued", "running"}:
                conn.execute(
                    """UPDATE video_studio_tasks
                       SET status = 'uncertain', error = ?, elapsed_sec = MAX(elapsed_sec, ?), updated_at = CURRENT_TIMESTAMP
                       WHERE id = ?""",
                    (_UNCERTAIN_MESSAGE, elapsed, task_id),
                )
        raise
    except VideoRequestError as exc:
        elapsed = initial_elapsed + max(0, int(monotonic() - started))
        _mark_terminal_error(
            task_id,
            status='uncertain',
            error=f'{exc}。{_UNCERTAIN_MESSAGE}',
            elapsed_sec=elapsed,
            db_path=db_path,
        )
    except Exception:
        elapsed = initial_elapsed + max(0, int(monotonic() - started))
        _mark_terminal_error(
            task_id,
            status="uncertain",
            error=_UNCERTAIN_MESSAGE,
            elapsed_sec=elapsed,
            db_path=db_path,
        )


def _lookup_service_name(connection: dict[str, Any], db_path: Path) -> str:
    connection_id = str(connection.get("connection_id") or "")
    if not connection_id:
        return "模型连接"
    if connection_id.startswith("platform:"):
        return "平台视频服务"
    with connect(db_path) as conn:
        row = conn.execute("SELECT name FROM model_connections WHERE id = ?", (connection_id,)).fetchone()
    return str(row["name"]) if row and row["name"] else "模型连接"


def _store_frame(
    task_dir: Path,
    prefix: str,
    frame: VideoFramePayload,
    raw: bytes,
    mime_type: str,
    width: int,
    height: int,
) -> dict[str, Any]:
    ext = ".png" if mime_type == "image/png" else ".webp" if mime_type == "image/webp" else ".jpg"
    _write_atomic(task_dir / f"{prefix}{ext}", raw)
    return {
        "id": f"{prefix}-{task_dir.name}",
        "label": frame.label,
        "url": make_frame_preview_data_url(raw),
        "width": width,
        "height": height,
        "source": "captured" if "截帧" in frame.label or "续拍" in frame.label else "upload",
    }


def _existing_task_or_conflict(conn, task_id: str, digest: str) -> Row | None:
    if conn.execute("SELECT 1 FROM video_studio_deleted_requests WHERE id = ?", (task_id,)).fetchone():
        raise VideoStudioConflict("该视频任务已删除，不会重新提交")
    existing = _read_task_row(conn, task_id)
    if existing is None:
        return None
    if existing["request_hash"] != digest:
        raise VideoStudioConflict("此请求编号已用于其他视频创作参数")
    return existing


async def submit_video(request: VideoGenerateIn) -> dict[str, Any]:
    """Validate, persist receipt and dispatch one non-retriable async video generation task."""
    if request.reference_video is not None and (request.mode != 'image_to_video' or request.first_frame or request.last_frame):
        raise ValueError('请单独上传参考视频，不要同时提交首尾帧')
    if request.omni_media and (request.mode != 'image_to_video' or request.first_frame or request.last_frame or request.reference_video is not None):
        raise ValueError('混合参考请单独提交，不可与首尾帧或视频编辑同时使用')
    if request.mode == "image_to_video" and request.first_frame is None and request.reference_video is None and not request.omni_media:
        raise ValueError("图生视频请先选择首帧图片")

    first_decoded: tuple[bytes, str, int, int] | None = None
    last_decoded: tuple[bytes, str, int, int] | None = None
    if request.mode == "image_to_video" and request.first_frame is not None:
        first_decoded = decode_frame_data_url(request.first_frame.data_url)
    if request.mode == "image_to_video" and request.last_frame is not None:
        last_decoded = decode_frame_data_url(request.last_frame.data_url)

    first_sha = hashlib.sha256(first_decoded[0]).hexdigest() if first_decoded else None
    last_sha = hashlib.sha256(last_decoded[0]).hexdigest() if last_decoded else None
    clip = await asyncio.to_thread(decode_reference_video, request.reference_video) if request.reference_video is not None else None
    if clip:
        first_sha = 'video:' + hashlib.sha256(clip[0]).hexdigest()
    omni_media: tuple[VideoFrameInput, ...] = ()
    counts = None
    if request.omni_media:
        decoded, counts = await asyncio.to_thread(decode_omni_media, request.omni_media)
        omni_media = tuple(VideoFrameInput(raw, mime) for raw, mime in decoded)
        # 类型、顺序和内容都参与幂等判定，保持旧任务摘要不变。
        first_sha = 'omni:' + json_dump([(mime, hashlib.sha256(raw).hexdigest()) for raw, mime in decoded])
    digest = _request_digest(request, first_sha, last_sha)
    task_id = request.request_id
    db_path = resolve_db_path()

    with connect(db_path) as conn:
        existing = _existing_task_or_conflict(conn, task_id, digest)
        if existing is not None:
            return _task_to_dict(existing)

    connection = resolve_purpose_connection("video", profile_id=request.profile_id)
    # 已受理任务按原编号查询；仅新任务按当前模型配置校验，避免历史参数再次提交。
    options = connection['video_options']
    if options.get('requiresFastAITokenGateway'):
        if not request.confirm_fastaitoken_gateway:
            raise VideoStudioConflict('请先确认本次使用已保存的密钥访问 video.fastaitoken.com',
                                      code='video_gateway_confirmation_required')
        connection = {**connection, 'model_base_url': _FASTAITOKEN_VIDEO_ROOT}
    if options.get('unavailableReason'):
        raise ValueError(options['unavailableReason'])
    ratio_key = 'imageAspectRatios' if request.mode == 'image_to_video' and 'imageAspectRatios' in options else 'aspectRatios'
    if omni_media and not options.get('supportsOmni'):
        raise ValueError('当前模型不支持混合参考')
    if bool(clip) != bool(options.get('supportsReferenceVideo')):
        raise ValueError('当前模型需要上传参考视频' if not clip else '当前模型不支持参考视频')
    for label, value, key in (
        ('分辨率', request.resolution, 'resolutions'), ('时长', request.duration_sec, 'durations'),
        ('画幅', request.aspect_ratio, ratio_key), ('生成模式', request.mode, 'modes'),
    ):
        if value not in options[key]:
            allowed = '、'.join(str(item) for item in options[key])
            raise ValueError(f'当前模型不支持此{label}，可选值为 {allowed}，请重新选择或调整模型设置')
    if options.get('publicMediaUpload') and request.seed.strip():
        raise ValueError('当前模型不支持指定随机种子')
    if request.with_audio and not options['supportsAudio'] and not options.get('nativeAudio'):
        raise ValueError('当前模型不支持有声视频')
    if request.motion_level and not options['supportsMotionLevel']:
        raise ValueError('当前模型不支持运动强度')
    if request.last_frame and (request.mode != 'image_to_video' or not options['supportsEndFrame']):
        raise ValueError('当前模式或模型不支持尾帧')
    if request.last_frame and options.get('endFrameResolution') and request.resolution != options['endFrameResolution']:
        raise ValueError(f"当前模型使用尾帧时仅支持 {options['endFrameResolution']} 分辨率")
    if request.first_frame and request.mode != 'image_to_video':
        raise ValueError('请切换到图生视频后使用首帧')
    configured_base = str(connection.get("connection_configured_base_url") or "").strip()
    if request.first_frame or clip or omni_media:
        if not request.confirm_data_boundary and (options.get('publicMediaUpload') or (
            configured_base and not _is_local_endpoint(configured_base)
        )):
            raise VideoStudioConflict(
                "发送参考素材到外部模型服务前，请先确认数据边界提示",
                code="video_data_boundary_confirmation_required",
            )

    service_name = _lookup_service_name(connection, db_path)
    task_dir = _task_dir(task_id, db_path, create=True)
    first_meta = (
        _store_frame(task_dir, "first_frame", request.first_frame, *first_decoded)
        if request.first_frame and first_decoded
        else None
    )
    if counts:
        # 与首帧互斥，复用输入元数据列，只存数量，不保存素材或公网链接。
        first_meta = {'omniMedia': counts}
    last_meta = (
        _store_frame(task_dir, "last_frame", request.last_frame, *last_decoded)
        if request.last_frame and last_decoded
        else None
    )

    aspect_ratio = request.aspect_ratio
    if first_decoded and options.get('followsFirstFrame'):
        # 历史记录使用与实际首帧最接近的画幅，网关不接收图片模式的比例参数。
        ratio = Fraction(first_decoded[2], first_decoded[3])
        aspect_ratio = min(options[ratio_key], key=lambda value: abs(Fraction(value.replace(':', '/')) - ratio))
    params = VideoGenerationParams(
        request_id=task_id,
        mode=request.mode,
        prompt=request.prompt,
        negative_prompt=request.negative_prompt.strip(),
        aspect_ratio=aspect_ratio,
        duration_sec=request.duration_sec,
        resolution=request.resolution,
        size_format=options['sizeFormat'],
        with_audio=request.with_audio or bool(options.get('nativeAudio')),
        motion_level=request.motion_level,
        seed=request.seed.strip(),
        first_frame=VideoFrameInput(data=first_decoded[0], mime_type=first_decoded[1]) if first_decoded else None,
        last_frame=VideoFrameInput(data=last_decoded[0], mime_type=last_decoded[1]) if last_decoded else None,
        reference_video=clip[0] if clip else None,
        omni_media=omni_media,
    )

    with _lock:
        if _active_count_for_workspace(db_path) >= MAX_ACTIVE_TASKS:
            raise VideoStudioBusy(f"最多同时进行 {MAX_ACTIVE_TASKS} 个视频任务，请等待当前任务完成后再试")
        with connect(db_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            existing = _existing_task_or_conflict(conn, task_id, digest)
            if existing is not None:
                return _task_to_dict(existing)
            conn.execute(
                """INSERT INTO video_studio_tasks(
                       id, request_hash, mode, prompt, negative_prompt, status, progress, elapsed_sec,
                       duration_sec, aspect_ratio, resolution, with_audio, motion_level, seed,
                       profile_id, model_name, service_name, first_frame_json, last_frame_json, parent_task_id
                   ) VALUES (?, ?, ?, ?, ?, 'queued', 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    task_id,
                    digest,
                    request.mode,
                    request.prompt,
                    request.negative_prompt.strip(),
                    clip[1] if clip else request.duration_sec,
                    clip[2] if clip else params.aspect_ratio,
                    request.resolution,
                    int(params.with_audio),
                    request.motion_level,
                    request.seed.strip(),
                    connection["profile_id"],
                    connection["model_name"],
                    service_name,
                    json_dump(first_meta) if first_meta else None,
                    json_dump(last_meta) if last_meta else None,
                    request.parent_task_id if request.mode == "image_to_video" else None,
                ),
            )
            created_row = _read_task_row(conn, task_id)
        bg = asyncio.create_task(_run_video_task(task_id, connection, params, db_path), name=f"video-studio-{task_id}")
        _active[(db_path, task_id)] = bg
        bg.add_done_callback(lambda finished: _retire_task(db_path, task_id, finished))

    return _task_to_dict(created_row)


def list_history(
    *,
    limit: int = 24,
    offset: int = 0,
    q: str = "",
    mode: str | None = None,
    status: str | None = None,
    starred: bool = False,
) -> dict[str, Any]:
    """分页列出视频任务，可按描述、模型或作品名称搜索，并按模式、状态和收藏筛选。"""
    clauses: list[str] = []
    args: list[Any] = []
    if q.strip():
        clauses.append("(instr(lower(t.prompt), lower(?)) > 0 OR instr(lower(t.model_name), lower(?)) > 0"
                       " OR instr(lower(COALESCE(ws.custom_title, '')), lower(?)) > 0)")
        term = q.strip()
        args.extend([term, term, term])
    if starred:
        clauses.append("ws.starred = 1")
    if mode:
        clauses.append("t.mode = ?")
        args.append(mode)
    if status:
        clauses.append("t.status = ?")
        args.append(status)

    where_sql = (" WHERE " + " AND ".join(clauses)) if clauses else ""
    sql = _TASK_SELECT + where_sql + " ORDER BY t.created_at DESC, t.id DESC LIMIT ? OFFSET ?"
    db_path = resolve_db_path()
    with connect(db_path) as conn:
        rows = conn.execute(sql, (*args, limit + 1, offset)).fetchall()
    items = [_task_to_dict(row, is_live=_is_task_live(db_path, row["id"])) for row in rows[:limit]]
    return {"items": items, "has_more": len(rows) > limit}


async def get_task_with_refresh(task_id: str) -> dict[str, Any] | None:
    """Return latest task state; probe upstream read-only status for orphaned/uncertain tasks."""
    db_path = resolve_db_path()
    # 同一工作区、同一任务只允许一个请求拉取结果，后续请求重读已落盘的状态。
    lock = _refresh_locks.setdefault((db_path, task_id), asyncio.Lock())
    waiting = lock.locked()
    async with lock:
        return await _refresh_task(task_id, db_path, query_upstream=not waiting)


async def _refresh_task(task_id: str, db_path: Path, *, query_upstream: bool) -> dict[str, Any] | None:
    with connect(db_path) as conn:
        row = _read_task_row(conn, task_id)
    if row is None:
        return None
    is_live = _is_task_live(db_path, task_id)
    if not query_upstream or is_live or row["status"] not in {"queued", "running", "uncertain"} or not row["upstream_job_id"]:
        return _task_to_dict(row, is_live=is_live)

    try:
        connection = get_profile_connection(row["profile_id"], check_quota=False)
    except Exception:
        return _task_to_dict(row)

    # 仅恢复创建时明确授权的路由，旧的主站任务仍在主站查询。
    if row['upstream_protocol'] == 'fastaitoken_shared':
        if not connection.get('video_options', {}).get('requiresFastAITokenGateway'):
            return {**_task_to_dict(row), 'status': 'uncertain', 'error': '原视频网关连接已变更，请恢复后查询。'}
        connection = {**connection, 'model_base_url': _FASTAITOKEN_VIDEO_ROOT}

    try:
        async with build_video_provider(connection) as provider:
            polled = await provider.poll_video(row["upstream_job_id"])
            if polled.status == "done":
                await _finalize_video(
                    task_id,
                    provider,
                    row["upstream_job_id"],
                    polled.download_url,
                    polled.inline_bytes,
                    int(row["elapsed_sec"] or 0),
                    db_path,
                )
            elif polled.status == "failed":
                _mark_terminal_error(
                    task_id,
                    status="failed",
                    error=polled.error or "视频生成失败",
                    elapsed_sec=int(row["elapsed_sec"] or 0),
                    db_path=db_path,
                )
            elif polled.status == "cancelled":
                with connect(db_path) as conn:
                    conn.execute("BEGIN IMMEDIATE")
                    conn.execute(
                        "UPDATE video_studio_tasks SET status='cancelled', error=?, updated_at=CURRENT_TIMESTAMP WHERE id=?",
                        (_PROVIDER_CANCELLED, task_id),
                    )
            else:
                with connect(db_path) as conn:
                    conn.execute("BEGIN IMMEDIATE")
                    updated = conn.execute(
                        """UPDATE video_studio_tasks
                           SET status=?, progress=MAX(progress, ?), error='', updated_at=CURRENT_TIMESTAMP
                           WHERE id=? AND status IN ('queued', 'running', 'uncertain')""",
                        (polled.status, polled.progress, task_id),
                    )
                    if not updated.rowcount:
                        current = _read_task_row(conn, task_id)
                        return _task_to_dict(current) if current else None
                with _lock:
                    if (db_path, task_id) not in _active and _active_count_for_workspace(db_path) < MAX_ACTIVE_TASKS:
                        bg = asyncio.create_task(
                            _resume_polling_task(
                                task_id,
                                connection,
                                row["upstream_job_id"],
                                int(row["elapsed_sec"] or 0),
                                db_path,
                            ),
                            name=f"video-studio-resume-{task_id}",
                        )
                        _active[(db_path, task_id)] = bg
                        bg.add_done_callback(lambda finished: _retire_task(db_path, task_id, finished))
    except VideoRequestError as exc:
        _mark_terminal_error(
            task_id,
            status='uncertain',
            error=f'{exc}。{_UNCERTAIN_MESSAGE}',
            elapsed_sec=int(row['elapsed_sec'] or 0),
            db_path=db_path,
        )
    except OSError:
        _mark_terminal_error(task_id, status='uncertain', error=f'视频保存失败。{_UNCERTAIN_MESSAGE}',
                             elapsed_sec=int(row['elapsed_sec'] or 0), db_path=db_path)

    with connect(db_path) as conn:
        updated = _read_task_row(conn, task_id)
    return _task_to_dict(updated, is_live=_is_task_live(db_path, task_id)) if updated is not None else None


async def cancel_task(task_id: str) -> dict[str, Any]:
    db_path = resolve_db_path()
    with connect(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        row = _read_task_row(conn, task_id)
        if row is None:
            raise VideoTaskNotFound("视频任务不存在")
        if row["status"] in {"done", "failed"}:
            raise VideoStudioConflict("当前任务已结束，无法取消")
        upstream_job_id = row["upstream_job_id"]
        profile_id = row["profile_id"]
        if row["status"] != "cancelled":
            conn.execute(
                "UPDATE video_studio_tasks SET status='cancelled', error='', updated_at=CURRENT_TIMESTAMP WHERE id=?",
                (task_id,),
            )

    with _lock:
        bg = _active.pop((db_path, task_id), None)
    if bg is not None and not bg.done():
        bg.cancel()
        try:
            await asyncio.wait({bg}, timeout=2.0)
        except Exception:
            pass

    if upstream_job_id and row['upstream_protocol'] != 'fastaitoken_shared':
        try:
            connection = get_profile_connection(profile_id, check_quota=False)
            async with build_video_provider(connection) as provider:
                await provider.cancel_video(upstream_job_id)
        except Exception:
            pass

    with connect(db_path) as conn:
        updated = _read_task_row(conn, task_id)
    return _task_to_dict(updated)


def delete_task(task_id: str) -> None:
    db_path = resolve_db_path()
    with _lock:
        bg = _active.pop((db_path, task_id), None)
    if bg is not None and not bg.done():
        bg.cancel()
    with connect(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        deleted = conn.execute("DELETE FROM video_studio_tasks WHERE id = ?", (task_id,))
        if not deleted.rowcount:
            raise VideoTaskNotFound("视频任务不存在")
    target = _task_dir(task_id, db_path, create=False)
    if target.is_dir():
        shutil.rmtree(target, ignore_errors=True)


def video_file(task_id: str) -> tuple[Path, str, str]:
    db_path = resolve_db_path()
    doc_root = resolve_document_dir(db_path)
    with connect(db_path) as conn:
        row = conn.execute(
            "SELECT status, video_path, video_mime FROM video_studio_tasks WHERE id = ?",
            (task_id,),
        ).fetchone()
    if row is None or row["status"] != "done" or not row["video_path"]:
        raise VideoTaskNotFound("视频文件不可用")
    path = _confined(doc_root, doc_root / row["video_path"])
    if not path.is_file():
        raise VideoTaskNotFound("视频文件不存在")
    return path, path.name if path.name != f"video{path.suffix}" else f"{task_id}{path.suffix}", row["video_mime"]


def thumbnail_file(task_id: str) -> tuple[Path, str]:
    db_path = resolve_db_path()
    doc_root = resolve_document_dir(db_path)
    with connect(db_path) as conn:
        row = conn.execute(
            "SELECT thumbnail_path, aspect_ratio FROM video_studio_tasks WHERE id = ?",
            (task_id,),
        ).fetchone()
    if row is None or not row["thumbnail_path"]:
        raise VideoTaskNotFound("视频缩略图不可用")
    path = _confined(doc_root, doc_root / row["thumbnail_path"])
    if not path.is_file():
        raise VideoTaskNotFound("视频缩略图不存在")
    return path, "image/webp"


_WORKS_SQL = """
SELECT w.id, w.task_id, w.source_id, w.metadata_json,
       strftime('%Y-%m-%dT%H:%M:%fZ', w.created_at) AS created_at,
       json_extract(s.metadata_json, '$.organization.trashed_at') AS trashed
FROM video_studio_works w
JOIN library_sources s ON s.id = w.source_id
"""


def archive_video_work(task_id: str) -> dict[str, Any]:
    """Create an independent library archive snapshot for one completed video task."""
    db_path = resolve_db_path()
    doc_root = resolve_document_dir(db_path)
    with connect(db_path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        previous = conn.execute(_WORKS_SQL + " WHERE w.task_id = ?", (task_id,)).fetchone()
        if previous:
            if previous["trashed"]:
                raise ArtifactConflict("该视频作品已移入文件库回收站，请先恢复")
            return {"id": previous["id"]}
        task = conn.execute("SELECT * FROM video_studio_tasks WHERE id = ?", (task_id,)).fetchone()
        if task is None or task["status"] != "done" or not task["video_path"]:
            raise VideoTaskNotFound("仅支持归档已完成的视频作品")
        video_path = _confined(doc_root, doc_root / task["video_path"])
        data = video_path.read_bytes()
        if task["video_sha256"] and hashlib.sha256(data).hexdigest() != task["video_sha256"]:
            raise ArtifactConflict("视频原文件已变化，未能归档")

        ext = video_path.suffix or ".mp4"
        safe_title = re.sub(r"\s+", " ", task["prompt"]).strip()[:48] or f"video-{task_id[:8]}"
        filename = _safe_filename(f"{safe_title}{ext}")
        from uuid import uuid4

        work_id = uuid4().hex
        archive_meta = {
            "size_bytes": len(data),
            "file_status": "ready",
            "text_parse_status": "not_required",
            "organization": {"folder_id": None},
            "video_studio": {"id": work_id, "task_id": task_id},
            "generated_video": {
                "model_name": task["model_name"],
                "sha256": hashlib.sha256(data).hexdigest(),
                "aspect_ratio": task["aspect_ratio"],
                "resolution": task["resolution"],
                "duration_sec": int(task["duration_sec"]),
                "with_audio": bool(task["with_audio"]),
            },
        }
        source_id, directory = write_archive_snapshot(
            conn,
            filename=filename,
            mime_type=task["video_mime"] or "video/mp4",
            source_uri=f"video-studio:{work_id}",
            text="",
            data=data,
            metadata=archive_meta,
            enabled=False,
        )
        try:
            conn.execute(
                "INSERT INTO video_studio_works(id, task_id, source_id, metadata_json) VALUES (?, ?, ?, ?)",
                (work_id, task_id, source_id, json_dump(archive_meta["generated_video"])),
            )
            conn.commit()
        except Exception:
            shutil.rmtree(directory, ignore_errors=True)
            raise
    return {"id": work_id}


def list_video_works() -> dict[str, Any]:
    with connect() as conn:
        rows = conn.execute(_WORKS_SQL + " WHERE trashed IS NULL ORDER BY w.created_at DESC, w.id DESC").fetchall()
    return {
        "items": [
            {
                "id": row["id"],
                "task_id": row["task_id"],
                "metadata": json.loads(row["metadata_json"]),
                "created_at": row["created_at"],
            }
            for row in rows
        ]
    }


def work_file(work_id: str) -> tuple[Path, str, str]:
    with connect() as conn:
        row = conn.execute(_WORKS_SQL + " WHERE w.id = ? AND trashed IS NULL", (work_id,)).fetchone()
    if row is None:
        raise VideoTaskNotFound("视频作品不存在")
    return get_source_file(row["source_id"])


async def shutdown_video_generations() -> None:
    loop = asyncio.get_running_loop()
    with _lock:
        tasks = [task for task in _active.values() if task.get_loop() is loop and not task.done()]
    for task in tasks:
        task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)

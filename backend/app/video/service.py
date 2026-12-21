from __future__ import annotations

import asyncio
import hashlib
import io
from pathlib import Path

import av
from PIL import Image

from ..agent.model_catalog import get_profile_connection
from ..artifacts.service import digest_file
from ..execution.workspace_files import WorkspaceFiles
from ..jobs.repository import JobExecutionError
from ..jobs.worker import JobControl, JobPaused
from ..secret_store import SecretStoreUnavailable
from ..workspace import current_workspace_root
from . import providers

KIND = "video.generate"


def _files(folder: str) -> WorkspaceFiles:
    root = current_workspace_root()
    return WorkspaceFiles(root / folder, boundary=root)


def _video_frame(stream, *, preview: bool):
    # 只允许内存或文件流中的 MP4，禁用外部协议和播放列表解析。
    with av.open(stream, format="mp4", options={"protocol_whitelist": ""}) as video:
        if not video.streams.video:
            raise ValueError("文件没有视频轨道")
        track = video.streams.video[0]
        if not 0 < track.width * track.height <= 4096 * 2160:
            raise ValueError("视频尺寸无效或超过 4K")
        if not preview and (not video.duration or video.duration > 10 * av.time_base):
            raise ValueError("请上传时长可识别且不超过 10 秒的参考视频")
        if not preview and not (720 <= track.width <= 3840 and 720 <= track.height <= 3840):
            raise ValueError("参考视频宽高各需在 720 至 3840 像素之间")
        frame = next(video.decode(video=0), None)
        if frame is None:
            raise ValueError("无法读取视频首帧")
        if preview:
            image = frame.to_image()
            image.thumbnail((640, 640))
            buffer = io.BytesIO()
            image.save(buffer, format="JPEG", quality=85)
            return buffer.getvalue()


def reference_metadata(content: bytes, mode: str) -> dict:
    """校验上传内容并返回摘要和实际类型，格式不符时拒绝入队。"""
    try:
        if mode == "video":
            if content[4:8] != b"ftyp":
                raise ValueError("请上传 MP4 视频")
            _video_frame(io.BytesIO(content), preview=False)
            return {"reference": hashlib.sha256(content).hexdigest(), "mime": "video/mp4"}
        with Image.open(io.BytesIO(content), formats=["JPEG", "PNG"]) as image:
            if image.width * image.height > 25_000_000:
                raise ValueError("图片不能超过 2500 万像素")
            mime = Image.MIME[image.format]
            image.load()
    except (OSError, av.FFmpegError, Image.DecompressionBombError) as exc:
        raise ValueError("参考素材格式错误或文件已损坏") from exc
    return {"reference": hashlib.sha256(content).hexdigest(), "mime": mime}


def store_reference(digest: str, content: bytes) -> None:
    """按工作区和内容摘要保存原始参考素材，供失败后重新生成。"""
    _files("video-references").write(digest, content, limit=32 * 1024 * 1024)


def thumbnail(job_id: str) -> bytes:
    """读取已授权任务的 JPEG 首帧。"""
    return _files(f"jobs/{job_id}").read("preview.jpg")


def _prepare_output(path: Path, files: WorkspaceFiles) -> str:
    digest, _ = digest_file(path)
    with path.open("rb") as stream:
        files.write("preview.jpg", _video_frame(stream, preview=True))
    return digest


def _interrupt(control: JobControl, message: str):
    job = control.job
    if control.service.get(job["id"], control.context)["cancel_requested"]:
        raise asyncio.CancelledError()
    control.service.repository.release(job["id"], job["owner_token"], "interrupted", message, control.context)
    raise JobPaused()


async def generate_video(job: dict, control: JobControl) -> dict:
    """提交一次远程生成，按检查点恢复查询，返回可下载的版本化成果标识。"""
    if job["recovered_artifacts"]:
        artifact = job["recovered_artifacts"][0]
        return {"artifact_id": artifact["id"], "version": artifact["version"], "filename": artifact["filename"]}
    request = job["request"]
    remote_id = job["checkpoint"].get("remote_id")
    if job["checkpoint"].get("external_outcome") == "unknown":
        _interrupt(control, "提交结果未知，请先到服务商核对任务，避免重复扣费")
    try:
        connection = get_profile_connection(selection=job["snapshot"]["model_selection"])
    except (ValueError, SecretStoreUnavailable) as exc:
        if remote_id:
            _interrupt(control, "原模型连接不可用，请恢复原配置后重试查询")
        raise JobExecutionError("模型连接不可用，请检查模型设置") from exc
    files = _files(f"jobs/{job['id']}")
    output = files.path(f"{job['owner_token']}.mp4")
    if not remote_id:
        reference = None
        if request.get("reference"):
            reference = _files("video-references").path(request["reference"])
            if not reference.is_file() or digest_file(reference)[0] != request["reference"]:
                raise JobExecutionError("参考素材已失效，请重新上传")
        # 先持久化不确定状态，进程在提交与收到任务号之间退出时禁止自动重发。
        control.checkpoint({"external_outcome": "unknown"})
        try:
            remote_id = await providers.submit(connection, request, reference, request.get("mime", ""))
        except providers.VideoRejected as exc:
            control.checkpoint({"external_outcome": "rejected"})
            raise JobExecutionError(str(exc)) from exc
        except Exception:
            _interrupt(control, "提交结果未知，请先到服务商核对任务，避免重复扣费")
        control.checkpoint({"remote_id": remote_id})
    try:
        async with asyncio.timeout(1200):
            while not await providers.poll(connection, remote_id, output):
                await asyncio.sleep(10)
        digest = await asyncio.to_thread(_prepare_output, output, files)
        artifact = await control.publish(output.name, f"video-{job['id'][:8]}.mp4", digest)
        return {"artifact_id": artifact["id"], "version": artifact["version"], "filename": artifact["filename"]}
    except providers.VideoRejected as exc:
        control.checkpoint({"external_outcome": "rejected"})
        raise JobExecutionError(str(exc)) from exc
    except Exception:
        _interrupt(control, "查询或保存视频未完成，重试将继续获取原任务结果")
    finally:
        output.unlink(missing_ok=True)

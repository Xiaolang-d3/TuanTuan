"""Video studio REST endpoints under auth workspace middleware."""
from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Response
from fastapi.responses import FileResponse

from ..chat.artifacts import ArtifactConflict
from ..secret_store import SecretStoreUnavailable
from ..video_studio.service import (
    VideoGenerateIn,
    VideoStudioConflict,
    VideoTaskNotFound,
    archive_video_work,
    cancel_task,
    delete_task,
    get_task_with_refresh,
    list_history,
    list_video_works,
    submit_video,
    thumbnail_file,
    video_file,
    work_file,
)

router = APIRouter()


@router.get("/video-studio/history")
def video_studio_history(
    limit: int = Query(24, ge=1, le=100),
    offset: int = Query(0, ge=0),
    q: str = Query("", max_length=4000),
    mode: Literal["text_to_video", "image_to_video"] | None = None,
    status: Literal["queued", "running", "done", "failed", "uncertain", "cancelled"] | None = None,
    starred: bool = False,
) -> dict:
    return list_history(limit=limit, offset=offset, q=q, mode=mode, status=status, starred=starred)


@router.post("/video-studio/generate", status_code=202)
async def video_studio_generate(request: VideoGenerateIn) -> dict:
    try:
        return await submit_video(request)
    except VideoStudioConflict as exc:
        raise HTTPException(status_code=409, detail=exc.detail()) from exc
    except SecretStoreUnavailable as exc:
        raise HTTPException(status_code=503, detail="模型凭证不可用，请检查视频模型设置") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=503, detail="视频任务存储失败，请检查磁盘空间后重试") from exc


@router.get("/video-studio/tasks/{task_id}")
async def video_studio_task(task_id: str) -> dict:
    item = await get_task_with_refresh(task_id)
    if item is None:
        raise HTTPException(status_code=404, detail="视频任务不存在")
    return item


@router.post("/video-studio/tasks/{task_id}/cancel")
async def video_studio_cancel(task_id: str) -> dict:
    try:
        return await cancel_task(task_id)
    except VideoTaskNotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except VideoStudioConflict as exc:
        raise HTTPException(status_code=409, detail=exc.detail()) from exc


@router.delete("/video-studio/tasks/{task_id}", status_code=204)
def video_studio_delete(task_id: str) -> Response:
    try:
        delete_task(task_id)
    except VideoTaskNotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return Response(status_code=204, headers={"Cache-Control": "no-store"})


@router.get("/video-studio/tasks/{task_id}/file")
def video_studio_file(task_id: str):
    try:
        path, filename, mime = video_file(task_id)
    except (VideoTaskNotFound, ValueError, OSError) as exc:
        raise HTTPException(status_code=404, detail="视频文件不可用") from exc
    return FileResponse(
        path,
        filename=filename,
        media_type=mime,
        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
    )


@router.get("/video-studio/tasks/{task_id}/thumbnail")
def video_studio_thumbnail(task_id: str):
    try:
        path, mime = thumbnail_file(task_id)
    except (VideoTaskNotFound, ValueError, OSError) as exc:
        raise HTTPException(status_code=404, detail="视频缩略图不可用") from exc
    return FileResponse(
        path,
        media_type=mime,
        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
    )


@router.post("/video-studio/works/{task_id}")
def video_studio_archive(task_id: str) -> dict:
    try:
        return archive_video_work(task_id)
    except ArtifactConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except (VideoTaskNotFound, ValueError) as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=503, detail="视频作品未能归档，请检查存储后重试") from exc


@router.get("/video-studio/works")
def video_studio_works() -> dict:
    return list_video_works()


@router.get("/video-studio/works/{work_id}/file")
def video_studio_work_file(work_id: str):
    try:
        path, filename, mime = work_file(work_id)
    except (VideoTaskNotFound, ValueError, OSError) as exc:
        raise HTTPException(status_code=404, detail="视频作品文件不可用") from exc
    return FileResponse(
        path,
        filename=filename,
        media_type=mime,
        headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
    )

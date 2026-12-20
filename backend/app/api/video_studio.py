"""Video project and generation APIs."""
from __future__ import annotations

import os
from typing import Literal

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, ConfigDict, Field

from ..models.video_adapters import VideoProviderError, VideoProviderUnavailable
from ..video_studio import asset_path, cancel_job, create_project, create_shot, job, list_history, poll_job, project, projects, retry_job, submit_generation

router = APIRouter(tags=["video-studio"])


class ProjectIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(default="未命名视频项目", min_length=1, max_length=120)


class ShotIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    prompt: str = Field(min_length=1, max_length=8000)
    mode: Literal["text-to-video", "image-to-video"] = "text-to-video"
    profile_id: str | None = Field(default=None, min_length=1, max_length=120)
    model_name: str = Field(default="", max_length=160)
    duration_seconds: float = Field(default=5, gt=0, le=60)
    resolution: Literal["1280x720", "1920x1080", "720x1280", "1080x1920"] = "1280x720"
    aspect_ratio: Literal["16:9", "9:16", "1:1"] = "16:9"
    reference_asset_id: str | None = Field(default=None, min_length=1, max_length=120)


class GenerateIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    shot_id: str = Field(min_length=1, max_length=120)
    request_id: str = Field(min_length=1, max_length=120)


@router.get("/video-studio/options")
def video_options() -> dict:
    models = [item.strip() for item in os.environ.get("TUANTUAN_VIDEO_MODELS", "").split(",") if item.strip()]
    return {
        "provider_configured": bool(os.environ.get("TUANTUAN_VIDEO_PROVIDER_URL", "").strip()),
        "models": [{"id": name, "name": name} for name in models],
        "modes": ["text-to-video", "image-to-video"],
        "durations": [5, 10],
        "resolutions": ["1280x720", "1920x1080", "720x1280", "1080x1920"],
    }


@router.post("/video-studio/projects", status_code=201)
def create_video_project(payload: ProjectIn) -> dict:
    return create_project(payload.title)


@router.get("/video-studio/projects")
def list_video_projects() -> dict:
    return {"items": projects()}


@router.get("/video-studio/projects/{project_id}")
def get_video_project(project_id: str) -> dict:
    result = project(project_id)
    if result is None:
        raise HTTPException(404, "视频项目不存在")
    return result


@router.post("/video-studio/projects/{project_id}/shots", status_code=201)
def add_video_shot(project_id: str, payload: ShotIn) -> dict:
    try:
        return create_shot(project_id, payload.model_dump())
    except ValueError as exc:
        raise HTTPException(404, str(exc)) from exc


@router.post("/video-studio/generate", status_code=202)
async def generate_video(payload: GenerateIn) -> dict:
    try:
        result = await submit_generation(payload.shot_id, payload.request_id)
    except VideoProviderUnavailable as exc:
        raise HTTPException(503, detail={"code": "video_provider_not_configured", "message": str(exc)}) from exc
    except VideoProviderError as exc:
        raise HTTPException(502, detail={"code": "video_provider_error", "message": str(exc)}) from exc
    except ValueError as exc:
        raise HTTPException(404, str(exc)) from exc
    return {"id": result["id"], "status": result["status"]}


@router.get("/video-studio/history")
def video_history(limit: int = Query(24, ge=1, le=100), offset: int = Query(0, ge=0), status: str | None = None) -> dict:
    return list_history(limit, offset, status)


@router.get("/video-studio/tasks/{task_id}")
def video_task(task_id: str) -> dict:
    result = job(task_id)
    if result is None:
        raise HTTPException(404, "视频任务不存在")
    return result


@router.get("/video-studio/tasks/{task_id}/completion")
async def video_task_completion(task_id: str, response: Response) -> dict:
    response.headers["Cache-Control"] = "no-store"
    result = await poll_job(task_id)
    if result is None:
        raise HTTPException(404, "视频任务不存在")
    return result


@router.post("/video-studio/tasks/{task_id}/retry", status_code=202)
async def retry_video_task(task_id: str) -> dict:
    try:
        result = await retry_job(task_id)
    except VideoProviderUnavailable as exc:
        raise HTTPException(503, detail={"code": "video_provider_not_configured", "message": str(exc)}) from exc
    except VideoProviderError as exc:
        raise HTTPException(502, detail={"code": "video_provider_error", "message": str(exc)}) from exc
    except ValueError as exc:
        raise HTTPException(404, str(exc)) from exc
    return result


@router.post("/video-studio/tasks/{task_id}/cancel")
def cancel_video_task(task_id: str) -> dict:
    result = cancel_job(task_id)
    if result is None:
        raise HTTPException(404, "视频任务不存在")
    return result


@router.get("/video-studio/assets/{asset_id}/file")
def video_asset_file(asset_id: str) -> FileResponse:
    result = asset_path(asset_id)
    if result is None or not result[0].is_file():
        raise HTTPException(404, "视频文件不可用")
    path, item = result
    return FileResponse(path, filename=item["filename"], media_type=item["mime_type"], headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})


@router.get("/video-studio/assets/{asset_id}/poster")
def video_asset_poster(asset_id: str) -> FileResponse:
    result = asset_path(asset_id)
    if result is None or result[1]["kind"] != "poster" or not result[0].is_file():
        raise HTTPException(404, "视频预览不可用")
    path, item = result
    return FileResponse(path, filename=item["filename"], media_type=item["mime_type"], headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})

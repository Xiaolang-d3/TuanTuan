"""Video projects, shots and persisted asynchronous generation jobs."""
from __future__ import annotations

import hashlib
import html
import json
import mimetypes
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx

from ..db import connect, json_dump, row_to_dict, rows_to_dicts
from ..models.video_adapters import (
    VideoProviderError,
    VideoProviderUnavailable,
    VideoStatus,
    decode_output_url,
    get_video_provider,
)
from ..workspace import current_workspace_root, resolve_db_path

TERMINAL_STATUSES = {"ready", "failed", "cancelled", "uncertain"}


def create_project(title: str) -> dict[str, Any]:
    project_id = str(uuid.uuid4())
    with connect() as conn:
        conn.execute("INSERT INTO video_projects (id, title) VALUES (?, ?)", (project_id, title.strip() or "未命名视频项目"))
    return project(project_id)  # type: ignore[return-value]


def projects() -> list[dict[str, Any]]:
    with connect() as conn:
        result = rows_to_dicts(conn.execute("SELECT * FROM video_projects ORDER BY updated_at DESC, id DESC").fetchall())
        for item in result:
            item["shots"] = rows_to_dicts(conn.execute("SELECT * FROM video_shots WHERE project_id=? ORDER BY sequence, id", (item["id"],)).fetchall())
    return result


def project(project_id: str) -> dict[str, Any] | None:
    with connect() as conn:
        item = row_to_dict(conn.execute("SELECT * FROM video_projects WHERE id=?", (project_id,)).fetchone())
        if item is not None:
            item["shots"] = rows_to_dicts(conn.execute("SELECT * FROM video_shots WHERE project_id=? ORDER BY sequence, id", (project_id,)).fetchall())
    return item


def create_shot(project_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    shot_id = str(uuid.uuid4())
    with connect() as conn:
        if conn.execute("SELECT 1 FROM video_projects WHERE id=?", (project_id,)).fetchone() is None:
            raise ValueError("视频项目不存在")
        sequence = conn.execute("SELECT COALESCE(MAX(sequence), 0) + 1 FROM video_shots WHERE project_id=?", (project_id,)).fetchone()[0]
        conn.execute(
            """INSERT INTO video_shots
            (id, project_id, sequence, prompt, mode, profile_id, model_name, duration_seconds, resolution, aspect_ratio, reference_asset_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (shot_id, project_id, sequence, payload["prompt"].strip(), payload["mode"], payload.get("profile_id"),
             payload.get("model_name", "").strip(), payload["duration_seconds"], payload["resolution"],
             payload["aspect_ratio"], payload.get("reference_asset_id")),
        )
        conn.execute("UPDATE video_projects SET status='active', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?", (project_id,))
    return shot(shot_id)  # type: ignore[return-value]


def shot(shot_id: str) -> dict[str, Any] | None:
    with connect() as conn:
        item = row_to_dict(conn.execute("SELECT * FROM video_shots WHERE id=?", (shot_id,)).fetchone())
        if item is not None:
            item["assets"] = rows_to_dicts(conn.execute("SELECT * FROM video_assets WHERE shot_id=? ORDER BY kind DESC, created_at", (shot_id,)).fetchall())
    return item


def list_history(limit: int, offset: int, status: str | None = None) -> dict[str, Any]:
    clauses = ["1=1"]
    params: list[Any] = []
    if status:
        clauses.append("j.status=?")
        params.append(status)
    query = f"""SELECT j.*, s.prompt, s.mode, s.duration_seconds, s.resolution, s.aspect_ratio,
        s.project_id, p.title AS project_title,
        (SELECT id FROM video_assets WHERE shot_id=s.id AND kind='video' LIMIT 1) AS video_asset_id,
        (SELECT id FROM video_assets WHERE shot_id=s.id AND kind='poster' LIMIT 1) AS poster_asset_id
        FROM video_generation_jobs j JOIN video_shots s ON s.id=j.shot_id
        JOIN video_projects p ON p.id=s.project_id
        WHERE {' AND '.join(clauses)} ORDER BY j.updated_at DESC, j.id DESC LIMIT ? OFFSET ?"""
    with connect() as conn:
        rows = rows_to_dicts(conn.execute(query, (*params, limit + 1, offset)).fetchall())
    return {"items": rows[:limit], "has_more": len(rows) > limit}


def job(job_id: str) -> dict[str, Any] | None:
    with connect() as conn:
        item = row_to_dict(conn.execute("""SELECT j.*, s.prompt, s.mode, s.duration_seconds, s.resolution,
            s.aspect_ratio, s.project_id, p.title AS project_title,
            (SELECT id FROM video_assets WHERE shot_id=s.id AND kind='video' LIMIT 1) AS video_asset_id,
            (SELECT id FROM video_assets WHERE shot_id=s.id AND kind='poster' LIMIT 1) AS poster_asset_id
            FROM video_generation_jobs j JOIN video_shots s ON s.id=j.shot_id
            JOIN video_projects p ON p.id=s.project_id WHERE j.id=?""", (job_id,)).fetchone())
    return item


async def submit_generation(shot_id: str, request_id: str) -> dict[str, Any]:
    item = shot(shot_id)
    if item is None:
        raise ValueError("视频镜头不存在")
    request_hash = hashlib.sha256(json.dumps({"request_id": request_id, "shot_id": shot_id, "prompt": item["prompt"], "profile_id": item["profile_id"], "model_name": item["model_name"], "duration": item["duration_seconds"], "resolution": item["resolution"], "mode": item["mode"]}, sort_keys=True).encode()).hexdigest()
    with connect() as conn:
        existing = conn.execute("SELECT id FROM video_generation_jobs WHERE request_hash=?", (request_hash,)).fetchone()
        if existing is not None:
            return job(existing[0])  # type: ignore[return-value]
        job_id = str(uuid.uuid4())
        conn.execute("INSERT INTO video_generation_jobs (id, shot_id, request_hash, provider_name, status) VALUES (?, ?, ?, ?, ?)", (job_id, shot_id, request_hash, "http-video", "queued"))
        conn.execute("UPDATE video_shots SET status='queued', error='' , updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?", (shot_id,))
    try:
        provider = get_video_provider()
        submission = await provider.submit({
            "prompt": item["prompt"], "mode": item["mode"], "model": item["model_name"] or None,
            "profile_id": item["profile_id"], "duration_seconds": item["duration_seconds"],
            "resolution": item["resolution"], "aspect_ratio": item["aspect_ratio"],
            "reference_asset_id": item["reference_asset_id"],
        })
    except (VideoProviderUnavailable, VideoProviderError) as exc:
        _set_job_status(job_id, "failed", str(exc))
        raise
    _set_job_status(job_id, submission.status, "", submission.provider_job_id)
    return job(job_id)  # type: ignore[return-value]


async def poll_job(job_id: str) -> dict[str, Any] | None:
    current = job(job_id)
    if current is None or current["status"] in TERMINAL_STATUSES:
        return current
    if not current["provider_job_id"]:
        return current
    try:
        status = await get_video_provider().status(current["provider_job_id"])
        if status.status == "ready":
            await _complete_job(current, status)
        else:
            _set_job_status(job_id, status.status, status.error)
    except (VideoProviderUnavailable, VideoProviderError) as exc:
        _set_job_status(job_id, "uncertain", str(exc))
    return job(job_id)


async def retry_job(job_id: str) -> dict[str, Any]:
    current = job(job_id)
    if current is None:
        raise ValueError("视频任务不存在")
    if current["status"] not in {"failed", "uncertain"}:
        return current
    with connect() as conn:
        retry_count = int(current["retry_count"]) + 1
        conn.execute("UPDATE video_generation_jobs SET retry_count=?, status='queued', error='', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?", (retry_count, job_id))
        conn.execute("UPDATE video_shots SET status='queued', error='', updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?", (current["shot_id"],))
    try:
        provider = get_video_provider()
        submission = await provider.submit({"prompt": current["prompt"], "mode": current["mode"], "model": current["model_name"] or None, "profile_id": current.get("profile_id"), "duration_seconds": current["duration_seconds"], "resolution": current["resolution"], "aspect_ratio": current["aspect_ratio"]})
    except (VideoProviderUnavailable, VideoProviderError) as exc:
        _set_job_status(job_id, "failed", str(exc))
        raise
    _set_job_status(job_id, submission.status, "", submission.provider_job_id)
    return job(job_id)  # type: ignore[return-value]


def cancel_job(job_id: str) -> dict[str, Any] | None:
    current = job(job_id)
    if current is None:
        return None
    if current["status"] not in TERMINAL_STATUSES:
        _set_job_status(job_id, "cancelled", "已取消")
    return job(job_id)


def asset_path(asset_id: str) -> tuple[Path, dict[str, Any]] | None:
    with connect() as conn:
        item = row_to_dict(conn.execute("SELECT * FROM video_assets WHERE id=?", (asset_id,)).fetchone())
    if item is None:
        return None
    root = current_workspace_root() or resolve_db_path().parent
    path = root / item["stored_path"]
    return path, item


async def _complete_job(current: dict[str, Any], status: VideoStatus) -> None:
    if not status.output_url:
        _set_job_status(current["id"], "uncertain", "视频服务已完成，但没有返回视频地址")
        return
    data, mime_type = await _download_output(status.output_url)
    root = current_workspace_root() or resolve_db_path().parent
    directory = root / "video_assets"
    directory.mkdir(parents=True, exist_ok=True)
    asset_id = str(uuid.uuid4())
    extension = mimetypes.guess_extension(mime_type) or ".mp4"
    filename = f"video-{asset_id}{extension}"
    relative_path = Path("video_assets") / filename
    (root / relative_path).write_bytes(data)
    poster_id = str(uuid.uuid4())
    poster_name = f"poster-{poster_id}.svg"
    poster_relative = Path("video_assets") / poster_name
    poster = _poster_svg(current["prompt"])
    (root / poster_relative).write_text(poster, encoding="utf-8")
    with connect() as conn:
        conn.execute("INSERT INTO video_assets (id, shot_id, kind, stored_path, filename, mime_type, size_bytes, duration_seconds) VALUES (?, ?, 'video', ?, ?, ?, ?, ?)", (asset_id, current["shot_id"], str(relative_path), filename, mime_type, len(data), current["duration_seconds"]))
        conn.execute("INSERT INTO video_assets (id, shot_id, kind, stored_path, filename, mime_type, size_bytes, duration_seconds) VALUES (?, ?, 'poster', ?, ?, 'image/svg+xml', ?, ?)", (poster_id, current["shot_id"], str(poster_relative), poster_name, len(poster.encode()), current["duration_seconds"]))
    _set_job_status(current["id"], "ready", "")


async def _download_output(output_url: str) -> tuple[bytes, str]:
    if output_url.startswith("data:"):
        return decode_output_url(output_url)
    parsed = urlparse(output_url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise VideoProviderError("视频服务返回了不可用的结果地址")
    async with httpx.AsyncClient(timeout=120, follow_redirects=True) as client:
        response = await client.get(output_url)
    if response.status_code >= 400:
        raise VideoProviderError("无法下载视频结果")
    return response.content, response.headers.get("content-type", "video/mp4").split(";", 1)[0]


def _set_job_status(job_id: str, status: str, error: str = "", provider_job_id: str = "") -> None:
    with connect() as conn:
        if provider_job_id:
            conn.execute("UPDATE video_generation_jobs SET provider_job_id=?, status=?, error=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), completed_at=CASE WHEN ? IN ('ready','failed','cancelled','uncertain') THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE completed_at END WHERE id=?", (provider_job_id, status, error[:500], status, job_id))
        else:
            conn.execute("UPDATE video_generation_jobs SET status=?, error=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), completed_at=CASE WHEN ? IN ('ready','failed','cancelled','uncertain') THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE completed_at END WHERE id=?", (status, error[:500], status, job_id))
        conn.execute("UPDATE video_shots SET status=?, error=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=(SELECT shot_id FROM video_generation_jobs WHERE id=?)", (status, error[:500], job_id))
        conn.execute("INSERT INTO video_generation_events (job_id, status, payload_json) VALUES (?, ?, ?)", (job_id, status, json_dump({"error": error[:500]} if error else {})))


def _poster_svg(prompt: str) -> str:
    label = html.escape(prompt.strip()[:90])
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><rect width="16" height="9" fill="#172033"/><text x="0.8" y="4.4" fill="#f5f7fb" font-size="0.55" font-family="sans-serif">{label}</text><text x="0.8" y="8.1" fill="#9ba8bd" font-size="0.35" font-family="sans-serif">视频生成预览</text></svg>'

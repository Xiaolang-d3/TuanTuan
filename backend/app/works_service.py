"""Unified works projection, lineage folding, state mutations, and batch ZIP export."""
from __future__ import annotations

import io
import json
import re
import sqlite3
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal

from PIL import Image

from .artifacts import final_works
from .artifacts.service import ArtifactService
from .chat.image_assets import asset_file
from .chat.studio_library import work_file
from .db import connect
from .extensions.contracts import ExtensionContext
from .library.sources import get_source_file
from .video_studio.service import video_file

WorkKind = Literal["image", "presentation", "video", "all"]
SortOrder = Literal["newest", "oldest", "name", "size"]

MAX_BATCH_KEYS = 100
MAX_ZIP_KEYS = 50
MAX_ZIP_BYTES = 256 * 1024 * 1024
MAX_PDF_PAGES = 100
WORK_KEY_RE = re.compile(r"^(?:image_work|image_asset|final_work|presentation|video_task|library_video):[A-Za-z0-9_-]{1,128}$")
_PPT_KINDS = ("ppt.generate", "ppt.quick_generate")


class WorkNotFoundError(LookupError):
    pass


class WorkValidationError(ValueError):
    pass


class WorkTooLargeError(ValueError):
    pass


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


def _iso_utc(raw: str | None) -> str:
    if not raw:
        return ""
    value = raw.strip().replace(" ", "T")
    return value if value.endswith("Z") else f"{value}Z"


def _natural_key(name: str) -> list[int | str]:
    return [int(part) if part.isdigit() else part.lower() for part in re.split(r"(\d+)", name)]


def validate_work_key(work_key: str) -> str:
    if not WORK_KEY_RE.fullmatch(work_key):
        raise WorkValidationError("无效的作品标识")
    return work_key


def _load_states(conn: sqlite3.Connection) -> dict[str, sqlite3.Row]:
    rows = conn.execute(
        "SELECT work_key, custom_title, starred, cover_key, trashed_at, purged_at, updated_at FROM work_item_states"
    ).fetchall()
    return {row["work_key"]: row for row in rows}


def _load_project_links(
    conn: sqlite3.Connection, kind: WorkKind | None = None,
) -> dict[tuple[str, str], list[dict]]:
    filters = {
        "image": "link.kind IN ('image', 'image_work')",
        "presentation": "link.kind IN ('presentation', 'final_work')",
        "video": "link.kind = 'library' OR (link.kind = 'document' AND link.source_id GLOB 'video_task:*')",
    }
    condition = filters[kind] if kind else " OR ".join(filters.values())
    rows = conn.execute(
        "SELECT link.kind, link.source_id, p.id AS project_id, p.name AS project_name "
        "FROM project_items link JOIN projects p ON p.id = link.project_id "
        f"WHERE {condition} "
        "ORDER BY p.updated_at DESC, p.id DESC"
    ).fetchall()
    grouped: dict[tuple[str, str], list[dict]] = {}
    for row in rows:
        grouped.setdefault((row["kind"], row["source_id"]), []).append(
            {"id": row["project_id"], "name": row["project_name"]}
        )
    return grouped


def _merge_projects(links: dict[tuple[str, str], list[dict]], refs: list[tuple[str, str]]) -> list[dict]:
    seen: set[str] = set()
    merged: list[dict] = []
    for ref in refs:
        for proj in links.get(ref, ()):
            if proj["id"] in seen:
                continue
            seen.add(proj["id"])
            merged.append(proj)
    return merged


def _pick_state(states: dict[str, sqlite3.Row], keys: list[str]) -> tuple[str | None, bool, str | None, str | None]:
    """Resolve effective title, starred, cover_key, trashed_at across member keys (head key wins)."""
    custom_title: str | None = None
    starred = False
    cover_key: str | None = None
    trashed_at: str | None = None
    for key in keys:
        row = states.get(key)
        if row is None:
            continue
        if custom_title is None and row["custom_title"]:
            custom_title = row["custom_title"]
        if row["starred"]:
            starred = True
        if cover_key is None and row["cover_key"]:
            cover_key = row["cover_key"]
        if trashed_at is None and row["trashed_at"]:
            trashed_at = row["trashed_at"]
    return custom_title, starred, cover_key, trashed_at


def _build_image_items(
    conn: sqlite3.Connection,
    states: dict[str, sqlite3.Row],
    links: dict[tuple[str, str], list[dict]],
    *, counts_only: bool = False,
) -> list[dict]:
    # 统计其他分类时仍按原图分组，但不读取提示词和归档图片详情。
    archive_fields = "" if counts_only else ", w.asset_json, w.created_at"
    archived_rows = conn.execute(
        f"SELECT w.id, w.asset_id{archive_fields} "
        "FROM image_studio_works w JOIN library_sources s ON s.id = w.source_id "
        "WHERE json_extract(s.metadata_json, '$.organization.trashed_at') IS NULL"
    ).fetchall()
    archived_by_asset = {row["asset_id"]: row for row in archived_rows}

    asset_fields = "" if counts_only else (
        ", a.operation_id AS task_id, a.conversation_id, a.metadata_json, "
        "t.prompt, t.size, t.model_name, t.created_at AS task_created_at"
    )
    asset_rows = conn.execute(
        f"SELECT a.id AS asset_id, t.source_asset_id{asset_fields} "
        "FROM chat_image_assets a JOIN image_studio_tasks t ON t.id = a.operation_id "
        "WHERE json_type(a.metadata_json, '$.kind') IS NULL OR json_extract(a.metadata_json, '$.kind') = 'image'"
    )

    nodes: dict[str, dict] = {}
    for row in asset_rows:
        asset_id = row["asset_id"]
        archived = archived_by_asset.get(asset_id)
        if counts_only:
            nodes[asset_id] = {
                "asset_id": asset_id, "source_asset_id": row["source_asset_id"],
                "key": f"image_work:{archived['id']}" if archived else f"image_asset:{asset_id}",
            }
            continue
        meta = json.loads(row["metadata_json"])
        if archived is not None:
            key = f"image_work:{archived['id']}"
            thumb = f"/image-studio/works/{archived['id']}/thumbnail"
            file_path = f"/image-studio/works/{archived['id']}/file"
            proj_ref = ("image_work", archived["id"])
        else:
            key = f"image_asset:{asset_id}"
            thumb = f"/chat-assets/{asset_id}/thumbnail"
            file_path = f"/chat-assets/{asset_id}/file"
            proj_ref = ("image", row["task_id"])

        nodes[asset_id] = {
            "asset_id": asset_id,
            "task_id": row["task_id"],
            "key": key,
            "origin": "archived" if archived is not None else "generated",
            "filename": meta.get("original_filename") or "image.png",
            "prompt": row["prompt"] or "",
            "model_name": row["model_name"] or meta.get("model_name") or "",
            "requested_size": row["size"] or "auto",
            "width": meta.get("width"),
            "height": meta.get("height"),
            "size_bytes": meta.get("size_bytes"),
            "created_at": _iso_utc(row["task_created_at"]),
            "conversation_id": row["conversation_id"],
            "source_asset_id": row["source_asset_id"],
            "thumbnail_path": thumb,
            "file_path": file_path,
            "project_ref": proj_ref,
        }

    # Include archived works whose original chat_image_assets row was deleted (e.g. conversation deleted).
    for archived in archived_rows:
        asset_id = archived["asset_id"]
        if asset_id in nodes:
            continue
        if counts_only:
            nodes[asset_id] = {"asset_id": asset_id, "source_asset_id": None, "key": f"image_work:{archived['id']}"}
            continue
        meta = json.loads(archived["asset_json"])
        nodes[asset_id] = {
            "asset_id": asset_id,
            "task_id": None,
            "key": f"image_work:{archived['id']}",
            "origin": "archived",
            "filename": meta.get("original_filename") or "image.png",
            "prompt": "",
            "model_name": meta.get("model_name") or "",
            "requested_size": "auto",
            "width": meta.get("width"),
            "height": meta.get("height"),
            "size_bytes": meta.get("size_bytes"),
            "created_at": _iso_utc(archived["created_at"]),
            "conversation_id": None,
            "source_asset_id": None,
            "thumbnail_path": f"/image-studio/works/{archived['id']}/thumbnail",
            "file_path": f"/image-studio/works/{archived['id']}/file",
            "project_ref": ("image_work", archived["id"]),
        }

    def find_root(start_id: str) -> str:
        cur = start_id
        seen: set[str] = set()
        while cur in nodes and cur not in seen:
            seen.add(cur)
            parent = nodes[cur]["source_asset_id"]
            if not parent or parent not in nodes:
                return cur
            cur = parent
        return cur

    groups: dict[str, list[dict]] = {}
    for node in nodes.values():
        state_row = states.get(node["key"])
        if state_row is not None and state_row["purged_at"]:
            continue
        root = find_root(node["asset_id"])
        groups.setdefault(root, []).append(node)

    items: list[dict] = []
    for chain in groups.values():
        if counts_only:
            _, starred, _, trashed = _pick_state(states, [n["key"] for n in chain])
            items.append({"kind": "image", "starred": starred, "trashed_at": trashed})
            continue
        chain.sort(key=lambda n: (n["created_at"], n["asset_id"]))
        head = chain[-1]
        # Head key takes precedence when resolving custom title, cover, or trash status.
        member_keys = [head["key"], *[n["key"] for n in reversed(chain[:-1])]]
        custom_title, starred, saved_cover_key, trashed_at = _pick_state(states, member_keys)
        cover_node = next((n for n in chain if n["key"] == saved_cover_key), head)

        proj_refs = [n["project_ref"] for n in chain if n["project_ref"] is not None]
        items.append({
            "key": head["key"],
            "cover_key": cover_node["key"],
            "kind": "image",
            "origin": head["origin"],
            "title": custom_title or head["filename"],
            "filename": cover_node["filename"],
            "summary": head["prompt"],
            "model_name": cover_node["model_name"],
            "requested_size": cover_node["requested_size"],
            "width": cover_node["width"],
            "height": cover_node["height"],
            "size_bytes": cover_node["size_bytes"],
            "created_at": head["created_at"],
            "conversation_id": head["conversation_id"],
            "task_id": cover_node["task_id"],
            "thumbnail_path": cover_node["thumbnail_path"] + "?size=480",
            "download_path": cover_node["file_path"],
            "starred": starred,
            "trashed_at": trashed_at,
            "project_ref": {"kind": head["project_ref"][0], "source_id": head["project_ref"][1]} if head["project_ref"] else None,
            "projects": _merge_projects(links, proj_refs),
            "_chain": chain,
            "slides": [],
            "_member_keys": member_keys,
        })
    return items


def _extract_ppt_artifacts(
    job_row: sqlite3.Row, *, include_slides: bool,
) -> tuple[list[dict], tuple[str, int] | None, str | None]:
    try:
        result = json.loads(job_row["result_json"] or "null")
    except ValueError:
        result = None
    artifacts = result.get("artifacts") if isinstance(result, dict) else None
    if not isinstance(artifacts, list):
        return [], None, None

    pngs: list[dict] = []
    pptx_key: tuple[str, int] | None = None
    pptx_name: str | None = None
    for item in artifacts:
        if not isinstance(item, dict):
            continue
        aid, ver, name = item.get("id"), item.get("version"), item.get("filename")
        if not isinstance(aid, str) or type(ver) is not int or not isinstance(name, str):
            continue
        lower = name.lower()
        if include_slides and lower.endswith(".png"):
            pngs.append(item)
        if lower.endswith(".pptx"):
            pptx_key = (aid, ver)
            pptx_name = name

    pngs.sort(key=lambda entry: _natural_key(entry["filename"]))
    slides = []
    for idx, entry in enumerate(pngs, 1):
        base = f"/artifacts/{entry['id']}/versions/{entry['version']}"
        slides.append({
            "index": idx, "label": f"第 {idx} 页",
            "preview_path": f"{base}/file", "thumbnail_path": f"{base}/thumbnail?size=240",
            "display_path": f"{base}/thumbnail?size=1600",
        })
    return slides, pptx_key, pptx_name


def _load_ppt_details(
    conn: sqlite3.Connection, items: list[dict], *, include_slides: bool, sort_by_size: bool = False,
) -> None:
    # 搜索和排序需要主题、文件名或大小，只有实际展示的作品需要整理幻灯片。
    presentations = [item for item in items if item.get("_job_id")]
    if not presentations:
        return
    jobs = conn.execute(
        "SELECT id, request_json, result_json FROM background_jobs WHERE id IN (SELECT value FROM json_each(?))",
        (json.dumps([item["_job_id"] for item in presentations]),),
    )
    jobs_by_id = {job["id"]: job for job in jobs}
    decks: dict[tuple[str, int], list[dict]] = {}
    for item in presentations:
        job = jobs_by_id[item["_job_id"]]
        try:
            req = json.loads(job["request_json"] or "{}")
        except ValueError:
            req = {}
        if isinstance(req, dict):
            if isinstance(req.get("conversation_id"), int):
                item["conversation_id"] = req["conversation_id"]
            if isinstance(req.get("topic"), str):
                item["summary"] = req["topic"].strip()
        if not include_slides and item["origin"] == "archived":
            continue
        slides, pptx_key, pptx_name = _extract_ppt_artifacts(job, include_slides=include_slides)
        item["slides"] = slides
        if slides:
            item["thumbnail_path"] = slides[0]["preview_path"].removesuffix("file") + "thumbnail?size=480"
        if item["origin"] == "archived":
            continue
        default_title = item["summary"] or pptx_name or "未命名演示文稿"
        item["title"] = item["title"] or default_title
        item["filename"] = pptx_name or f"{default_title}.pptx"
        if pptx_key:
            aid, ver = pptx_key
            item["download_path"] = f"/artifacts/{aid}/versions/{ver}/file"
            decks.setdefault(pptx_key, []).append(item)
    if (include_slides or sort_by_size) and decks:
        rows = conn.execute(
            "SELECT id, version, size FROM file_artifacts WHERE (id, version) IN "
            "(SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))",
            (json.dumps(list(decks)),),
        )
        for row in rows:
            for item in decks[(row["id"], row["version"])]:
                item["size_bytes"] = row["size"]


def _build_presentation_items(
    conn: sqlite3.Connection,
    states: dict[str, sqlite3.Row],
    links: dict[tuple[str, str], list[dict]],
    *, counts_only: bool = False,
) -> list[dict]:
    # 归档副本即使失去原文件也要保留。仅匹配来源版本，避免扫描全部产物。
    final_rows = conn.execute(
        "SELECT w.id, w.filename, w.size, w.created_at, a.job_id FROM final_works w "
        "LEFT JOIN file_artifacts a ON a.id = w.source_id AND a.version = w.source_version "
        "WHERE w.kind = 'presentation'"
    )
    job_rows = conn.execute(
        "SELECT id, updated_at FROM background_jobs "
        "WHERE kind IN ('ppt.generate', 'ppt.quick_generate') AND status = 'succeeded'"
    ).fetchall()
    jobs_by_id = {row["id"]: row for row in job_rows}

    covered_jobs: set[str] = set()
    items: list[dict] = []

    for row in final_rows:
        key = f"final_work:{row['id']}"
        job = jobs_by_id.get(row["job_id"])
        member_keys = [key]
        proj_refs: list[tuple[str, str]] = [("final_work", row["id"])]
        if job is not None:
            covered_jobs.add(job["id"])
            member_keys.append(f"presentation:{job['id']}")
            proj_refs.append(("presentation", job["id"]))

        if any(states.get(k) is not None and states[k]["purged_at"] for k in member_keys):
            continue
        custom_title, starred, _, trashed_at = _pick_state(states, member_keys)
        if counts_only:
            items.append({"kind": "presentation", "starred": starred, "trashed_at": trashed_at})
            continue
        items.append({
            "_job_id": job["id"] if job else None,
            "key": key,
            "cover_key": None,
            "kind": "presentation",
            "origin": "archived",
            "title": custom_title or row["filename"],
            "filename": row["filename"],
            "summary": "",
            "model_name": "",
            "requested_size": "",
            "width": None,
            "height": None,
            "size_bytes": row["size"],
            "created_at": _iso_utc(row["created_at"]),
            "conversation_id": None,
            "task_id": None,
            "thumbnail_path": None,
            "download_path": f"/works/final/{row['id']}/file",
            "starred": starred,
            "trashed_at": trashed_at,
            "project_ref": {"kind": "final_work", "source_id": row["id"]},
            "projects": _merge_projects(links, proj_refs),
            "versions": [],
            "slides": [],
            "_member_keys": member_keys,
        })

    for job in job_rows:
        if job["id"] in covered_jobs:
            continue
        key = f"presentation:{job['id']}"
        state_row = states.get(key)
        if state_row is not None and state_row["purged_at"]:
            continue
        custom_title, starred, _, trashed_at = _pick_state(states, [key])
        if counts_only:
            items.append({"kind": "presentation", "starred": starred, "trashed_at": trashed_at})
            continue
        items.append({
            "_job_id": job["id"],
            "key": key,
            "cover_key": None,
            "kind": "presentation",
            "origin": "record",
            "title": custom_title,
            "filename": "",
            "summary": "",
            "model_name": "",
            "requested_size": "",
            "width": None,
            "height": None,
            "size_bytes": None,
            "created_at": _iso_utc(job["updated_at"]),
            "conversation_id": None,
            "task_id": None,
            "thumbnail_path": None,
            "download_path": None,
            "starred": starred,
            "trashed_at": trashed_at,
            "project_ref": {"kind": "presentation", "source_id": job["id"]},
            "projects": _merge_projects(links, [("presentation", job["id"])]),
            "versions": [],
            "slides": [],
            "_member_keys": [key],
        })

    return items


def _build_video_items(
    conn: sqlite3.Connection, states: dict[str, sqlite3.Row], links: dict[tuple[str, str], list[dict]],
    *, counts_only: bool = False,
) -> list[dict]:
    # 归档是独立文件。优先展示可用的归档，沿用原任务键以保留收藏、改名和回收站状态。
    file_fields = "" if counts_only else """
        , s.title, s.original_filename, s.created_at, json_extract(s.metadata_json, '$.size_bytes') AS size_bytes,
          w.id AS archive_id, w.metadata_json
    """
    archived_fields = "" if counts_only else """
        , f.title, f.original_filename, f.created_at, f.size_bytes, f.archive_id, t.id AS live_task,
          t.prompt, t.thumbnail_path, t.duration_sec, json_extract(f.metadata_json, '$.model_name') AS model_name,
          json_extract(f.metadata_json, '$.aspect_ratio') AS aspect_ratio
    """
    task_fields = "" if counts_only else """
        , substr(t.prompt, 1, 48), t.video_path, t.created_at, t.video_size_bytes,
          NULL, t.id, t.prompt, t.thumbnail_path, t.duration_sec, t.model_name, t.aspect_ratio
    """
    rows = conn.execute(f"""
        WITH files AS (
            SELECT s.id AS source_id, w.task_id {file_fields}
            FROM library_sources s LEFT JOIN video_studio_works w ON w.source_id = s.id
            WHERE s.mime_type LIKE 'video/%' AND s.stored_path != ''
              AND coalesce(json_extract(s.metadata_json, '$.organization.trashed_at'), '') = ''
        )
        SELECT f.source_id, f.task_id {archived_fields}
        FROM files f LEFT JOIN video_studio_tasks t ON t.id = f.task_id
        UNION ALL
        SELECT NULL, t.id {task_fields}
        FROM video_studio_tasks t
        WHERE t.status = 'done' AND t.video_path != ''
          AND NOT EXISTS (SELECT 1 FROM files f WHERE f.task_id = t.id)
    """)
    items = []
    for row in rows:
        task_id, source_id = row["task_id"], row["source_id"]
        key = f"video_task:{task_id}" if task_id else f"library_video:{source_id}"
        if key in states and states[key]["purged_at"]:
            continue
        title, starred, _, trashed = _pick_state(states, [key])
        if counts_only:
            items.append({"kind": "video", "starred": starred, "trashed_at": trashed})
            continue
        filename = Path(row["original_filename"]).name
        ref = ("video", task_id) if row["live_task"] else ("library", str(source_id))
        download = f"/library/sources/{source_id}/file" if source_id else f"/video-studio/tasks/{task_id}/file"
        if row["archive_id"]:
            download = f"/video-studio/works/{row['archive_id']}/file"
        items.append({
            "key": key, "cover_key": None, "kind": "video",
            "duration_sec": row["duration_sec"],
            "origin": "archived" if row["archive_id"] else "generated" if task_id else "library",
            "title": title or row["title"] or filename, "filename": filename,
            "summary": row["prompt"] or "", "model_name": row["model_name"] or "",
            "requested_size": row["aspect_ratio"] or "", "width": None, "height": None,
            "size_bytes": row["size_bytes"], "created_at": _iso_utc(row["created_at"]),
            "conversation_id": None, "task_id": row["live_task"],
            "thumbnail_path": f"/video-studio/tasks/{task_id}/thumbnail" if row["thumbnail_path"] else None,
            "download_path": download, "starred": starred, "trashed_at": trashed,
            "project_ref": {"kind": ref[0], "source_id": ref[1]}, "projects": links.get(("document", key) if row["live_task"] else ref, []),
            "versions": [], "slides": [], "_member_keys": [key], "_video_source_id": source_id,
        })
    return items


_BUILDERS = {
    "image": _build_image_items,
    "presentation": _build_presentation_items,
    "video": _build_video_items,
}


def _load_all_items(conn: sqlite3.Connection, *, detail_kind: WorkKind | None = None) -> list[dict]:
    states = _load_states(conn)
    links = _load_project_links(conn, detail_kind)
    items = []
    for kind, build in _BUILDERS.items():
        items.extend(build(conn, states, links, counts_only=detail_kind is not None and detail_kind != kind))
    return items


def _expand_items(conn: sqlite3.Connection, items: list[dict]) -> None:
    _load_ppt_details(conn, items, include_slides=True)
    for item in items:
        if item["kind"] != "image":
            continue
        item["versions"] = [
            {
                "key": n["key"], "asset_id": n["asset_id"], "task_id": n["task_id"],
                "label": "v1 原图" if idx == 0 else f"v{idx + 1} 编辑",
                "prompt": n["prompt"], "model_name": n["model_name"], "requested_size": n["requested_size"],
                "width": n["width"], "height": n["height"], "size_bytes": n["size_bytes"],
                "created_at": n["created_at"], "file_path": n["file_path"],
                "thumbnail_path": n["thumbnail_path"] + "?size=480",
                "preview_path": n["thumbnail_path"] + "?size=1600",
            }
            for idx, n in enumerate(item["_chain"])
        ]


def _public_item(item: dict) -> dict:
    return {k: v for k, v in item.items() if not k.startswith("_")}


_KIND_LABELS = {"image": "图片", "presentation": "ppt 演示文稿", "video": "视频"}


def _matches_query(item: dict, words: list[str]) -> bool:
    parts = [
        _KIND_LABELS[item["kind"]],
        item["title"],
        item["filename"],
        item["summary"],
        item["model_name"],
        *(v["prompt"] for v in item.get("_chain", ())),
        *(p["name"] for p in item["projects"]),
    ]
    target = " ".join(part for part in parts if part).lower()
    return all(word in target for word in words)


def list_works(
    *,
    kind: WorkKind = "image",
    q: str = "",
    starred: bool = False,
    trashed: bool = False,
    sort: SortOrder = "newest",
    created_from: datetime | None = None,
    created_to: datetime | None = None,
    limit: int = 24,
    offset: int = 0,
) -> dict:
    """按关键词、星标、回收站和创建时间 [created_from, created_to) 返回作品分页及分类计数。

    kind 为 all 时跨类型统一排序分页，name 按标题升序，size 按字节数降序。
    """
    # 收藏词作为筛选条件，辅助词替换为空格以保留前后关键词的边界。
    words = re.sub(r"我收藏的|已收藏|收藏|生成的|作品|关于", " ", q.lower()).split()
    counts = {"image": 0, "presentation": 0, "video": 0, "trash": 0}
    filtered = []
    with connect() as conn:
        # 分页和详情分批查询，保持在同一读事务里。
        conn.execute("BEGIN")
        detail_kind = None if words or kind == "all" or created_from or created_to else kind
        all_items = _load_all_items(conn, detail_kind=detail_kind)
        counts["trash"] = sum(item["trashed_at"] is not None for item in all_items)
        starred_only = starred or "收藏" in q
        pool = [
            item for item in all_items
            if (item["trashed_at"] is not None) == trashed and (not starred_only or item["starred"])
        ]
        if created_from or created_to:
            # 不同来源的时间精度不一，按实际时刻比较，避免时区偏移和毫秒精度影响边界。
            start = created_from or datetime.min.replace(tzinfo=timezone.utc)
            end = created_to or datetime.max.replace(tzinfo=timezone.utc)
            pool = [
                item for item in pool
                if item["created_at"] and start <= datetime.fromisoformat(item["created_at"]) < end
            ]
        if words or (kind in ("all", "presentation") and sort in ("name", "size")):
            _load_ppt_details(conn, pool, include_slides=False, sort_by_size=sort == "size")
        for item in pool:
            if words and not _matches_query(item, words):
                continue
            counts[item["kind"]] += 1
            if kind == "all" or item["kind"] == kind:
                filtered.append(item)
        match sort:
            case "name":
                filtered.sort(key=lambda item: (item["title"].casefold(), item["key"]))
            case "size":
                filtered.sort(key=lambda item: (-(item["size_bytes"] or 0), item["key"]))
            case _:
                filtered.sort(key=lambda item: (item["created_at"], item["key"]), reverse=(sort == "newest"))
        page = filtered[offset : offset + limit]
        _expand_items(conn, page)
    return {
        "items": [_public_item(item) for item in page],
        "total": len(filtered),
        "has_more": offset + limit < len(filtered),
        "counts": counts,
    }


def _find_item(conn: sqlite3.Connection, work_key: str) -> dict:
    validate_work_key(work_key)
    kind = (
        "image" if work_key.startswith(("image_work:", "image_asset:"))
        else "presentation" if work_key.startswith(("final_work:", "presentation:"))
        else "video"
    )
    for item in _BUILDERS[kind](conn, _load_states(conn), _load_project_links(conn, kind)):
        if work_key in item["_member_keys"]:
            _expand_items(conn, [item])
            return item
    raise WorkNotFoundError("作品不存在")


def get_work(work_key: str) -> dict:
    with connect() as conn:
        return _public_item(_find_item(conn, work_key))


def _upsert_state(
    conn: sqlite3.Connection,
    key: str,
    *,
    custom_title: str | None | object = ...,
    starred: bool | object = ...,
    cover_key: str | None | object = ...,
    trashed_at: str | None | object = ...,
    purged_at: str | None | object = ...,
    now: str,
) -> None:
    existing = conn.execute(
        "SELECT custom_title, starred, cover_key, trashed_at, purged_at FROM work_item_states WHERE work_key = ?",
        (key,),
    ).fetchone()
    next_title = existing["custom_title"] if existing else None
    next_starred = existing["starred"] if existing else 0
    next_cover = existing["cover_key"] if existing else None
    next_trashed = existing["trashed_at"] if existing else None
    next_purged = existing["purged_at"] if existing else None
    if custom_title is not ...:
        next_title = custom_title
    if starred is not ...:
        next_starred = 1 if starred else 0
    if cover_key is not ...:
        next_cover = cover_key
    if trashed_at is not ...:
        next_trashed = trashed_at
    if purged_at is not ...:
        next_purged = purged_at
    conn.execute(
        "INSERT INTO work_item_states (work_key, custom_title, starred, cover_key, trashed_at, purged_at, updated_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?) "
        "ON CONFLICT(work_key) DO UPDATE SET "
        "custom_title = excluded.custom_title, starred = excluded.starred, cover_key = excluded.cover_key, "
        "trashed_at = excluded.trashed_at, purged_at = excluded.purged_at, updated_at = excluded.updated_at",
        (key, next_title, next_starred, next_cover, next_trashed, next_purged, now),
    )


def patch_work(
    work_key: str,
    *,
    title: str | None = None,
    starred: bool | None = None,
    trashed: bool | None = None,
) -> dict:
    """Update mutable user state (title, star, trash) for a work and its lineage."""
    clean_title: str | None = None
    if title is not None:
        clean_title = title.strip()
        if not clean_title or len(clean_title) > 200:
            raise WorkValidationError("作品名称须为 1 至 200 个字符")

    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        item = _find_item(conn, work_key)
        now = _now_iso()
        head_key = item["key"]
        if clean_title is not None or starred is not None:
            _upsert_state(
                conn,
                head_key,
                custom_title=clean_title if clean_title is not None else ...,
                starred=starred if starred is not None else ...,
                now=now,
            )
        if trashed is not None:
            stamp = now if trashed else None
            for k in item["_member_keys"]:
                _upsert_state(conn, k, trashed_at=stamp, now=now)
        conn.commit()
        return _public_item(_find_item(conn, head_key))


def purge_work(work_key: str) -> None:
    """Permanently hide/purge a work and all its version lineage keys from WorksPage."""
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        item = _find_item(conn, work_key)
        now = _now_iso()
        for k in item["_member_keys"]:
            _upsert_state(
                conn,
                k,
                trashed_at=item["trashed_at"] or now,
                purged_at=now,
                now=now,
            )
        conn.commit()


def set_work_cover(work_key: str, version_key: str) -> dict:
    """Pin one version inside a multi-version image lineage as its gallery cover."""
    validate_work_key(version_key)
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        item = _find_item(conn, work_key)
        if item["kind"] != "image":
            raise WorkValidationError("仅图片作品支持设置封面版本")
        if not any(v["key"] == version_key for v in item["versions"]):
            raise WorkValidationError("所选版本不属于该作品")
        now = _now_iso()
        for k in item["_member_keys"]:
            _upsert_state(conn, k, cover_key=version_key if k == item["key"] else None, now=now)
        conn.commit()
        return _public_item(_find_item(conn, item["key"]))


def _version_project_ref(ver: dict) -> tuple[str, str] | None:
    key = ver["key"]
    if key.startswith("image_work:"):
        return ("image_work", key.split(":", 1)[1])
    if key.startswith("image_asset:") and ver.get("task_id"):
        return ("image", ver["task_id"])
    return None


def purge_work_version(version_key: str) -> dict:
    """Permanently remove a single version from a multi-version image lineage."""
    validate_work_key(version_key)
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        item = _find_item(conn, version_key)
        if item["kind"] != "image":
            raise WorkValidationError("仅图片版本支持单独删除")
        if len(item["versions"]) <= 1:
            raise WorkValidationError("仅剩 1 个版本，请直接删除整件作品")
        remaining_keys = [v["key"] for v in item["versions"] if v["key"] != version_key]
        next_head_key = remaining_keys[-1]
        now = _now_iso()
        # Preserve custom title / star when the head version itself is deleted.
        if version_key == item["key"]:
            states = _load_states(conn)
            custom_title, starred, _, _ = _pick_state(states, item["_member_keys"])
            _upsert_state(
                conn,
                next_head_key,
                custom_title=custom_title if custom_title is not None else ...,
                starred=starred,
                now=now,
            )
        if item.get("cover_key") == version_key:
            _upsert_state(conn, next_head_key, cover_key=None, now=now)
        deleted_ver = next((v for v in item["versions"] if v["key"] == version_key), None)
        next_head_ver = next((v for v in item["versions"] if v["key"] == next_head_key), None)
        old_ref = _version_project_ref(deleted_ver) if deleted_ver else None
        new_ref = _version_project_ref(next_head_ver) if next_head_ver else None
        if old_ref and new_ref and old_ref != new_ref:
            conn.execute(
                "INSERT OR IGNORE INTO project_items (project_id, kind, source_id, created_at) "
                "SELECT project_id, ?, ?, created_at FROM project_items WHERE kind = ? AND source_id = ?",
                (new_ref[0], new_ref[1], old_ref[0], old_ref[1]),
            )
            conn.execute(
                "DELETE FROM project_items WHERE kind = ? AND source_id = ?",
                old_ref,
            )
        _upsert_state(conn, version_key, trashed_at=now, purged_at=now, cover_key=None, now=now)
        conn.commit()
        return _public_item(_find_item(conn, next_head_key))


def build_presentation_pdf(work_key: str, context: ExtensionContext) -> tuple[str, bytes]:
    """Assemble rendered presentation slide PNGs into a multi-page PDF."""
    context.check_workspace()
    with connect() as conn:
        item = _find_item(conn, work_key)
    if item["kind"] != "presentation" or not item["slides"]:
        raise WorkValidationError("该演示文稿暂不支持导出 PDF")
    if len(item["slides"]) > MAX_PDF_PAGES:
        raise WorkTooLargeError(f"单次导出 PDF 最多支持 {MAX_PDF_PAGES} 页")
    artifacts = ArtifactService()
    pages: list[Image.Image] = []
    for slide in item["slides"]:
        match = re.fullmatch(r"/artifacts/([^/]+)/versions/(\d+)/file", slide["preview_path"])
        if not match:
            continue
        aid, ver = match.group(1), int(match.group(2))
        try:
            path = artifacts.resolve(aid, ver, context)
        except (FileNotFoundError, ValueError):
            continue
        with Image.open(path) as img:
            pages.append(img.convert("RGB"))
    if not pages:
        raise WorkValidationError("未找到可用于导出 PDF 的幻灯片画面")
    buf = io.BytesIO()
    pages[0].save(buf, format="PDF", save_all=True, append_images=pages[1:], resolution=150.0)
    stem = Path(item["title"]).stem or Path(item["filename"]).stem or "presentation"
    return f"{stem}.pdf", buf.getvalue()


def batch_trash(keys: list[str], *, trashed: bool) -> list[str]:
    if not 1 <= len(keys) <= MAX_BATCH_KEYS:
        raise WorkValidationError(f"单次最多操作 {MAX_BATCH_KEYS} 件作品")
    for k in keys:
        validate_work_key(k)
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        items = _load_all_items(conn)
        by_key = {item["key"]: item for item in items}
        for item in items:
            for mk in item["_member_keys"]:
                by_key.setdefault(mk, item)
        now = _now_iso()
        stamp = now if trashed else None
        updated: list[str] = []
        for k in keys:
            item = by_key.get(k)
            if item is None:
                continue
            for mk in item["_member_keys"]:
                _upsert_state(conn, mk, trashed_at=stamp, now=now)
            updated.append(item["key"])
        conn.commit()
    return updated


def empty_trash() -> int:
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        now = _now_iso()
        cursor = conn.execute(
            "UPDATE work_item_states SET purged_at = ?, updated_at = ? "
            "WHERE trashed_at IS NOT NULL AND purged_at IS NULL",
            (now, now),
        )
        conn.commit()
        return cursor.rowcount


def _unique_arcname(name: str, used: set[str]) -> str:
    safe = Path(name).name or "work"
    if safe not in used:
        used.add(safe)
        return safe
    stem = Path(safe).stem
    suffix = Path(safe).suffix
    idx = 2
    while f"{stem} ({idx}){suffix}" in used:
        idx += 1
    candidate = f"{stem} ({idx}){suffix}"
    used.add(candidate)
    return candidate


def _resolve_download_payload(item: dict, context: ExtensionContext, artifacts: ArtifactService) -> tuple[str, bytes] | None:
    key = item.get("cover_key") or item["key"]
    kind_prefix, raw_id = key.split(":", 1)
    if item["kind"] == "video":
        source_id = item["_video_source_id"]
        path, filename, _ = get_source_file(source_id) if source_id else video_file(raw_id)
        return filename, path.read_bytes()
    if kind_prefix == "image_work":
        path, filename, _ = work_file(raw_id)
        return filename, path.read_bytes()
    if kind_prefix == "image_asset":
        path, filename, _ = asset_file(raw_id)
        return filename, path.read_bytes()
    if kind_prefix == "final_work":
        filename, _, payload = final_works.download_work(raw_id, context)
        return filename, payload
    if kind_prefix == "presentation" and item.get("download_path"):
        # Parse /artifacts/<aid>/versions/<ver>/file
        match = re.fullmatch(r"/artifacts/([^/]+)/versions/(\d+)/file", item["download_path"])
        if match:
            aid, ver = match.group(1), int(match.group(2))
            meta = artifacts.get(aid, ver, context)
            path = artifacts.resolve(aid, ver, context)
            return meta["filename"], path.read_bytes()
    return None


def build_batch_zip(keys: list[str], context: ExtensionContext) -> bytes:
    """Package selected downloadable works into an in-memory ZIP archive."""
    context.check_workspace()
    if not 1 <= len(keys) <= MAX_ZIP_KEYS:
        raise WorkValidationError(f"单次最多打包下载 {MAX_ZIP_KEYS} 件作品")
    for k in keys:
        validate_work_key(k)

    with connect() as conn:
        items = _load_all_items(conn)
        by_key = {item["key"]: item for item in items}
        _load_ppt_details(conn, [by_key[k] for k in keys if k in by_key], include_slides=False)

    artifacts = ArtifactService()
    entries: list[tuple[str, bytes]] = []
    used_names: set[str] = set()
    total_bytes = 0
    for k in keys:
        item = by_key.get(k)
        if item is None:
            continue
        try:
            resolved = _resolve_download_payload(item, context, artifacts)
        except (ValueError, FileNotFoundError, OSError):
            continue
        if resolved is None:
            continue
        filename, payload = resolved
        total_bytes += len(payload)
        if total_bytes > MAX_ZIP_BYTES:
            raise WorkTooLargeError("所选文件总大小超过 256 MB 打包上限")
        entries.append((_unique_arcname(item["title"] if Path(item["title"]).suffix else filename, used_names), payload))

    if not entries:
        raise WorkValidationError("所选作品中没有可下载的文件")

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, mode="w", compression=zipfile.ZIP_STORED) as archive:
        for arcname, payload in entries:
            archive.writestr(arcname, payload)
    return buffer.getvalue()

"""Unified Works API routes under authenticated workspace middleware."""
from __future__ import annotations

from typing import Literal

from urllib.parse import quote

from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

from ..extensions.contracts import ExtensionContext
from ..works_service import (
    SortOrder,
    WorkKind,
    WorkNotFoundError,
    WorkTooLargeError,
    WorkValidationError,
    batch_trash,
    build_batch_zip,
    build_presentation_pdf,
    empty_trash,
    get_work,
    list_works,
    patch_work,
    purge_work,
    purge_work_version,
    set_work_cover,
)

router = APIRouter(prefix="/works", tags=["works"])


class WorkPatchIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str | None = Field(default=None, max_length=200)
    starred: bool | None = None
    trashed: bool | None = None


class BatchKeysIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    keys: list[str] = Field(min_length=1, max_length=100)


class BatchTrashIn(BatchKeysIn):
    trashed: bool = True


class WorkCoverIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version_key: str = Field(min_length=1, max_length=200)


def _handle(fn):
    try:
        return fn()
    except WorkNotFoundError as exc:
        raise HTTPException(404, str(exc)) from None
    except WorkTooLargeError as exc:
        raise HTTPException(413, str(exc)) from None
    except WorkValidationError as exc:
        raise HTTPException(422, str(exc)) from None


@router.get("")
def works_list(
    response: Response,
    kind: WorkKind = "image",
    q: str = Query("", max_length=400),
    starred: bool = False,
    trashed: bool = False,
    sort: SortOrder = "newest",
    created_from: AwareDatetime | None = None,
    created_to: AwareDatetime | None = None,
    limit: int = Query(24, ge=1, le=100),
    offset: int = Query(0, ge=0),
):
    """返回筛选后的作品分页。创建时间范围为带时区的 ISO 时间，包含起点、排除终点。"""
    response.headers["Cache-Control"] = "no-store"
    return list_works(
        kind=kind, q=q, starred=starred, trashed=trashed, sort=sort,
        created_from=created_from, created_to=created_to, limit=limit, offset=offset,
    )


@router.get("/item/{work_key}")
def works_item(work_key: str, response: Response):
    response.headers["Cache-Control"] = "no-store"
    return _handle(lambda: get_work(work_key))


@router.patch("/item/{work_key}")
def works_patch(work_key: str, payload: WorkPatchIn, response: Response):
    response.headers["Cache-Control"] = "no-store"
    fields = payload.model_dump(exclude_unset=True)
    if not fields:
        raise HTTPException(422, "未提供需要更新的字段")
    return _handle(lambda: patch_work(work_key, **fields))


@router.delete("/item/{work_key}", status_code=204, response_class=Response)
def works_delete(work_key: str) -> Response:
    _handle(lambda: purge_work(work_key))
    return Response(status_code=204, headers={"Cache-Control": "no-store"})


@router.post("/item/{work_key}/cover")
def works_set_cover(work_key: str, payload: WorkCoverIn, response: Response):
    response.headers["Cache-Control"] = "no-store"
    return _handle(lambda: set_work_cover(work_key, payload.version_key))


@router.delete("/version/{version_key}")
def works_delete_version(version_key: str, response: Response):
    response.headers["Cache-Control"] = "no-store"
    return _handle(lambda: purge_work_version(version_key))


@router.get("/item/{work_key}/pdf")
def works_export_pdf(work_key: str):
    filename, pdf_bytes = _handle(lambda: build_presentation_pdf(work_key, ExtensionContext.current()))
    return Response(
        pdf_bytes,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename, safe='')}",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.post("/batch/trash")
def works_batch_trash(payload: BatchTrashIn, response: Response):
    response.headers["Cache-Control"] = "no-store"
    return _handle(lambda: {"updated": batch_trash(payload.keys, trashed=payload.trashed)})


@router.post("/trash/empty")
def works_empty_trash(response: Response):
    response.headers["Cache-Control"] = "no-store"
    return {"purged": empty_trash()}


@router.post("/batch/download")
def works_batch_download(payload: BatchKeysIn):
    archive = _handle(lambda: build_batch_zip(payload.keys, ExtensionContext.current()))
    return Response(
        archive,
        media_type="application/zip",
        headers={
            "Content-Disposition": "attachment; filename=\"tuantuan-works.zip\"",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )

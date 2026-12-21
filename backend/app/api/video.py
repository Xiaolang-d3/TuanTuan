from typing import Annotated, Literal

from fastapi import APIRouter, File, Form, Response, UploadFile
from pydantic import BaseModel, Field

from ..agent.model_binding import internal_model_selection
from ..agent.model_purposes import resolve_purpose_connection, selection_catalog
from ..db import connect
from ..extensions.runtime_snapshot import ExtensionRunSnapshot
from ..jobs.repository import JobConflict, JobNotFound, decode
from ..jobs.service import job_service
from ..models.selection import select_model_for_purpose
from ..secret_store import SecretStoreUnavailable
from ..video import providers, service
from .jobs import execute

router = APIRouter(prefix="/video-studio", tags=["video"])
_FIELDS = ("profile_id", "model_name", "prompt", "mode", "duration", "ratio", "resolution")


class RetryInput(BaseModel):
    """客户端为同一次重试生成并复用请求标识。"""

    idempotency_key: str = Field(min_length=1, max_length=80)


@router.get("/options")
def options():
    """列出当前账号可执行的视频模型及其有效参数组合。"""
    catalog = selection_catalog()
    selected = select_model_for_purpose(catalog, "video", strict_capabilities=catalog["strict_capabilities"])
    excluded = {item["profile_id"] for item in selected["excluded"]}
    sources = {item["id"]: item for item in catalog["connections"]}
    models = []
    for profile in catalog["profiles"]:
        if profile["id"] in excluded:
            continue
        source = sources[profile["connection_id"]]
        spec = providers.capabilities({**profile, "model_base_url": source.get("effective_base_url") or source.get("base_url")})
        if spec:
            models.append({"profile_id": profile["id"], "model_name": profile["model_name"], **spec})
    return {"models": models, "default_profile_id": selected["profile_id"]}


def _public(job):
    status = job["status"]
    result = job["result"] or {}
    return {
        **{key: job["request"][key] for key in _FIELDS},
        "id": job["id"], "status": status, "created_at": job["created_at"],
        "error": (job["error"] or "") if status in {"failed", "interrupted"} else "",
        "retryable": (status in {"failed", "interrupted"} and not job["cancel_requested"]
                      and job["checkpoint"].get("external_outcome") != "unknown"
                      and not (status == "failed" and job["checkpoint"].get("remote_id"))),
        "artifact_id": result.get("artifact_id"), "version": result.get("version", 1), "filename": result.get("filename", ""),
    }


def _task(job_id, context):
    job = job_service.get(job_id, context)
    if job["kind"] != service.KIND:
        raise JobNotFound("找不到视频任务")
    return job


@router.get("/tasks/{job_id}")
def task(job_id: str):
    """按当前工作区内的任务编号查询状态和成果。"""
    return execute(lambda context: _public(_task(job_id, context)))


@router.get("/tasks/{job_id}/thumbnail")
def preview(job_id: str):
    """仅提供已成功发布的视频首帧。"""
    def read(context):
        if _task(job_id, context)["status"] != "succeeded":
            raise JobNotFound("视频尚未生成")
        try:
            return Response(service.thumbnail(job_id), media_type="image/jpeg")
        except FileNotFoundError:
            raise JobNotFound("视频封面不存在") from None
    return execute(read)


@router.get("/history")
def history():
    """返回工作区视频记录，避免其他类型任务挤出已完成作品。"""
    def items(context):
        context.check_workspace()
        with connect() as conn:
            rows = conn.execute("SELECT * FROM background_jobs WHERE kind=? ORDER BY created_at DESC,id DESC", (service.KIND,))
            return {"items": [_public(decode(row)) for row in rows]}
    return execute(items)


@router.post("/generate", status_code=202)
def generate(
    profile_id: Annotated[str, Form(min_length=1, max_length=160)],
    prompt: Annotated[str, Form(min_length=1, max_length=2000)],
    mode: Annotated[Literal["text", "image", "video"], Form()],
    duration: Annotated[int, Form(ge=0)],
    ratio: Annotated[str, Form(max_length=20)],
    resolution: Annotated[str, Form(max_length=20)],
    idempotency_key: Annotated[str, Form(min_length=1, max_length=80)],
    file: Annotated[UploadFile | None, File()] = None,
):
    """校验选择和素材后直接入队，重复的同一请求返回原任务。"""
    def enqueue(context):
        context.check_workspace()
        if not prompt.strip() or (mode == "text") != (file is None):
            raise ValueError("请填写提示词，并按所选模式提供参考素材")
        try:
            connection = resolve_purpose_connection("video", profile_id)
        except SecretStoreUnavailable as exc:
            raise JobConflict("视频模型凭证不可用，请检查设置") from exc
        variant = {"mode": mode, "duration": duration, "ratio": ratio, "resolution": resolution}
        spec = providers.capabilities(connection)
        if not spec or variant not in spec["variants"]:
            raise ValueError("所选模型不支持此参数组合")
        request = {**variant, "profile_id": profile_id, "model_name": connection["model_name"], "prompt": prompt.strip()}
        if file is not None:
            limit = (10 if mode == "image" else 32) * 1024 * 1024
            content = file.file.read(limit + 1)
            if len(content) > limit:
                raise ValueError("图片不能超过 10 MB，视频不能超过 32 MB")
            request.update(service.reference_metadata(content, mode))
            service.store_reference(request["reference"], content)
        snapshot = ExtensionRunSnapshot(user_id=context.user_id, model_selection=internal_model_selection(connection))
        return _public(job_service.repository.enqueue(service.KIND, request, snapshot.model_dump(mode="json"), context, f"video:{idempotency_key}"))
    return execute(enqueue)


@router.post("/{job_id}/retry", status_code=202)
def retry(job_id: str, payload: RetryInput):
    """中断时恢复查询，明确失败时使用原始请求和模型绑定创建新尝试。"""
    def run(context):
        job = _task(job_id, context)
        if not _public(job)["retryable"]:
            raise JobConflict("任务尚未失败或提交结果未知，不能重复提交")
        if job["status"] == "interrupted":
            return _public(job_service.resume(job_id, context))
        return _public(job_service.repository.enqueue(
            service.KIND, job["request"], job["snapshot"], context, f"retry:{job_id}:{payload.idempotency_key}",
        ))
    return execute(run)

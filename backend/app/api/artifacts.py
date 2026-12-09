from fastapi import APIRouter, HTTPException, Response
from fastapi.responses import FileResponse

from ..artifacts.service import ArtifactService, public_artifact
from ..extensions.contracts import ExtensionContext
from ..jobs.repository import JobConflict, JobNotFound

router = APIRouter(tags=["artifacts"])
artifacts = ArtifactService()


def execute(operation):
    try:
        return operation(ExtensionContext.current())
    except (FileNotFoundError, JobNotFound):
        raise HTTPException(404, "文件成果不存在", headers={"Cache-Control": "no-store"}) from None
    except PermissionError:
        raise HTTPException(403, "无权读取此成果", headers={"Cache-Control": "no-store"}) from None
    except JobConflict as exc:
        raise HTTPException(409, str(exc), headers={"Cache-Control": "no-store"}) from None
    except ValueError as exc:
        raise HTTPException(400, str(exc), headers={"Cache-Control": "no-store"}) from None


@router.get("/jobs/{job_id}/artifacts")
def job_artifacts(job_id: str, response: Response):
    response.headers["Cache-Control"] = "no-store"
    return execute(lambda context: {"artifacts": [public_artifact(item) for item in artifacts.list_for_job(job_id, context)]})


@router.get("/artifacts/{artifact_id}/versions/{version}")
def artifact_detail(artifact_id: str, version: int, response: Response):
    response.headers["Cache-Control"] = "no-store"
    return execute(lambda context: public_artifact(artifacts.get(artifact_id, version, context)))


@router.get("/artifacts/{artifact_id}/versions/{version}/file")
def artifact_file(artifact_id: str, version: int):
    def resolve(context):
        item = artifacts.get(artifact_id, version, context)
        path = artifacts.resolve(artifact_id, version, context)
        return FileResponse(path, filename=item["filename"], media_type=item["media_type"], headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})
    return execute(resolve)

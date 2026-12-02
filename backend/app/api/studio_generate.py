from fastapi import APIRouter, HTTPException

from ..agent.image_selection import ImageModelCredentialsUnavailable, ImageModelUnavailable, ImageSelectionConflict
from ..chat.studio_generate import GenerateIn, StudioBusy, StudioConflict, studio_options, submit, submission_error_message
from ..secret_store import SecretStoreUnavailable

router = APIRouter()


@router.get("/image-studio/options")
def image_studio_options() -> dict:
    return studio_options()


@router.post("/image-studio/generate", status_code=202)
async def image_studio_generate(request: GenerateIn) -> dict:
    return await _submit_response(submit(request))


async def _submit_response(operation) -> dict:
    try:
        return {"id": await operation}
    except ImageSelectionConflict as exc:
        raise HTTPException(status_code=409, detail=exc.detail()) from exc
    except StudioBusy as exc:
        raise HTTPException(status_code=409, detail={"code": "image_studio_busy", "message": str(exc)}) from exc
    except StudioConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except (ImageModelUnavailable, ImageModelCredentialsUnavailable) as exc:
        # These errors come from model binding, before creating a studio task.
        credentials_unavailable = isinstance(exc, ImageModelCredentialsUnavailable)
        raise HTTPException(status_code=503 if credentials_unavailable else 400, detail=submission_error_message(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except SecretStoreUnavailable as exc:
        raise HTTPException(status_code=503, detail=submission_error_message(exc)) from exc

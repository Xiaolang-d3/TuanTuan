from fastapi import APIRouter, HTTPException

from ..agent.image_selection import ImageModelCredentialsUnavailable, ImageModelUnavailable, ImageSelectionConflict
from ..chat.studio_generate import (
    GenerateIn, StudioBusy, StudioConflict, StudioProposalNotFound, SubmitChatProposalIn,
    studio_options, submit, submit_chat_proposal,
)
from ..secret_store import SecretStoreUnavailable

router = APIRouter()
_CREDENTIALS_ERROR = "模型凭证不可用，请检查图片模型设置"


@router.get("/image-studio/options")
def image_studio_options() -> dict:
    return studio_options()


@router.post("/image-studio/generate", status_code=202)
async def image_studio_generate(request: GenerateIn) -> dict:
    return await _submit_response(submit(request))


@router.post("/image-studio/chat-proposals/{message_id}/submit", status_code=202)
async def image_studio_chat_proposal(message_id: int, request: SubmitChatProposalIn) -> dict:
    return await _submit_response(submit_chat_proposal(message_id, request), chat_proposal=True)


async def _submit_response(operation, *, chat_proposal: bool = False) -> dict:
    try:
        return {"id": await operation}
    except StudioProposalNotFound as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ImageSelectionConflict as exc:
        raise HTTPException(status_code=409, detail=exc.detail()) from exc
    except StudioBusy as exc:
        raise HTTPException(status_code=409, detail={"code": "image_studio_busy", "message": str(exc)}) from exc
    except StudioConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except (ImageModelUnavailable, ImageModelCredentialsUnavailable) as exc:
        # These errors come from model binding, before creating a studio task.
        credentials_unavailable = isinstance(exc, ImageModelCredentialsUnavailable)
        message = _CREDENTIALS_ERROR if credentials_unavailable else str(exc)
        detail = {"code": "image_studio_model_unavailable", "message": message} if chat_proposal else message
        raise HTTPException(status_code=503 if credentials_unavailable else 400, detail=detail) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except SecretStoreUnavailable as exc:
        raise HTTPException(status_code=503, detail=_CREDENTIALS_ERROR) from exc

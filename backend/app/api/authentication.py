from __future__ import annotations

from typing import Any
from fastapi import File, HTTPException, Request, UploadFile
from fastapi.responses import Response
from ..api.schemas import AccountUpdateIn, LoginIn, PasswordChangeIn, RegisterIn
from ..auth import (
    authenticate,
    avatar_path,
    change_password,
    create_initial_user,
    current_user,
    delete_avatar,
    get_account,
    public_auth_config,
    register_user,
    revoke_session,
    save_avatar,
    update_account,
)
from ..web_session import (
    WEB_SESSION_TTL, clear_web_session, request_authorization, set_web_session,
    wants_web_session, web_session_expiry, web_session_payload,
)
from fastapi import APIRouter


router = APIRouter()


@router.get("/auth/config")
def get_auth_config() -> dict[str, bool]:
    return public_auth_config()


def _session_response(request: Request, response: Response, token: str, *, web: bool) -> dict[str, Any]:
    user = get_account(int(current_user(f"Bearer {token}")["id"]))
    if web:
        set_web_session(request, response, token)
        return web_session_payload(token, user)
    return {"access_token": token, "token_type": "bearer", "user": user}


@router.post("/auth/login")
def login(payload: LoginIn, request: Request, response: Response) -> dict[str, Any]:
    web = wants_web_session(request)
    token = authenticate(
        payload.email,
        payload.password,
        client=request.client.host if request.client else None,
        ttl_seconds=WEB_SESSION_TTL if web else None,
    )
    return _session_response(request, response, token, web=web)


@router.post("/auth/register")
def register(payload: RegisterIn, request: Request, response: Response) -> dict[str, Any]:
    web = wants_web_session(request)
    token = register_user(payload.email, payload.password, ttl_seconds=WEB_SESSION_TTL if web else None)
    return _session_response(request, response, token, web=web)


@router.post("/auth/bootstrap")
def bootstrap_admin(payload: RegisterIn, request: Request, response: Response) -> dict[str, Any]:
    web = wants_web_session(request)
    token = create_initial_user(payload.email, payload.password, ttl_seconds=WEB_SESSION_TTL if web else None)
    return _session_response(request, response, token, web=web)


@router.post("/auth/logout", status_code=204)
def logout(request: Request) -> Response:
    revoke_session(request_authorization(request))
    response = Response(status_code=204)
    if "Authorization" not in request.headers:
        clear_web_session(request, response)
    return response


@router.get("/auth/me")
def get_current_user(request: Request) -> dict[str, Any]:
    authorization = request_authorization(request) or ""
    user = get_account(int(current_user(authorization)["id"]))
    if "Authorization" not in request.headers:
        return web_session_payload(authorization.removeprefix("Bearer "), user)
    return {"user": user}


@router.patch("/auth/me")
def patch_current_user(payload: AccountUpdateIn, request: Request) -> dict[str, Any]:
    user = current_user(request_authorization(request))
    return {"user": update_account(int(user["id"]), payload.display_name)}


@router.post("/auth/me/password")
def change_current_password(payload: PasswordChangeIn, request: Request, response: Response) -> dict[str, Any]:
    authorization = request_authorization(request) or ""
    user = current_user(authorization)
    web = "Authorization" not in request.headers
    token = change_password(
        int(user["id"]), payload.current_password, payload.new_password,
        client=request.client.host if request.client else None,
        expires_at=web_session_expiry(authorization.removeprefix("Bearer ")) if web else None,
    )
    return _session_response(request, response, token, web=web)


@router.get("/auth/me/avatar")
def get_current_avatar(request: Request) -> Response:
    user = current_user(request_authorization(request))
    path = avatar_path(int(user["id"]))
    if path is None:
        raise HTTPException(status_code=404, detail="还没有上传头像")
    return Response(content=path.read_bytes(), media_type="image/jpeg", headers={"Cache-Control": "private, no-cache"})


@router.post("/auth/me/avatar")
async def upload_current_avatar(request: Request, file: UploadFile = File(...)) -> dict[str, Any]:
    user = current_user(request_authorization(request))
    try:
        content = await file.read(2 * 1024 * 1024 + 1)
        account = save_avatar(int(user["id"]), file.filename or "avatar.jpg", content)
    finally:
        await file.close()
    return {"user": account}


@router.delete("/auth/me/avatar")
def remove_current_avatar(request: Request) -> dict[str, Any]:
    user = current_user(request_authorization(request))
    return {"user": delete_avatar(int(user["id"]))}

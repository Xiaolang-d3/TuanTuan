from __future__ import annotations

from typing import Any
from fastapi import BackgroundTasks, File, HTTPException, Request, UploadFile
from fastapi.responses import Response
from ..api.schemas import (
    AccountUpdateIn, EmailOtpAddressIn, EmailOtpCodeIn, EmailOtpEnableIn, EmailOtpLoginIn,
    LoginIn, PasswordChangeIn, RegisterIn,
)
from ..auth import (
    QQ_ACCOUNT_SUFFIX,
    authenticate,
    authenticate_email_code,
    avatar_path,
    change_password,
    create_initial_user,
    current_user,
    delete_avatar,
    get_account,
    public_auth_config,
    register_user,
    request_email_login_code,
    request_email_otp_enrollment,
    revoke_session,
    save_avatar,
    update_account,
)
from ..email_otp import confirm_email_otp_enrollment, create_enrollment_ticket, email_otp_available, is_email_otp_enabled
from ..web_session import (
    WEB_SESSION_TTL, clear_web_session, request_authorization, set_web_session,
    wants_web_session, web_session_expiry, web_session_payload,
)
from fastapi import APIRouter


router = APIRouter()


@router.get("/auth/config")
def get_auth_config() -> dict[str, bool]:
    """返回登录页可用的认证方式和初始化状态。"""
    return {**public_auth_config(), "email_otp_available": email_otp_available()}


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
    result = _session_response(request, response, token, web=web)
    user = result["user"]
    ticket = create_enrollment_ticket(user["id"], user["email"], token)
    if ticket is not None:
        result["email_otp_enrollment_ticket"] = ticket
    return result


def _require_email_otp() -> None:
    if not email_otp_available():
        raise HTTPException(503, "邮箱验证码暂不可用，请稍后再试")


@router.post("/auth/email-otp/login/request")
async def send_email_login_code(
    payload: EmailOtpAddressIn, request: Request, background_tasks: BackgroundTasks,
) -> dict[str, bool]:
    """请求登录验证码。先返回统一结果，再查询账号并发信。"""
    _require_email_otp()
    # 查询账户和 SMTP 发信都放在响应之后，避免耗时泄露账号状态。
    background_tasks.add_task(request_email_login_code, payload.email, request.client.host if request.client else "unknown")
    return {"ok": True}


@router.post("/auth/email-otp/login/verify")
def login_by_email_code(payload: EmailOtpLoginIn, request: Request, response: Response) -> dict[str, object]:
    """校验登录码并按请求类型建立 Cookie 或 Bearer 会话。"""
    _require_email_otp()
    web = wants_web_session(request)
    token = authenticate_email_code(payload.email, payload.code, ttl_seconds=WEB_SESSION_TTL if web else None)
    return _session_response(request, response, token, web=web)


def _request_user(request: Request) -> dict[str, Any]:
    cached = getattr(request.state, "user", None)
    if cached is not None:
        return cached
    return current_user(request_authorization(request))


@router.get("/auth/email-otp/status")
def get_email_otp_status(request: Request) -> dict[str, bool]:
    """返回当前账号是否支持及是否已启用邮箱验证码登录。"""
    user = _request_user(request)
    email = user["email"]
    return {
        "available": email_otp_available() and not email.endswith(QQ_ACCOUNT_SUFFIX),
        "enabled": is_email_otp_enabled(user["id"], email),
    }


@router.post("/auth/email-otp/enable/request")
def send_email_otp_enable_code(payload: EmailOtpEnableIn, request: Request) -> dict[str, bool]:
    """凭当前密码或本次密码登录凭据，向当前账号发送启用码。"""
    _require_email_otp()
    authorization = request_authorization(request) or ""
    user = _request_user(request)
    request_email_otp_enrollment(
        user["id"], request.client.host if request.client else "unknown",
        password=payload.current_password, ticket=payload.enrollment_ticket, token=authorization.partition(" ")[2].strip(),
    )
    return {"ok": True}


@router.post("/auth/email-otp/enable/confirm")
def confirm_email_otp_enable(payload: EmailOtpCodeIn, request: Request) -> dict[str, bool]:
    """核验当前账号的启用码并记录启用状态。"""
    _require_email_otp()
    authorization = request_authorization(request) or ""
    user = _request_user(request)
    if not confirm_email_otp_enrollment(user["id"], user["email"], payload.code, authorization.partition(" ")[2].strip()):
        raise HTTPException(422, "验证码无效或已过期，请检查后重试")
    return {"enabled": True}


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
    revoke_session(request_authorization(request), user=_request_user(request))
    response = Response(status_code=204)
    if "Authorization" not in request.headers:
        clear_web_session(request, response)
    return response


@router.get("/auth/me")
def get_current_user(request: Request) -> dict[str, Any]:
    authorization = request_authorization(request) or ""
    user = get_account(int(_request_user(request)["id"]))
    if "Authorization" not in request.headers:
        return web_session_payload(authorization.removeprefix("Bearer "), user)
    return {"user": user}


@router.patch("/auth/me")
def patch_current_user(payload: AccountUpdateIn, request: Request) -> dict[str, Any]:
    user = _request_user(request)
    return {"user": update_account(int(user["id"]), payload.display_name)}


@router.post("/auth/me/password")
def change_current_password(payload: PasswordChangeIn, request: Request, response: Response) -> dict[str, Any]:
    authorization = request_authorization(request) or ""
    user = _request_user(request)
    web = "Authorization" not in request.headers
    token = change_password(
        int(user["id"]), payload.current_password, payload.new_password,
        client=request.client.host if request.client else None,
        expires_at=web_session_expiry(authorization.removeprefix("Bearer ")) if web else None,
    )
    return _session_response(request, response, token, web=web)


@router.get("/auth/me/avatar")
def get_current_avatar(request: Request) -> Response:
    user = _request_user(request)
    path = avatar_path(int(user["id"]))
    if path is None:
        raise HTTPException(status_code=404, detail="还没有上传头像")
    return Response(content=path.read_bytes(), media_type="image/jpeg", headers={"Cache-Control": "private, no-cache"})


@router.post("/auth/me/avatar")
async def upload_current_avatar(request: Request, file: UploadFile = File(...)) -> dict[str, Any]:
    user = _request_user(request)
    try:
        content = await file.read(2 * 1024 * 1024 + 1)
        account = save_avatar(int(user["id"]), file.filename or "avatar.jpg", content)
    finally:
        await file.close()
    return {"user": account}


@router.delete("/auth/me/avatar")
def remove_current_avatar(request: Request) -> dict[str, Any]:
    user = _request_user(request)
    return {"user": delete_avatar(int(user["id"]))}

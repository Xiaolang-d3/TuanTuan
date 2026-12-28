from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field, model_validator
from ..documents.parser import MAX_DOCUMENT_CHARACTERS

class PrivacyScanIn(BaseModel):
    text: str = Field(default="", max_length=MAX_DOCUMENT_CHARACTERS)

class LoginIn(BaseModel):
    email: str = Field(min_length=1, max_length=320)
    password: str = Field(min_length=1, max_length=500)
    remember_me: bool = False

class EmailOtpAddressIn(BaseModel):
    """请求登录验证码时提交的邮箱。"""

    email: str = Field(min_length=1, max_length=320)


class EmailOtpLoginRequestIn(EmailOtpAddressIn):
    """请求登录邮箱验证码时提交的邮箱与图形验证码。"""

    captcha_id: str | None = Field(default=None, max_length=128)
    captcha_code: str | None = Field(default=None, max_length=32)


class EmailOtpCodeIn(BaseModel):
    """确认启用或登录时提交的六位验证码。"""

    code: str = Field(pattern=r"^[0-9]{6}$")


class EmailOtpLoginIn(EmailOtpAddressIn, EmailOtpCodeIn):
    """用指定邮箱和验证码登录。"""

    remember_me: bool = False
    invite_code: str | None = Field(default=None, max_length=64)


class EmailOtpEnableIn(BaseModel):
    """发送启用码前提供当前密码或密码登录后的会话凭据。"""

    current_password: str | None = Field(default=None, min_length=1, max_length=500)
    enrollment_ticket: str | None = Field(default=None, min_length=1, max_length=128)

    @model_validator(mode="after")
    def validate_credential(self) -> EmailOtpEnableIn:
        """要求请求恰好携带一种凭据。"""
        if (self.current_password is None) == (self.enrollment_ticket is None):
            raise ValueError("请提供当前密码或开通凭据")
        return self


class RegisterIn(BaseModel):
    email: str = Field(min_length=3, max_length=320)
    password: str
    remember_me: bool = False
    invite_code: str | None = Field(default=None, max_length=64)
    turnstile_token: str | None = Field(default=None, max_length=4096)

class AccountUpdateIn(BaseModel):
    display_name: str = Field(default="", max_length=40)

class PasswordChangeIn(BaseModel):
    current_password: str = Field(min_length=1, max_length=500)
    new_password: str


class PasswordResetConfirmIn(EmailOtpAddressIn, EmailOtpCodeIn):
    """使用邮箱验证码重置登录密码。"""

    new_password: str


class PasswordResetTokenIn(BaseModel):
    """使用管理员生成的一次性口令重置登录密码。"""

    token: str = Field(min_length=1, max_length=256)
    new_password: str


class PasswordSetIn(BaseModel):
    """为纯验证码或已绑定邮箱的账号首次设置登录密码。"""

    new_password: str
    verification_code: str | None = Field(default=None, pattern=r"^[0-9]{6}$")


class EmailBindRequestIn(EmailOtpAddressIn):
    """请求绑定或更换登录邮箱验证码。"""

    current_password: str | None = Field(default=None, max_length=500)
    verification_code: str | None = Field(default=None, pattern=r"^[0-9]{6}$")


class EmailBindConfirmIn(EmailOtpAddressIn, EmailOtpCodeIn):
    """确认绑定或更换登录邮箱。"""


class ConversationIn(BaseModel):
    title: str = Field(default="新对话", max_length=80)
    kernel: Literal["tuantuan", "dsh"] | None = None
    model_profile_id: str | None = Field(default=None, min_length=1, max_length=120)


class ConversationForkIn(BaseModel):
    """可指定从哪条历史提问之前分出新对话。"""

    before_message_id: int | None = Field(default=None, gt=0)
    restore_attachments: bool = False
    kernel: Literal["tuantuan", "dsh"]


class ConversationUpdate(BaseModel):
    title: str | None = Field(default=None, max_length=80)
    status: Literal["active", "archived"] | None = None

class AgentSettingsIn(BaseModel):
    display_name: str = Field(default="团团", min_length=1, max_length=40)
    persona_role: str = Field(min_length=1, max_length=300)
    response_style: Literal["concise", "balanced", "detailed"] = "concise"
    custom_instructions: str = Field(default="", max_length=1000)
    default_kernel: Literal["tuantuan", "dsh"] = "tuantuan"
    library_memory_enabled: bool = True
    conversation_memory_enabled: bool = True
    knowledge_memory_enabled: bool = True
    user_memory_enabled: bool = True
    summary_enabled: bool = True
    context_message_limit: int = Field(default=12, ge=4, le=30)
    model_name: str = Field(default="", max_length=120)
    model_base_url: str = Field(default="", max_length=500)
    model_protocol: Literal["auto", "openai", "responses", "images", "anthropic", "gemini", "ollama"] = "auto"
    api_key: str = Field(default="", max_length=500)
    expected_revision: int | None = Field(default=None, ge=0)
    request_id: str | None = Field(default=None, max_length=120)

class ModelDiscoveryIn(BaseModel):
    model_base_url: str = Field(default="", max_length=500)
    model_name: str = Field(default="", max_length=120)
    model_protocol: Literal["auto", "openai", "responses", "images", "anthropic", "gemini", "ollama"] = "auto"
    api_key: str = Field(default="", max_length=500)

class ModelCapabilitiesIn(BaseModel):
    model_name: str = Field(default="", max_length=120)
    model_base_url: str = Field(default="", max_length=500)
    model_protocol: Literal["auto", "openai", "responses", "images", "anthropic", "gemini", "ollama"] = "auto"
    api_key: str = Field(default="", max_length=500)
    probe: bool = False

class LibraryMetadataIn(BaseModel):
    name: str = Field(default="", max_length=100)
    locale: str = Field(default="zh-CN", max_length=20)
    privacy_mode: Literal["redacted", "original"] = "redacted"

class LibrarySourceIn(BaseModel):
    title: str = Field(default="", max_length=255)
    content: str = Field(min_length=1, max_length=200_000)
    source_uri: str = Field(default="", max_length=2_000)
    privacy_mode: Literal["redacted", "original"] = "redacted"
    enabled: bool = False

class LibrarySourceUpdateIn(BaseModel):
    title: str | None = Field(default=None, max_length=255)
    content: str | None = Field(default=None, max_length=MAX_DOCUMENT_CHARACTERS)
    privacy_mode: Literal["redacted", "original"] | None = None
    enabled: bool | None = None

class LibraryKnowledgeIn(BaseModel):
    category: str = Field(min_length=1, max_length=50)
    statement: str = Field(min_length=1, max_length=5_000)
    canonical_key: str = Field(default="", max_length=200)
    value: dict[str, Any] = Field(default_factory=dict)
    sensitivity: Literal["public", "private", "sensitive"] = "private"
    status: Literal["pending", "confirmed"] = "pending"
    source_id: int | None = Field(default=None, ge=1)
    excerpt: str = Field(default="", max_length=5_000)
    locator: str = Field(default="", max_length=500)
    restore_existing: bool = False


class LibraryKnowledgeUpdateIn(BaseModel):
    """编辑知识条目时提交的可选字段。"""

    statement: str | None = Field(default=None, min_length=1, max_length=5_000)
    category: str | None = Field(default=None, min_length=1, max_length=50)
    sensitivity: Literal["public", "private", "sensitive"] | None = None


class AttachmentSaveToLibraryIn(BaseModel):
    """将对话附件显式转存到我的文件或加入知识库的请求体。"""

    enabled: bool = False
    folder_id: int | None = Field(default=None, ge=1)
    title: str | None = Field(default=None, max_length=255)

class LibraryKnowledgeReviewIn(BaseModel):
    action: Literal["confirm", "edit", "reject", "retract"]
    statement: str = Field(default="", max_length=5_000)

class LibraryKnowledgeMergeIn(BaseModel):
    target_fact_id: int = Field(ge=1)


class MemoryItemIn(BaseModel):
    kind: Literal["fact", "preference"]
    summary: str = Field(min_length=1, max_length=500)


class MemoryRuleIn(BaseModel):
    rule: str = Field(min_length=1, max_length=300)


class MemoryRuleUpdate(BaseModel):
    rule: str | None = Field(default=None, min_length=1, max_length=300)
    enabled: bool | None = None


class HomeWorkspaceConversation(BaseModel):
    id: int
    title: str
    last_message_at: str | None = None
    task_status: str = "active"
    message_count: int = 0
    summary: str = ""


class HomeWorkspaceJob(BaseModel):
    id: str
    kind: str
    display_title: str
    status: str
    created_at: str


class HomeWorkspaceBlock(BaseModel):
    items: list[dict[str, Any]] = []
    error: str | None = None


class HomeWorkspaceJobs(BaseModel):
    running: list[HomeWorkspaceJob] = []
    pending_confirmations: list[HomeWorkspaceJob] = []


class HomeWorkspaceWeixin(BaseModel):
    connected: bool = False
    unread_count: int = 0
    error: str | None = None


class HomeWorkspaceResponse(BaseModel):
    generated_at: str
    conversations: HomeWorkspaceBlock
    jobs: HomeWorkspaceJobs
    weixin: HomeWorkspaceWeixin
    changelog: HomeWorkspaceBlock
    skills: HomeWorkspaceBlock
    library_recent: HomeWorkspaceBlock

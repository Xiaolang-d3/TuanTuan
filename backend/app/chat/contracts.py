from typing import Literal

from pydantic import BaseModel, Field, StrictBool

from ..search_options import (
    WebSearchDomains, WebSearchProvider, WebSearchSourcePreference, WebSearchStrategy, WebSearchTimeRange, WebSearchTopic,
)


class ContextOptions(BaseModel):
    """当前会话的输入偏好，仅作用于新一轮上下文，不改原始消息。"""

    pause_memory: StrictBool = False
    compact: StrictBool = False
    pinned_turns: list[int] = Field(default_factory=list, max_length=20)
    excluded_memories: list[int] = Field(default_factory=list, max_length=500)
    excluded_attachments: list[str] = Field(default_factory=list, max_length=500)
    excluded_turns: list[int] = Field(default_factory=list, max_length=500)


class ChatMessageIn(BaseModel):
    """聊天请求及可选的本轮上下文偏好。"""

    context_options: ContextOptions | None = None
    skill_id: str | None = Field(default=None, min_length=1, max_length=100)
    content: str = Field(min_length=1)
    conversation_id: int | None = None
    retry_assistant_message_id: int | None = Field(default=None, strict=True, gt=0)
    model_profile_id: str | None = Field(default=None, min_length=1, max_length=120)
    attachment_ids: list[str] = Field(default_factory=list, max_length=8)
    vision_attachment_ids: list[str] = Field(default_factory=list, max_length=4)
    web_search: StrictBool = Field(default=False, description="仅显式 true 允许新请求按需联网搜索；同一运行的重连保留原有权限。")
    web_search_mode: Literal["auto", "technical", "general"] = "auto"
    web_search_topic: WebSearchTopic = "auto"
    web_search_strategy: WebSearchStrategy = "auto"
    web_search_time_range: WebSearchTimeRange | None = None
    web_search_include_domains: WebSearchDomains = ()
    web_search_source_preference: WebSearchSourcePreference = "none"
    # Expected original binding during retry/regeneration; never chooses a service.
    web_search_provider: WebSearchProvider | None = None


class RestoredChatMessage(BaseModel):
    id: int = Field(gt=0)
    role: Literal["user", "assistant"]
    content: str = Field(max_length=200_000)
    payload: dict = Field(default_factory=dict)
    created_at: str | None = Field(default=None, max_length=64)
    task_id: int | None = Field(default=None, gt=0)


class RestoreChatMessagesIn(BaseModel):
    conversation_id: int = Field(gt=0)
    messages: list[RestoredChatMessage] = Field(min_length=1, max_length=500)
    previous_title: str | None = Field(default=None, max_length=80)

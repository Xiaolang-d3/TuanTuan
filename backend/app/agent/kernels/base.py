"""内核标识、校验与可用性判定。"""

from __future__ import annotations

from typing import Any, AsyncIterator, Protocol, TYPE_CHECKING
from urllib.parse import urlparse

from ...search_options import WebSearchOptions

if TYPE_CHECKING:
    from ...domain import AgentMessage, AgentRunSnapshot, AgentStreamEvent

KERNEL_TUANTUAN = "tuantuan"
KERNEL_DSH = "dsh"
KERNEL_CHOICES = (KERNEL_TUANTUAN, KERNEL_DSH)
DEFAULT_KERNEL = KERNEL_TUANTUAN


class KernelUnavailable(Exception):
    """当前对话的内核不可用或未注册。"""


class KernelRuntime(Protocol):
    async def run_stream(
        self,
        user_content: str,
        *,
        history: list["AgentMessage"] | None = None,
        conversation_id: int | None = None,
        task_id: int | None = None,
        image_urls: list[str] | None = None,
        routing_content: str | None = None,
        web_search_mode: str = "auto",
        web_search_options: WebSearchOptions | None = None,
        resume: "AgentRunSnapshot | None" = None,
        run_id: str | None = None,
        model_selection: dict[str, Any] | None = None,
        skill_binding: dict[str, Any] | None = None,
        local_evidence: list[dict[str, Any]] | None = None,
        document_targets: list[dict[str, Any]] | None = None,
    ) -> AsyncIterator["AgentStreamEvent"]: ...


def resolve_kernel_runtime(kernel: str, agent_runtime: Any) -> KernelRuntime:
    """Resolve the built-in runtime or reject a retired conversation kernel."""
    validate_kernel_selection(kernel)
    from .builtin import BuiltinKernelRuntime

    return BuiltinKernelRuntime(agent_runtime)


def validate_kernel_selection(kernel: str) -> str:
    """Validate a stored kernel before a chat run and return its normalized ID."""
    if not is_valid_kernel(kernel):
        raise KernelUnavailable("内核类型无效")
    normalized = normalize_kernel(kernel)
    if normalized == KERNEL_DSH:
        raise KernelUnavailable("DSH 聊天内核已移除，历史消息仍可查看")
    return normalized


def normalize_kernel(value: Any) -> str:
    kernel = str(value or DEFAULT_KERNEL).strip().lower()
    return kernel if kernel in KERNEL_CHOICES else DEFAULT_KERNEL


def is_valid_kernel(value: Any) -> bool:
    return str(value or "").strip().lower() in KERNEL_CHOICES


_DEEPSEEK_OFFICIAL_HOSTS = {"api.deepseek.com", "deepseek.com"}


def is_dsh_safe_endpoint(value: Any) -> bool:
    """DSH 会把 API Key 交给子进程，只接受 HTTPS 端点，
    并拒绝仿冒 DeepSeek 官方域名的地址。"""
    try:
        parsed = urlparse(str(value or "").strip())
        port = parsed.port
    except ValueError:
        return False
    hostname = (parsed.hostname or "").lower()
    return (
        parsed.scheme.lower() == "https"
        and hostname
        and parsed.username is None
        and parsed.password is None
        and port in {None, 443}
        and (hostname in _DEEPSEEK_OFFICIAL_HOSTS or "deepseek.com" not in hostname)
    )


def is_deepseek_model_name(value: Any) -> bool:
    name = str(value or "").strip().lower()
    return name.startswith("deepseek")


def is_kernel_available(kernel: str | None) -> bool:
    """Return whether a conversation can use the requested kernel."""
    return normalize_kernel(kernel) == KERNEL_TUANTUAN and (kernel is None or is_valid_kernel(kernel))

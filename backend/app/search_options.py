"""Trusted, immutable per-turn search consent and preferences.

Models choose queries, while transport field presence determines user overrides.
Historical parsing is deliberately conservative: missing/invalid permission is off.
"""
from __future__ import annotations

import re
from types import EllipsisType
from typing import Annotated, Any, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, PlainSerializer, ValidationError


WebSearchTopic = Literal["auto", "general", "news", "finance"]
WebSearchSourcePreference = Literal["none", "technical"]
WebSearchProvider = Literal["tavily", "agent_search"]
WebSearchStrategy = Literal["auto", "required"]
WebSearchTimeRange = Literal["day", "week", "month", "year"]


def _normalize_domains(values: tuple[str, ...]) -> tuple[str, ...]:
    domains = []
    for value in values:
        domain = value.strip().lower().encode("idna").decode("ascii").removesuffix(".")
        # 只接受完整域名，标签两端不能是连字符，末级不能是数字 IP 段。
        if (len(domain) > 253 or domain.endswith((".local", ".internal", ".localhost"))
                or not re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,58}[a-z0-9])", domain)):
            raise ValueError("请填写有效的公开域名，例如 example.com")
        domains.append(domain)
    return tuple(dict.fromkeys(domains))


# 运行内保持不可变，消息和 API 序列化时使用 JSON 数组。
WebSearchDomains = Annotated[
    tuple[str, ...], Field(strict=False, max_length=300), AfterValidator(_normalize_domains),
    PlainSerializer(lambda domains: list(domains), return_type=list[str]),
]


class WebSearchOptions(BaseModel):
    """保存单轮联网授权、执行策略和用户限定的搜索范围。"""
    model_config = ConfigDict(frozen=True, extra="forbid", strict=True)

    version: Literal[1] = 1
    enabled: bool = False
    strategy: WebSearchStrategy = "auto"
    time_range: WebSearchTimeRange | None = None
    include_domains: WebSearchDomains = ()
    topic: WebSearchTopic = "auto"
    source_preference: WebSearchSourcePreference = "none"
    provider: WebSearchProvider | None = None


def normalize_web_search_options(
    *,
    enabled: bool | None = None,
    strategy: WebSearchStrategy | EllipsisType = ...,
    time_range: WebSearchTimeRange | None | EllipsisType = ...,
    include_domains: tuple[str, ...] | list[str] | EllipsisType = ...,
    topic: WebSearchTopic | None = None,
    source_preference: WebSearchSourcePreference | None = None,
    legacy_mode: Literal["auto", "technical", "general"] | None = None,
    base: WebSearchOptions | None = None,
    provider: WebSearchProvider | None = None,
) -> WebSearchOptions:
    """Apply only explicitly supplied fields over an inherited configuration."""
    values = (base or WebSearchOptions()).model_dump()
    if legacy_mode is not None:
        if legacy_mode not in {"auto", "technical", "general"}:
            raise ValueError("web_search_mode 必须是 auto、technical 或 general")
        values["topic"] = "auto" if legacy_mode == "auto" else "general"
        values["source_preference"] = "technical" if legacy_mode == "technical" else "none"
    if enabled is not None:
        values["enabled"] = enabled
    if strategy is not ...:
        values["strategy"] = strategy
    # 缺省继承原任务，显式 null 清除时间限制。
    if time_range is not ...:
        values["time_range"] = time_range
    if include_domains is not ...:
        values["include_domains"] = include_domains
    if topic is not None:
        values["topic"] = topic
    if source_preference is not None:
        values["source_preference"] = source_preference
    if provider is not None:
        values["provider"] = provider
    return WebSearchOptions.model_validate(values)


def web_search_options_from_payload(payload: Any) -> WebSearchOptions:
    """Read existing message data without inferring consent from content/tools."""
    if not isinstance(payload, dict):
        return WebSearchOptions()
    if "web_search_options" in payload:
        try:
            return WebSearchOptions.model_validate(payload["web_search_options"])
        except (ValidationError, TypeError, ValueError):
            return WebSearchOptions()
    try:
        return normalize_web_search_options(
            enabled=payload.get("web_search") if isinstance(payload.get("web_search"), bool) else False,
            strategy=payload.get("web_search_strategy", "auto"),
            time_range=payload.get("web_search_time_range"),
            include_domains=payload.get("web_search_include_domains", []),
            legacy_mode=payload.get("web_search_mode"),
            topic=payload.get("web_search_topic"),
            source_preference=payload.get("web_search_source_preference"),
        )
    except (ValidationError, TypeError, ValueError):
        return WebSearchOptions()


def legacy_web_search_mode(options: WebSearchOptions) -> Literal["auto", "technical", "general"]:
    """Compatibility hint only; trusted consumers use the full options."""
    if options.source_preference == "technical":
        return "technical"
    return "auto" if options.topic == "auto" else "general"

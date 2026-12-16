from __future__ import annotations

import asyncio
import json
import threading
from collections import OrderedDict
from calendar import monthrange
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from typing import Any, ClassVar
from urllib.parse import urlsplit
from weakref import WeakKeyDictionary

import httpx

from ..version import USER_AGENT
from .options import SearchRequest, SearchResponse, TECHNICAL_DOMAINS, legacy_search_request
from .web import AgentSearchClient, WebResearchError, deduplicate_sources, filter_public_source_urls


_POOL_MAX_PER_LOOP = 16
_shared_clients_lock = threading.Lock()
_shared_clients: WeakKeyDictionary[asyncio.AbstractEventLoop, OrderedDict[tuple[str, float], httpx.AsyncClient]] = WeakKeyDictionary()


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _within_range(value: str, start: datetime, end: datetime) -> bool:
    # Tavily 的普通网页和新闻分别可能返回 ISO 或 RFC 2822 时间。
    try:
        published = datetime.fromisoformat(value) if value[:1].isdigit() else parsedate_to_datetime(value)
    except (TypeError, ValueError, OverflowError):
        return False
    if published.tzinfo is None:
        published = published.replace(tzinfo=timezone.utc)
    return start <= published <= end


def _matches_domain(url: str, domains: tuple[str, ...]) -> bool:
    try:
        host = (urlsplit(url).hostname or "").encode("idna").decode("ascii").removesuffix(".")
    except ValueError:
        return False
    return any(host == domain or host.endswith("." + domain) for domain in domains)


async def aclose_shared_clients() -> None:
    """关闭当前事件循环关联的共享 Tavily HTTP 客户端，并清理已关闭循环条目。"""
    loop = asyncio.get_running_loop()
    to_close: list[httpx.AsyncClient] = []
    with _shared_clients_lock:
        pool = _shared_clients.pop(loop, None)
        if pool is not None:
            to_close.extend(client for client in pool.values() if not client.is_closed)
        for dead_loop in [item for item in list(_shared_clients) if item.is_closed()]:
            _shared_clients.pop(dead_loop, None)
    for client in to_close:
        try:
            await client.aclose()
        except Exception:
            pass


@dataclass(frozen=True)
class TavilySearchClient:
    provider: ClassVar[str] = "tavily"
    api_key: str = field(repr=False)
    timeout_seconds: float = 25
    transport: httpx.AsyncBaseTransport | None = field(default=None, repr=False)
    _verified_urls: set[str] = field(default_factory=set, init=False, repr=False, compare=False)

    def __post_init__(self) -> None:
        if not self.api_key.strip():
            raise WebResearchError(
                "tavily_not_configured",
                "尚未配置 Tavily API Key，请在本地 backend/.env 中填写 TAVILY_API_KEY 并重启后端",
            )

    async def search(
        self, request: SearchRequest | str, count: int | None = None, *, mode: str = "general",
    ) -> SearchResponse | list[dict[str, Any]]:
        """Execute a Tavily search and validate candidate URLs concurrently with deduplication."""
        legacy = isinstance(request, str)
        if legacy:
            request = legacy_search_request(request, count if count is not None else 8, mode)
        limit = request.count
        parameters: dict[str, Any] = {
            "query": request.query,
            "max_results": limit,
            "search_depth": "basic",
            "auto_parameters": request.topic == "auto",
            "include_answer": False,
            "include_raw_content": "markdown",
            "include_images": False,
        }
        if request.topic != "auto":
            parameters["topic"] = request.topic
        if request.time_range:
            parameters.update(time_range=request.time_range, filter_by_published_date=True, include_published_date=True)
        if request.include_domains:
            parameters.update(include_domains=list(request.include_domains), include_domains_mode="restrict")
        elif request.source_preference == "technical":
            parameters["include_domains"] = list(TECHNICAL_DOMAINS)
            parameters["include_domains_mode"] = "prefer"
        payload = await self._request("/search", parameters)
        raw_results = payload.get("results")
        if not isinstance(raw_results, list):
            raise WebResearchError("invalid_response", "Tavily 搜索结果格式不正确")
        candidates = [
            {
                "url": _text(item.get("url")),
                "title": _text(item.get("title")),
                "snippet": _text(item.get("content")),
                "content": _text(item.get("raw_content")),
                "published_at": _text(item.get("published_date")),
                "score": item.get("score"),
                "source": "Tavily",
            }
            for item in raw_results
            if isinstance(item, dict)
            and (not request.include_domains or _matches_domain(_text(item.get("url")), request.include_domains))
        ]
        # 在解析 DNS 和提取正文前复核日期，月末和闰日按目标月份最后一天截断。
        if request.time_range:
            now = datetime.now(timezone.utc)
            start = now - timedelta(days=1 if request.time_range == "day" else 7)
            if request.time_range in {"month", "year"}:
                months = 1 if request.time_range == "month" else 12
                year, month = divmod(now.year * 12 + now.month - 1 - months, 12)
                start = now.replace(year=year, month=month + 1, day=min(now.day, monthrange(year, month + 1)[1]))
            candidates = [item for item in candidates if _within_range(item["published_at"], start, now)]
        public_urls = await filter_public_source_urls(item["url"] for item in candidates if item["url"])
        self._verified_urls.update(public_urls)
        sources: list[dict[str, Any]] = []
        for item in candidates:
            if item["url"] not in public_urls:
                continue
            try:
                normalized = AgentSearchClient._normalize_result(item, check_url=False)
            except ValueError:
                continue
            if normalized is None:
                continue
            sources.append(normalized)
        sources = deduplicate_sources(sources)[:limit]
        if legacy:
            return sources
        returned_parameters = payload.get("auto_parameters")
        returned_topic = returned_parameters.get("topic") if isinstance(returned_parameters, dict) else None
        effective_topic = (
            returned_topic
            if isinstance(returned_topic, str) and returned_topic in {"general", "news", "finance"}
            else None
        )
        warnings = []
        if request.topic != "auto" and effective_topic is not None and effective_topic != request.topic:
            warnings.append("搜索服务返回的实际类别与请求类别不同")
        return SearchResponse(
            sources=sources, provider="tavily", requested_topic=request.topic,
            sent_topic=request.topic if request.topic != "auto" else None,
            effective_topic=effective_topic,
            source_preference=request.source_preference, warnings=warnings,
        )

    async def enrich_sources(
        self,
        sources: list[dict[str, Any]],
        *,
        concurrency: int = 1,
    ) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
        """Extract missing source contents via Tavily without re-validating verified URLs."""
        # Search often already supplies raw_content. Extract only missing pages,
        # in one bounded batch, rather than depending on the local AgentSearch.
        candidates = list(
            dict.fromkeys(
                source["url"]
                for source in sources
                if not source.get("content") and isinstance(source.get("url"), str) and source["url"]
            )
        )
        if not candidates:
            return sources, []
        unverified = [url for url in candidates if url not in self._verified_urls]
        if unverified:
            self._verified_urls.update(await filter_public_source_urls(unverified))
        missing = [url for url in candidates if url in self._verified_urls][:4]
        if not missing:
            return sources, []
        try:
            payload = await self._request("/extract", {
                "urls": missing,
                "extract_depth": "basic",
                "format": "markdown",
                "include_images": False,
                "timeout": max(1, min(self.timeout_seconds, 10)),
            })
            results = payload.get("results")
            if not isinstance(results, list):
                raise WebResearchError("invalid_response", "Tavily 正文提取结果格式不正确")
        except WebResearchError as exc:
            return sources, [
                {"url": url, "code": exc.code, "message": f"{exc}；已保留搜索摘要"}
                for url in missing
            ]
        content_by_url = {
            item["url"]: _text(item.get("raw_content"))[:5000]
            for item in results
            if isinstance(item, dict) and item.get("url") in missing
        }
        enriched = [
            {**source, "content": content_by_url[source["url"]]}
            if content_by_url.get(source["url"]) else source
            for source in sources
        ]
        # HTTP 200 may contain per-page failures; never present a snippet as a
        # successfully extracted page or expose upstream error bodies.
        warnings = [
            {"url": url, "code": "source_extraction_failed",
             "message": "该网页正文暂时无法提取，已保留搜索摘要"}
            for url in missing if not content_by_url.get(url)
        ]
        return enriched, warnings

    async def _get_shared_client(self, headers: dict[str, str]) -> httpx.AsyncClient:
        loop = asyncio.get_running_loop()
        key = (self.api_key.strip(), float(self.timeout_seconds))
        evicted: list[httpx.AsyncClient] = []
        with _shared_clients_lock:
            pool = _shared_clients.get(loop)
            if pool is None:
                pool = OrderedDict()
                _shared_clients[loop] = pool
            client = pool.get(key)
            if client is not None and not client.is_closed:
                pool.move_to_end(key)
                return client
            if client is not None:
                del pool[key]
            client = httpx.AsyncClient(
                headers=headers,
                timeout=self.timeout_seconds,
                follow_redirects=False,
            )
            pool[key] = client
            pool.move_to_end(key)
            while len(pool) > _POOL_MAX_PER_LOOP:
                _, old_client = pool.popitem(last=False)
                if not old_client.is_closed:
                    evicted.append(old_client)
        for old_client in evicted:
            try:
                await old_client.aclose()
            except Exception:
                pass
        return client

    async def _send_with_client(
        self, client: httpx.AsyncClient, path: str, payload: dict[str, Any],
    ) -> dict[str, Any]:
        async with client.stream("POST", f"https://api.tavily.com{path}", json=payload) as response:
            if response.status_code != 200:
                raise self._http_error(response.status_code)
            body = bytearray()
            async for chunk in response.aiter_bytes():
                body.extend(chunk)
                if len(body) > 3_000_000:
                    raise WebResearchError("response_too_large", "Tavily 响应超过大小限制")
        decoded = json.loads(body)
        if not isinstance(decoded, dict):
            raise WebResearchError("invalid_response", "Tavily 返回格式不正确")
        return decoded

    async def _request(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        headers = {
            "Authorization": f"Bearer {self.api_key.strip()}",
            "Accept": "application/json",
            "User-Agent": USER_AGENT,
        }
        try:
            if self.transport is not None:
                async with httpx.AsyncClient(
                    headers=headers, timeout=self.timeout_seconds,
                    transport=self.transport, follow_redirects=False,
                ) as client:
                    return await self._send_with_client(client, path, payload)
            client = await self._get_shared_client(headers)
            return await self._send_with_client(client, path, payload)
        except httpx.TimeoutException as exc:
            raise WebResearchError("tavily_timeout", "Tavily 搜索或正文提取超时，请稍后重试", retryable=True) from exc
        except httpx.RequestError as exc:
            raise WebResearchError("tavily_unavailable", "无法连接 Tavily 搜索服务，请检查网络后重试", retryable=True) from exc
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            raise WebResearchError("invalid_response", "Tavily 返回了无效 JSON") from exc

    @staticmethod
    def _http_error(status: int) -> WebResearchError:
        if status in {401, 403}:
            return WebResearchError("tavily_auth_error", "Tavily API Key 无效或没有访问权限，请检查本地搜索密钥")
        if status in {432, 433}:
            return WebResearchError("tavily_quota_exceeded", "Tavily 搜索额度已用尽或达到用量上限，请检查 Tavily 控制台")
        if status == 429:
            return WebResearchError("tavily_rate_limited", "Tavily 搜索请求过于频繁，请稍后重试", retryable=True)
        return WebResearchError(
            "tavily_http_error", f"Tavily 请求失败（HTTP {status}）", retryable=status >= 500,
        )

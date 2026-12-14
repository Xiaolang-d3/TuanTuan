from __future__ import annotations

import asyncio
import ipaddress
import json
import socket
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from http.client import RemoteDisconnected
from typing import Any, ClassVar, Iterable
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qsl, urlencode, urlparse, urlsplit
from urllib.request import ProxyHandler, Request, build_opener

from ..version import USER_AGENT
from .options import SearchRequest, SearchResponse, legacy_search_request

PROXY_FAKE_IP_NETWORK = ipaddress.ip_network("198.18.0.0/15")
_DNS_CACHE_TTL_SECONDS = 60.0
_DNS_CACHE_MAX_SIZE = 512
_ORIGINAL_GETADDRINFO = socket.getaddrinfo
_dns_cache_lock = threading.Lock()
_dns_cache: OrderedDict[tuple[str, int], tuple[float, list[Any]]] = OrderedDict()


def _resolve_public_addresses(hostname: str, port: int) -> list[Any]:
    # 存在 monkeypatch 时跳过缓存，避免污染或掩盖测试注入。
    if socket.getaddrinfo is not _ORIGINAL_GETADDRINFO:
        return socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
    key = (hostname.lower(), port)
    now = time.monotonic()
    with _dns_cache_lock:
        entry = _dns_cache.get(key)
        if entry is not None:
            expires_at, cached = entry
            if now < expires_at:
                _dns_cache.move_to_end(key)
                return cached
            del _dns_cache[key]
    addresses = socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
    expires_at = time.monotonic() + _DNS_CACHE_TTL_SECONDS
    with _dns_cache_lock:
        _dns_cache[key] = (expires_at, addresses)
        _dns_cache.move_to_end(key)
        while len(_dns_cache) > _DNS_CACHE_MAX_SIZE:
            _dns_cache.popitem(last=False)
    return addresses


class WebResearchError(RuntimeError):
    def __init__(self, code: str, message: str, *, retryable: bool = False) -> None:
        super().__init__(message)
        self.code = code
        self.retryable = retryable


def _is_loopback_host(hostname: str) -> bool:
    if hostname.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(hostname).is_loopback
    except ValueError:
        return False


def validate_backend_url(value: str) -> str:
    parsed = urlparse(value.rstrip("/"))
    if not parsed.hostname or parsed.username or parsed.password:
        raise ValueError("AgentSearch 地址格式不合法")
    if parsed.scheme not in {"http", "https"}:
        raise ValueError("AgentSearch 地址只允许 HTTP 或 HTTPS")
    if parsed.scheme == "http" and not _is_loopback_host(parsed.hostname):
        raise ValueError("非本机 AgentSearch 服务必须使用 HTTPS")
    return value.rstrip("/")


def _parse_public_source_target(value: str) -> tuple[bool, tuple[str, int] | None]:
    try:
        parsed = urlparse(value)
        port = parsed.port
    except ValueError:
        return False, None
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        return False, None
    if parsed.username or parsed.password or _is_loopback_host(parsed.hostname):
        return False, None
    try:
        literal_ip = ipaddress.ip_address(parsed.hostname)
    except ValueError:
        literal_ip = None
    if literal_ip is not None:
        return literal_ip.is_global, None
    hostname = parsed.hostname.lower()
    if hostname.endswith((".local", ".internal", ".localhost")):
        return False, None
    return True, (hostname, port or 443)


def _addresses_are_public(addresses: list[Any]) -> bool:
    for address in addresses:
        try:
            ip = ipaddress.ip_address(address[4][0])
        except ValueError:
            return False
        # Clash and similar local proxies use RFC 2544's 198.18.0.0/15 as
        # synthetic DNS answers. These URLs are returned as citations only;
        # AgentSearch performs the actual fetch under its own SSRF policy.
        if not ip.is_global and ip not in PROXY_FAKE_IP_NETWORK:
            return False
    return True


def is_public_source_url(value: str) -> bool:
    """Validate synchronously that a URL targets a public HTTP(S) host."""
    allowed, target = _parse_public_source_target(value)
    if not allowed or target is None:
        return allowed
    try:
        addresses = _resolve_public_addresses(target[0], target[1])
    except OSError:
        return False
    return _addresses_are_public(addresses)


_DEFAULT_SYNC_URL_CHECK = is_public_source_url


async def filter_public_source_urls(urls: Iterable[str]) -> set[str]:
    """Validate and deduplicate public source URLs concurrently off the event loop."""
    unique_urls = list(dict.fromkeys(urls))
    if not unique_urls:
        return set()
    if is_public_source_url is not _DEFAULT_SYNC_URL_CHECK:
        results = await asyncio.gather(
            *(asyncio.to_thread(is_public_source_url, url) for url in unique_urls),
            return_exceptions=True,
        )
        for result in results:
            if isinstance(result, asyncio.CancelledError):
                raise result
        return {
            url
            for url, result in zip(unique_urls, results)
            if not isinstance(result, BaseException) and bool(result)
        }
    parsed_targets = {url: _parse_public_source_target(url) for url in unique_urls}
    unique_targets = list(
        dict.fromkeys(
            target
            for allowed, target in parsed_targets.values()
            if allowed and target is not None
        )
    )
    resolved: dict[tuple[str, int], bool] = {}
    if unique_targets:
        results = await asyncio.gather(
            *(
                asyncio.to_thread(_resolve_public_addresses, host, port)
                for host, port in unique_targets
            ),
            return_exceptions=True,
        )
        for result in results:
            if isinstance(result, asyncio.CancelledError):
                raise result
        resolved = {
            target: (not isinstance(result, BaseException) and _addresses_are_public(result))
            for target, result in zip(unique_targets, results)
        }
    return {
        url
        for url, (allowed, target) in parsed_targets.items()
        if allowed and (target is None or resolved.get(target, False))
    }


async def is_public_source_url_async(value: str) -> bool:
    """Validate asynchronously that a single URL targets a public HTTP(S) host."""
    return value in await filter_public_source_urls((value,))


def deduplicate_sources(sources: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """按已验证网址合并搜索结果，保留首次排名和信息更完整的原始记录。"""
    def quality(source: dict[str, Any]) -> tuple[bool, bool, float, int]:
        score = source.get("score")
        return (
            bool(source.get("content")), bool(source.get("snippet")),
            score if isinstance(score, (int, float)) else 0.5,
            len(source.get("content") or "") + len(source.get("snippet") or ""),
        )

    selected = {}
    for source in sources:
        url = urlsplit(source["url"])
        # 仅从比较键移除跟踪参数和普通锚点，保留商品规格、哈希路由及原始抓取链接。
        query = tuple((name, value) for name, value in parse_qsl(url.query, keep_blank_values=True)
                      if not name.lower().startswith("utm_") and name.lower() not in {"gclid", "fbclid"})
        route = url.fragment if "/" in url.fragment or "=" in url.fragment else ""
        key = (url.scheme, url.netloc.lower(), url.path.rstrip("/"), query, route)
        if key not in selected or quality(source) > quality(selected[key]):
            selected[key] = source
    return list(selected.values())


def build_evidence_bundle(
    sources: list[dict[str, Any]],
    *,
    official_website: str = "",
) -> list[dict[str, Any]]:
    """Turn raw search results into a bounded, ranked evidence set for the model."""
    official_domain = (urlparse(official_website).hostname or "").lower()
    evidence: list[dict[str, Any]] = []
    for index, source in enumerate(sources, start=1):
        domain = str(source.get("domain") or "").lower()
        content = str(source.get("content") or "").strip()
        snippet = str(source.get("snippet") or "").strip()
        # Search snippets usually contain the query-relevant passage; fetched
        # Markdown can begin with a long navigation menu or login boilerplate.
        excerpt = (f"{snippet[:600]}\n{content}" if snippet and snippet not in content[:1600] else content or snippet)[:1600]
        if not excerpt:
            continue
        tier, source_type = _source_classification(domain, official_domain)
        raw_score = source.get("score")
        relevance = float(raw_score) if isinstance(raw_score, (int, float)) else 0.5
        relevance = max(0.0, min(relevance, 1.0))
        published_at = str(source.get("published_at") or "")
        evidence.append(
            {
                "id": f"S{index}",
                "title": source.get("title"),
                "url": source.get("url"),
                "domain": domain,
                "excerpt": excerpt,
                "published_at": published_at,
                "freshness_known": bool(published_at),
                "source_type": source_type,
                "source_tier": tier,
                "relevance_score": round(relevance, 3),
                "query": source.get("query", ""),
            }
        )
    return sorted(
        evidence,
        key=lambda item: (
            item["source_tier"],
            -item["relevance_score"],
            not item["freshness_known"],
        ),
    )


def _source_classification(domain: str, official_domain: str) -> tuple[int, str]:
    if official_domain and (domain == official_domain or domain.endswith(f".{official_domain}")):
        return 1, "official"
    if domain.endswith(".gov.cn") or domain in {
        "gsxt.gov.cn",
        "wenshu.court.gov.cn",
        "zxgk.court.gov.cn",
    }:
        return 1, "government_or_regulator"
    if any(marker in domain for marker in ("court.gov.cn", "creditchina.gov.cn")):
        return 1, "government_or_regulator"
    return 2, "third_party"


@dataclass(frozen=True)
class AgentSearchClient:
    provider: ClassVar[str] = "agent_search"
    base_url: str
    token: str | None = None
    timeout_seconds: float = 25

    def __post_init__(self) -> None:
        object.__setattr__(self, "base_url", validate_backend_url(self.base_url))

    def browser_fetch_sync(
        self,
        url: str,
        *,
        max_chars: int = 50_000,
        max_links: int = 20,
        timeout_ms: int = 20_000,
    ) -> dict[str, Any]:
        return self._request(
            "/providers/browser/fetch",
            {
                "url": url,
                "max_chars": max(200, min(max_chars, 50_000)),
                "max_links": max(0, min(max_links, 200)),
                "timeout_ms": max(1_000, min(timeout_ms, 60_000)),
            },
        )

    async def search(
        self,
        request: SearchRequest | str,
        count: int | None = None,
        *,
        mode: str = "general",
    ) -> SearchResponse | list[dict[str, Any]]:
        """Execute a public search query via AgentSearch and validate source URLs concurrently."""
        legacy = isinstance(request, str)
        if legacy:
            request = legacy_search_request(request, count if count is not None else 8, mode)
        # Unsupported settings fail before HTTP, never become a different mode.
        if request.time_range:
            raise WebResearchError("web_search_time_range_unsupported", "AgentSearch 不支持时间筛选")
        if request.include_domains:
            raise WebResearchError("web_search_include_domains_unsupported", "AgentSearch 不支持指定站点")
        if request.topic == "finance":
            raise WebResearchError(
                "web_search_topic_unsupported", "AgentSearch 不支持金融类别，请选择其他类别后重新发送",
            )
        if request.source_preference == "technical":
            raise WebResearchError(
                "web_search_source_preference_unsupported",
                "AgentSearch 不支持优先技术资料，请选择不限来源后重新发送",
            )
        selected_mode = (
            "company" if legacy and mode == "company"
            else request.task_category if request.topic == "auto" else request.topic
        )
        payload = await asyncio.to_thread(
            self._request,
            "/search",
            {
                "q": request.query,
                "count": max(1, min(request.count, 10)),
                "mode": selected_mode,
            },
        )
        sources = await self._normalize_search_payload_async(payload)
        if legacy:
            return sources
        return SearchResponse(
            sources=sources, provider="agent_search", requested_topic=request.topic,
            sent_topic=selected_mode, effective_topic=selected_mode,
            source_preference=request.source_preference,
        )

    async def enrich_sources(
        self,
        sources: list[dict[str, Any]],
        *,
        concurrency: int = 1,
    ) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
        """Fetch missing source contents concurrently for deduplicated URLs."""
        missing_urls = list(
            dict.fromkeys(
                source["url"]
                for source in sources
                if not source.get("content") and isinstance(source.get("url"), str) and source["url"]
            )
        )
        if not missing_urls:
            return sources, []
        semaphore = asyncio.Semaphore(max(1, min(concurrency, 5)))

        async def read_one(url: str) -> tuple[str, str, dict[str, str] | None]:
            async with semaphore:
                try:
                    return url, await asyncio.to_thread(self._read_source_sync, url), None
                except WebResearchError as exc:
                    return url, "", {
                        "url": url,
                        "code": exc.code,
                        "message": str(exc),
                    }
                except Exception:
                    return url, "", {
                        "url": url,
                        "code": "source_extraction_failed",
                        "message": "该网页正文暂时无法抓取，已保留搜索摘要",
                    }

        fetched = await asyncio.gather(*(read_one(url) for url in missing_urls))
        content_by_url = {url: content for url, content, _ in fetched if content}
        warnings = [warning for _, _, warning in fetched if warning is not None]
        enriched = [
            {**source, "content": content_by_url[source["url"]]}
            if not source.get("content")
            and isinstance(source.get("url"), str)
            and source["url"] in content_by_url
            else source
            for source in sources
        ]
        return enriched, warnings

    def _search_sync(self, query: str, count: int, mode: str = "general") -> list[dict[str, Any]]:
        payload = self._request(
            "/search",
            {
                "q": query,
                "count": max(1, min(count, 10)),
                "mode": mode,
            },
        )
        return self._normalize_search_payload(payload)

    def _read_source_sync(self, url: str) -> str:
        payload = self._request("/read", {"url": url, "max_chars": 5000})
        if not payload.get("success"):
            return ""
        return str(payload.get("content") or "").strip()[:5000]

    async def _normalize_search_payload_async(self, payload: dict[str, Any]) -> list[dict[str, Any]]:
        raw_results = payload.get("results", []) if isinstance(payload, dict) else []
        items = [item for item in raw_results if isinstance(item, dict)]
        public_urls = await filter_public_source_urls(str(item.get("url") or "").strip() for item in items)
        return [
            normalized
            for item in items
            if str(item.get("url") or "").strip() in public_urls
            and (normalized := self._normalize_result(item, check_url=False)) is not None
        ]

    def _normalize_search_payload(self, payload: dict[str, Any]) -> list[dict[str, Any]]:
        raw_results = payload.get("results", []) if isinstance(payload, dict) else []
        items = [item for item in raw_results if isinstance(item, dict)]
        if is_public_source_url is not _DEFAULT_SYNC_URL_CHECK:
            checked = {
                url: is_public_source_url(url)
                for url in dict.fromkeys(str(item.get("url") or "").strip() for item in items)
            }
            return [
                normalized
                for item in items
                if checked.get(str(item.get("url") or "").strip(), False)
                and (normalized := self._normalize_result(item, check_url=False)) is not None
            ]
        resolved_targets: dict[tuple[str, int], bool] = {}
        sources: list[dict[str, Any]] = []
        for item in items:
            url = str(item.get("url") or "").strip()
            allowed, target = _parse_public_source_target(url)
            if not allowed:
                continue
            if target is not None:
                if target not in resolved_targets:
                    try:
                        addresses = _resolve_public_addresses(target[0], target[1])
                        resolved_targets[target] = _addresses_are_public(addresses)
                    except OSError:
                        resolved_targets[target] = False
                if not resolved_targets[target]:
                    continue
            normalized = self._normalize_result(item, check_url=False)
            if normalized is not None:
                sources.append(normalized)
        return sources

    def _request(self, path: str, params: dict[str, Any]) -> dict[str, Any]:
        url = f"{self.base_url}{path}?{urlencode(params)}" if params else f"{self.base_url}{path}"
        headers = {"Accept": "application/json", "User-Agent": USER_AGENT}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        request = Request(url, headers=headers)
        opener = build_opener(ProxyHandler({}))
        try:
            with opener.open(request, timeout=self.timeout_seconds) as response:
                body = response.read(3_000_001)
                if len(body) > 3_000_000:
                    raise WebResearchError("response_too_large", "联网搜索响应超过大小限制")
                decoded = json.loads(body.decode("utf-8"))
                if not isinstance(decoded, dict):
                    raise WebResearchError("invalid_response", "AgentSearch 返回格式不正确")
                return decoded
        except HTTPError as exc:
            retryable = exc.code >= 500 or exc.code == 429
            raise WebResearchError(
                "agent_search_http_error",
                f"AgentSearch 请求失败（HTTP {exc.code}）",
                retryable=retryable,
            ) from exc
        except TimeoutError as exc:
            raise WebResearchError(
                "agent_search_timeout",
                "AgentSearch 搜索或正文抓取超时",
                retryable=True,
            ) from exc
        except (URLError, RemoteDisconnected, ConnectionError, OSError) as exc:
            raise WebResearchError(
                "agent_search_unavailable",
                "无法连接 AgentSearch，请确认本地服务已经启动",
                retryable=True,
            ) from exc
        except json.JSONDecodeError as exc:
            raise WebResearchError("invalid_response", "AgentSearch 返回了无效 JSON") from exc

    @staticmethod
    def _normalize_result(item: dict[str, Any], *, check_url: bool = True) -> dict[str, Any] | None:
        url = str(item.get("url") or "").strip()
        if check_url and not is_public_source_url(url):
            return None
        title = str(item.get("title") or url).strip()[:300]
        snippet = str(item.get("snippet") or item.get("description") or "").strip()[:1200]
        content = str(
            item.get("content")
            or item.get("text")
            or item.get("markdown")
            or item.get("extracted_content")
            or ""
        ).strip()[:5000]
        published_at = str(
            item.get("published_at") or item.get("publishedDate") or item.get("date") or ""
        ).strip()[:80]
        return {
            "title": title,
            "url": url,
            "domain": urlparse(url).hostname or "",
            "snippet": snippet,
            "content": content,
            "published_at": published_at,
            "score": item.get("score"),
            "source": item.get("source") or item.get("engine") or "",
        }

from __future__ import annotations

from collections.abc import AsyncIterator, Callable
from hashlib import sha256
import inspect
from typing import Any

from ..domain import ModelRequest, ModelResponse, ModelStreamEvent
from ..model_protocol import normalize_model_protocol, resolve_model_protocol
from .base import ModelProviderError


FALLBACK_ERROR_CODES = frozenset({"route_not_found", "invalid_provider_response", "protocol_unsupported"})
_SUCCESSFUL_PROTOCOLS: dict[str, str] = {}
_PROTOCOL_CACHE_VERSION = 0


def protocol_cache_version() -> int:
    """返回自动协商协议缓存的单调版本号，供上层设置缓存失效。"""
    return _PROTOCOL_CACHE_VERSION


def protocol_cache_key(base_url: str | None, model: str, api_key: str) -> str:
    fingerprint = sha256(api_key.encode("utf-8")).hexdigest()[:16] if api_key else "no-key"
    return f"{(base_url or '').strip().rstrip('/')}|{model.strip()}|{fingerprint}"


def clear_protocol_cache() -> None:
    global _PROTOCOL_CACHE_VERSION
    _SUCCESSFUL_PROTOCOLS.clear()
    _PROTOCOL_CACHE_VERSION += 1


def get_effective_model_protocol(
    model_name: str,
    configured: str = "auto",
    base_url: str = "",
    api_key: str = "",
) -> str:
    """Return a negotiated protocol, or the prediction before negotiation."""
    return get_negotiated_model_protocol(model_name, configured, base_url, api_key) or resolve_model_protocol(model_name, configured, base_url)


def get_negotiated_model_protocol(
    model_name: str,
    configured: str = "auto",
    base_url: str = "",
    api_key: str = "",
) -> str | None:
    """Return only a previously successful auto negotiation, without prediction."""
    if normalize_model_protocol(configured) != "auto":
        return None
    return _SUCCESSFUL_PROTOCOLS.get(protocol_cache_key(base_url, model_name, api_key))


class AutoNegotiatingModelProvider:
    """Try a native protocol first and fall back only for proven route mismatches."""

    def __init__(
        self,
        providers: list[tuple[str, Any]],
        cache_key: str,
        *,
        preferred: str | None = None,
        on_protocol_detected: Callable[[str], None] | None = None,
    ) -> None:
        if not providers:
            raise ValueError("自动协议匹配至少需要一个 Provider")
        names = {name for name, _ in providers}
        # A durable detection (persisted per connection) seeds the in-memory
        # cache so a restarted backend starts on the protocol that worked.
        if preferred in names and cache_key not in _SUCCESSFUL_PROTOCOLS:
            global _PROTOCOL_CACHE_VERSION
            _SUCCESSFUL_PROTOCOLS[cache_key] = str(preferred)
            _PROTOCOL_CACHE_VERSION += 1
        cached = _SUCCESSFUL_PROTOCOLS.get(cache_key)
        if cached:
            providers.sort(key=lambda item: item[0] != cached)
        self._providers = providers
        self._cache_key = cache_key
        self._active_index = 0
        self._persisted = preferred if preferred in names else None
        self._on_protocol_detected = on_protocol_detected

    @property
    def name(self) -> str:
        return str(self._providers[self._active_index][0])

    @property
    def models_url(self) -> str:
        return str(self._active_provider.models_url)

    @property
    def negotiated(self) -> bool:
        """True once a protocol for this connection is known (remembered or persisted)."""
        return self._cache_key in _SUCCESSFUL_PROTOCOLS

    @property
    def active_provider(self) -> Any:
        """The provider for the protocol auto mode currently uses."""
        cached = _SUCCESSFUL_PROTOCOLS.get(self._cache_key)
        for name, provider in self._providers:
            if name == cached:
                return provider
        return self._active_provider

    @property
    def _active_provider(self) -> Any:
        return self._providers[self._active_index][1]

    def _remember(self, index: int) -> None:
        global _PROTOCOL_CACHE_VERSION
        self._active_index = index
        protocol = str(self._providers[index][0])
        if _SUCCESSFUL_PROTOCOLS.get(self._cache_key) != protocol:
            _SUCCESSFUL_PROTOCOLS[self._cache_key] = protocol
            _PROTOCOL_CACHE_VERSION += 1
        if self._on_protocol_detected is not None and protocol != self._persisted:
            try:
                self._on_protocol_detected(protocol)
                self._persisted = protocol
            except Exception:
                # Persisting the detection is an optimization; never fail a call.
                pass

    def _candidate_indexes(self) -> list[int]:
        return [self._active_index, *[index for index in range(len(self._providers)) if index != self._active_index]]

    @staticmethod
    def _can_fallback(error: ModelProviderError, position: int, candidate_count: int) -> bool:
        return error.code in FALLBACK_ERROR_CODES and position + 1 < candidate_count

    @staticmethod
    def _select_error(primary: ModelProviderError | None, fallback: ModelProviderError) -> ModelProviderError:
        """回退协议本身不被支持或无路由时，保留首选协议的真实失败原因，避免次生报错掩盖原错。"""
        if primary is None or primary.code == "protocol_unsupported":
            return fallback
        if fallback.code == "protocol_unsupported":
            return primary
        if primary.code == "invalid_provider_response" and fallback.code == "route_not_found":
            return primary
        return fallback

    async def _call(self, method: str, *args: Any) -> Any:
        candidates = self._candidate_indexes()
        primary_error: ModelProviderError | None = None
        for position, index in enumerate(candidates):
            provider = self._providers[index][1]
            try:
                result = await getattr(provider, method)(*args)
            except ModelProviderError as error:
                if self._can_fallback(error, position, len(candidates)):
                    if primary_error is None:
                        primary_error = error
                    continue
                chosen = self._select_error(primary_error, error)
                if chosen is error:
                    raise
                raise chosen from error
            self._remember(index)
            return result
        raise RuntimeError("自动协议匹配没有可用候选")

    async def generate(self, request: ModelRequest) -> ModelResponse:
        if request.image_generation:
            provider = next((provider for protocol, provider in self._providers if protocol == "responses"), None)
            if provider is None:
                raise ModelProviderError("image_generation_protocol", "Grok 生图需要 Responses 接口，请检查模型连接")
            # A billed native tool cannot be retried through a different protocol.
            return await provider.generate(request)
        return await self._call("generate", request)

    async def check_connection(self) -> None:
        await self._call("check_connection")

    async def list_models(self) -> list[str]:
        return await self._call("list_models")

    async def probe_vision(self) -> dict[str, str]:
        return await self._call("probe_vision")

    async def stream(self, request: ModelRequest) -> AsyncIterator[ModelStreamEvent]:
        if request.image_generation:
            provider = next((provider for protocol, provider in self._providers if protocol == "responses"), None)
            if provider is None:
                raise ModelProviderError("image_generation_protocol", "Grok 生图需要 Responses 接口，请检查模型连接")
            async for event in provider.stream(request):
                yield event
            return
        candidates = self._candidate_indexes()
        primary_error: ModelProviderError | None = None
        for position, index in enumerate(candidates):
            provider = self._providers[index][1]
            emitted = False
            try:
                async for event in provider.stream(request):
                    emitted = True
                    yield event
            except ModelProviderError as error:
                if emitted:
                    raise
                if self._can_fallback(error, position, len(candidates)):
                    if primary_error is None:
                        primary_error = error
                    continue
                chosen = self._select_error(primary_error, error)
                if chosen is error:
                    raise
                raise chosen from error
            self._remember(index)
            return
        raise RuntimeError("自动协议匹配没有可用候选")

    async def aclose(self) -> None:
        """关闭所有候选协议的底层 Provider。"""
        seen: set[int] = set()
        for _, provider in self._providers:
            if id(provider) in seen:
                continue
            seen.add(id(provider))
            close = getattr(provider, "aclose", None)
            if callable(close):
                outcome = close()
                if inspect.isawaitable(outcome):
                    await outcome

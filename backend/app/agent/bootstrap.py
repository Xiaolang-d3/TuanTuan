from __future__ import annotations

import asyncio
from collections import OrderedDict
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
import functools
import inspect
import os
import threading
from typing import Any

from .model_binding import internal_model_selection
from .model_router import ModelRouter, bind_model_stages, bind_text_model, bind_vision_model, get_routing_policy
from ..observability.model_context import public_model_selection
from ..config import get_settings
from ..db import db_domain_version
from ..models import ModelProviderRegistry, build_model_provider
from ..models.selection import is_chatgpt_subscription
from ..model_protocol import protocol_requires_api_key
from ..research.search import public_search_capabilities
from ..tools import AskUserTool, SearchPublicWebTool, ToolRegistry
from ..tools.library import GetLibraryContextTool, SearchLibraryTool, ProposeLibraryKnowledgeTool
from ..tools.read_library_source import ReadLibrarySourceTool
from .runtime import AgentRuntime
from .run_store import AgentRunStore
from ..workspace import current_user_id, resolve_db_path


MAX_CACHED_COMPONENTS = 64
_components: OrderedDict[tuple[Any, ...], tuple[AgentRuntime, dict[str, Any]]] = OrderedDict()
_runtime_resolution_cache: OrderedDict[tuple[Any, ...], tuple[AgentRuntime, bool]] = OrderedDict()
_components_lock = threading.RLock()
_pending_close_tasks: set[asyncio.Task[Any]] = set()


@dataclass
class _RuntimeLifecycle:
    providers: list[Any]
    active_count: int = 0
    retired: bool = False
    closed: bool = False
    owning_loop: asyncio.AbstractEventLoop | None = None
    lock: threading.Lock = field(default_factory=threading.Lock)


def _runtime_providers(runtime: Any) -> list[Any]:
    providers: list[Any] = []
    seen: set[int] = set()

    def add(candidate: Any) -> None:
        if candidate is not None and id(candidate) not in seen:
            seen.add(id(candidate))
            providers.append(candidate)

    models = getattr(runtime, "_models", None)
    if models is not None and callable(getattr(models, "names", None)) and callable(getattr(models, "get", None)):
        for name in models.names():
            add(models.get(name))
    router = getattr(runtime, "_model_router", None)
    if router is not None:
        for provider in (getattr(router, "_providers", None) or {}).values():
            add(provider)
    return providers


async def _aclose_providers(providers: list[Any]) -> None:
    for provider in providers:
        close = getattr(provider, "aclose", None)
        if not callable(close):
            continue
        try:
            outcome = close()
            if inspect.isawaitable(outcome):
                await outcome
        except Exception:
            pass


def _resolve_target_loop(
    providers: list[Any], owning_loop: asyncio.AbstractEventLoop | None,
) -> asyncio.AbstractEventLoop | None:
    if owning_loop is not None and not owning_loop.is_closed():
        return owning_loop
    for provider in providers:
        loop = getattr(provider, "_client_loop", None)
        if loop is not None and not loop.is_closed():
            return loop
    return None


def _close_providers_safely(providers: list[Any], owning_loop: asyncio.AbstractEventLoop | None) -> None:
    closable = [provider for provider in providers if callable(getattr(provider, "aclose", None))]
    if not closable:
        return
    target_loop = _resolve_target_loop(closable, owning_loop)
    try:
        current_loop = asyncio.get_running_loop()
    except RuntimeError:
        current_loop = None

    if target_loop is not None and not target_loop.is_closed():
        if current_loop is target_loop:
            task = target_loop.create_task(_aclose_providers(closable))
            _pending_close_tasks.add(task)
            task.add_done_callback(_pending_close_tasks.discard)
            return
        if target_loop.is_running():
            try:
                asyncio.run_coroutine_threadsafe(_aclose_providers(closable), target_loop)
            except Exception:
                pass
            return
        return

    if current_loop is not None:
        task = current_loop.create_task(_aclose_providers(closable))
        _pending_close_tasks.add(task)
        task.add_done_callback(_pending_close_tasks.discard)
        return
    try:
        asyncio.run(_aclose_providers(closable))
    except Exception:
        pass


def _acquire_lifecycle(lifecycle: _RuntimeLifecycle) -> None:
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        loop = None
    with lifecycle.lock:
        lifecycle.active_count += 1
        if loop is not None and (lifecycle.owning_loop is None or lifecycle.owning_loop.is_closed()):
            lifecycle.owning_loop = loop


async def _release_lifecycle(lifecycle: _RuntimeLifecycle) -> None:
    try:
        current_loop = asyncio.get_running_loop()
    except RuntimeError:
        current_loop = None
    with lifecycle.lock:
        lifecycle.active_count = max(0, lifecycle.active_count - 1)
        should_close = lifecycle.retired and lifecycle.active_count == 0 and not lifecycle.closed
        if should_close:
            lifecycle.closed = True
            owning_loop = lifecycle.owning_loop
            providers = lifecycle.providers
        else:
            owning_loop = None
            providers = []
    if not should_close:
        return
    target_loop = _resolve_target_loop(providers, owning_loop)
    if target_loop is not None and not target_loop.is_closed() and target_loop is not current_loop:
        if target_loop.is_running():
            try:
                asyncio.run_coroutine_threadsafe(_aclose_providers(providers), target_loop)
            except Exception:
                pass
        return
    await _aclose_providers(providers)


def _attach_runtime_lifecycle(runtime: AgentRuntime) -> AgentRuntime:
    lifecycle = _RuntimeLifecycle(providers=_runtime_providers(runtime))
    runtime._lifecycle = lifecycle  # type: ignore[attr-defined]
    orig_run = runtime.run
    orig_run_stream = runtime.run_stream

    @functools.wraps(orig_run)
    async def tracked_run(*args: Any, **kwargs: Any) -> Any:
        _acquire_lifecycle(lifecycle)
        try:
            return await orig_run(*args, **kwargs)
        finally:
            await _release_lifecycle(lifecycle)

    @functools.wraps(orig_run_stream)
    async def tracked_run_stream(*args: Any, **kwargs: Any) -> AsyncIterator[Any]:
        _acquire_lifecycle(lifecycle)
        stream = orig_run_stream(*args, **kwargs)
        try:
            async for event in stream:
                yield event
        finally:
            close = getattr(stream, "aclose", None)
            if callable(close):
                try:
                    await close()
                except Exception:
                    pass
            await _release_lifecycle(lifecycle)

    runtime.run = tracked_run  # type: ignore[method-assign]
    runtime.run_stream = tracked_run_stream  # type: ignore[method-assign]
    return runtime


def _retire_runtime(runtime: Any) -> None:
    lifecycle = getattr(runtime, "_lifecycle", None)
    if lifecycle is None:
        providers = _runtime_providers(runtime)
        if providers:
            _close_providers_safely(providers, None)
        return
    with lifecycle.lock:
        lifecycle.retired = True
        if lifecycle.active_count > 0 or lifecycle.closed:
            return
        lifecycle.closed = True
        owning_loop = lifecycle.owning_loop
        providers = lifecycle.providers
    _close_providers_safely(providers, owning_loop)

SETUP_MESSAGE = "必须先在设置中配置模型服务 API Key 后才能使用对话 Agent"
_SUBSCRIPTION_REAUTHORIZE = "ChatGPT 订阅授权不可用，请在模型设置中重新登录或切回该账号"


def get_profile_connection(profile_id: str | None = None, *, selection: dict[str, Any] | None = None) -> dict[str, Any]:
    from .model_catalog import get_profile_connection as resolve_profile

    return resolve_profile(profile_id, selection=selection)


_ORIGINAL_GET_PROFILE_CONNECTION = get_profile_connection
_ORIGINAL_GET_ROUTING_POLICY = get_routing_policy


def _env_model_signature() -> tuple[str, ...]:
    return (
        os.getenv("OPENAI_API_KEY", ""),
        os.getenv("MODEL_NAME", ""),
        os.getenv("MODEL_BASE_URL", ""),
        os.getenv("MODEL_PROTOCOL", ""),
        os.getenv("TUANTUAN_MODEL_BACKEND", ""),
    )


def _uses_platform_model(connection: dict[str, Any]) -> bool:
    from ..platform_models import is_platform_id

    if is_platform_id(connection.get("profile_id")):
        return True
    return any(
        is_platform_id(stage.get("profile_id"))
        for stage in (connection.get("stage_connections") or {}).values()
    )


def _routing_revision() -> tuple[int, int] | int:
    from ..models.factory import model_backend
    from ..platform_models import get_platform_fallback_policy
    from .model_routing import get_fallback_policy

    if model_backend() != "litellm":
        return -1
    try:
        return (int(get_fallback_policy()["revision"]), int(get_platform_fallback_policy()["revision"]))
    except Exception:
        return 0


def _runtime_cache_key(connection: dict[str, Any]) -> tuple[Any, ...]:
    from ..models.factory import model_backend

    backend, routing_revision = ("chatgpt_subscription", -1) if is_chatgpt_subscription(connection) else (model_backend(), _routing_revision())
    return (
        current_user_id(), connection.get("profile_id"), connection.get("profile_revision"),
        connection.get("connection_id"), connection.get("connection_revision"),
        connection["model_name"], connection["model_base_url"], connection.get("model_protocol", "auto"),
        connection.get("credential_fingerprint"), connection.get("credential_status"), connection.get("subscription_db_path"),
        connection.get("policy_version"), connection.get("strict_capabilities", False),
        tuple((stage, value.get("profile_id"), value.get("profile_revision"),
               value.get("connection_id"), value.get("connection_revision"), value.get("credential_fingerprint"), value.get("selection_reason"), value.get("vision_status"))
              for stage, value in sorted(connection.get("stage_connections", {}).items())),
        connection.get("image_intent"), repr(connection.get("image_selection")),
        backend, routing_revision, _extension_revision(),
    )


def _model_is_configured(model_connection: dict[str, Any]) -> bool:
    if is_chatgpt_subscription(model_connection):
        return model_connection.get("credential_status") == "available"
    protocol = model_connection.get("resolved_model_protocol", "openai")
    if not protocol_requires_api_key(protocol):
        return True
    return bool(model_connection.get("api_key"))


def _build_tool_registry(settings: Any) -> ToolRegistry:
    tools = ToolRegistry()
    tools.register_handler(AskUserTool())
    tools.register_handler(SearchPublicWebTool(settings=settings))
    tools.register_handler(GetLibraryContextTool())
    tools.register_handler(SearchLibraryTool())
    tools.register_handler(ReadLibrarySourceTool())
    tools.register_handler(ProposeLibraryKnowledgeTool())
    if current_user_id() is not None:
        from ..extensions.contracts import ExtensionContext
        from ..extensions.skills import SkillService
        from ..tools.load_skill import LoadSkillTool
        from ..tools.presentation import CreatePresentationTool, GetPresentationTool
        context = ExtensionContext.current()
        catalog = SkillService().list(context, enabled_only=True)
        if any(item.get("model_invocable", True) for item in catalog):
            tools.register_handler(LoadSkillTool(catalog, context), scope=context.user_id)
        tools.register_handler(CreatePresentationTool(), scope=context.user_id)
        tools.register_handler(GetPresentationTool(), scope=context.user_id)
    return tools


def _extension_revision() -> tuple:
    if current_user_id() is None:
        return ()
    from ..extensions.contracts import ExtensionContext
    from ..extensions.skills import SkillService
    return tuple((item["id"], item["revision"]) for item in SkillService().list(ExtensionContext.current(), enabled_only=True))


def _capabilities_payload(
    *,
    settings: Any,
    model_connection: dict[str, Any],
    tools: ToolRegistry,
    model_providers: list[str],
    active_model_provider: str,
    configured: bool,
    setup_message: str | None = None,
) -> dict[str, Any]:
    search_provider = settings.resolved_web_search_provider if settings.web_research_enabled else "disabled"
    payload: dict[str, Any] = {
        "configured": configured,
        "active_model_provider": active_model_provider,
        "active_model_name": model_connection["model_name"],
        "model_selection": public_model_selection(model_connection),
        "active_platform": "manual",
        "model_providers": model_providers,
        "platforms": ["manual"],
        "tools": tools.names(),
        "tool_specs": [spec.model_dump(mode="json") for spec in tools.specs()],
        "runtime": {
            "max_tool_rounds": settings.model_max_tool_rounds,
            "model_retry_attempts": settings.model_retry_attempts,
            "tool_retry_attempts": settings.tool_retry_attempts,
            "tool_timeout_seconds": settings.tool_execution_timeout_seconds,
        },
        "web_research": {
            "enabled": settings.web_research_enabled,
            "provider": search_provider,
            **public_search_capabilities(search_provider),
        },
    }
    if setup_message:
        payload["setup_message"] = setup_message
    return payload


def _build_unconfigured_capabilities(model_connection: dict[str, Any]) -> dict[str, Any]:
    settings = get_settings()
    tools = _build_tool_registry(settings)
    return _capabilities_payload(
        settings=settings,
        model_connection=model_connection,
        tools=tools,
        model_providers=[],
        active_model_provider="",
        configured=False,
        setup_message=_SUBSCRIPTION_REAUTHORIZE if is_chatgpt_subscription(model_connection) else SETUP_MESSAGE,
    )


def _build_connection_provider(connection: dict[str, Any], timeout_seconds: float) -> Any:
    if is_chatgpt_subscription(connection):
        from ..chatgpt_subscription import build_subscription_provider

        return build_subscription_provider(connection, timeout_seconds=timeout_seconds)

    from ..models.configured import configure_model_provider
    from .model_catalog import detected_protocol_recorder

    provider = build_model_provider(
        api_key=connection["api_key"], model=connection["model_name"],
        base_url=connection["model_base_url"] or None,
        timeout_seconds=timeout_seconds, protocol=connection.get("model_protocol", "auto"),
        detected_protocol=connection.get("detected_protocol"),
        on_protocol_detected=detected_protocol_recorder(connection),
        price_per_million_input=connection.get("price_per_million_input"),
        price_per_million_output=connection.get("price_per_million_output"),
    )
    provider = _with_fallbacks(provider, connection, timeout_seconds)
    return configure_model_provider(provider, connection.get("parameters", {}), connection.get("reasoning_effort"))


def _build_components(model_connection: dict[str, Any]) -> tuple[AgentRuntime, dict[str, Any]]:
    settings = get_settings()

    if not _model_is_configured(model_connection):
        raise ValueError(_SUBSCRIPTION_REAUTHORIZE if is_chatgpt_subscription(model_connection) else "必须先配置模型服务 API Key")

    models = ModelProviderRegistry()
    model = _build_connection_provider(model_connection, settings.model_timeout_seconds)
    model_alias = str(model_connection.get("profile_id") or model.name)
    models.register(model_alias, model)

    stage_connections = model_connection.get("stage_connections", {})
    stage_providers = {}
    identity_fields = ("auth_kind", "profile_id", "profile_revision", "connection_id", "connection_revision", "credential_fingerprint")
    for stage, connection in stage_connections.items():
        if not _model_is_configured(connection):
            continue
        if all(connection.get(key) == model_connection.get(key) for key in identity_fields):
            stage_providers[stage] = model
        else:
            stage_providers[stage] = _build_connection_provider(connection, settings.model_timeout_seconds)
    model_router = ModelRouter(stage_connections, stage_providers, strict_capabilities=model_connection.get("strict_capabilities", False)) if stage_connections else None

    tools = _build_tool_registry(settings)

    runtime = _attach_runtime_lifecycle(AgentRuntime(
        models=models,
        tools=tools,
        model_provider=model_alias,
        model_selection=internal_model_selection(model_connection),
        model_router=model_router,
        platform_name="manual",
        max_tool_rounds=settings.model_max_tool_rounds,
        tool_timeout_seconds=settings.tool_execution_timeout_seconds,
        max_model_retries=settings.model_retry_attempts,
        max_tool_retries=settings.tool_retry_attempts,
        run_store=AgentRunStore(),
    ))
    capabilities = _capabilities_payload(
        settings=settings,
        model_connection=model_connection,
        tools=tools,
        model_providers=models.names(),
        active_model_provider=model_alias,
        configured=True,
    )
    return runtime, capabilities


def _with_fallbacks(model: Any, model_connection: dict[str, Any], timeout_seconds: float) -> Any:
    """Route through litellm.Router when the user configured fallback models."""
    from ..models.factory import model_backend
    from ..platform_models import get_platform_fallback_policy, is_platform_id
    from .model_routing import get_fallback_policy, policy_has_fallbacks

    # An image input is bound to its selected vision profile for the whole turn.
    if model_connection.get("vision_status") == "supported" or model_backend() != "litellm" or not model_connection.get("profile_id"):
        return model
    policy = get_fallback_policy()
    if not policy_has_fallbacks(policy) and is_platform_id(model_connection.get("profile_id")):
        policy = get_platform_fallback_policy()
    if not policy_has_fallbacks(policy):
        return model
    from ..models.litellm_router import build_routed_provider

    def load_commercial_profile(profile_id):
        connection = get_profile_connection(profile_id)
        if is_chatgpt_subscription(connection):
            raise ValueError("ChatGPT 订阅不能用作备用模型")
        return connection

    return build_routed_provider(
        model, model_connection, policy, timeout_seconds=timeout_seconds,
        load_profile=load_commercial_profile,
    )


def _cached_components(model_connection: dict[str, Any]) -> tuple[AgentRuntime, dict[str, Any]]:
    key = _runtime_cache_key(model_connection)
    with _components_lock:
        cached = _components.get(key)
        if cached is not None:
            _components.move_to_end(key)
            return cached
    built = _build_components(model_connection)
    evicted: list[AgentRuntime] = []
    with _components_lock:
        cached = _components.get(key)
        if cached is not None:
            _components.move_to_end(key)
            evicted.append(built[0])
            result = cached
        else:
            while len(_components) >= MAX_CACHED_COMPONENTS:
                _, (evicted_runtime, _) = _components.popitem(last=False)
                evicted.append(evicted_runtime)
            _components[key] = built
            result = built
    for runtime in evicted:
        _retire_runtime(runtime)
    return result


_ORIGINAL_CACHED_COMPONENTS = _cached_components


def _resolution_cache_key(
    profile_id: str | None,
    *,
    user_content: str | None,
    has_image_input: bool,
    allow_chatgpt_subscription: bool,
) -> tuple[Any, ...]:
    from ..platform_models import platform_db_path

    return (
        current_user_id(),
        str(resolve_db_path()),
        db_domain_version("settings"),
        db_domain_version("extensions"),
        db_domain_version("settings", platform_db_path()),
        profile_id,
        user_content is not None,
        has_image_input,
        allow_chatgpt_subscription,
        _env_model_signature(),
        id(get_settings()),
    )


def _subscription_chat_default_id(catalog: dict[str, Any]) -> str | None:
    profile_id = catalog.get("purpose_defaults", {}).get("chat")
    profile = next((item for item in catalog.get("profiles", []) if item["id"] == profile_id), None)
    if profile and any(source["id"] == profile["connection_id"] and is_chatgpt_subscription(source) for source in catalog.get("connections", [])):
        return profile_id
    return None


def get_agent_runtime(profile_id: str | None = None, *, selection: dict[str, Any] | None = None,
                      user_content: str | None = None, has_image_input: bool = False,
                      allow_chatgpt_subscription: bool = False) -> AgentRuntime:
    can_use_fast_path = (
        selection is None
        and get_profile_connection is _ORIGINAL_GET_PROFILE_CONNECTION
        and get_routing_policy is _ORIGINAL_GET_ROUTING_POLICY
        and _cached_components is _ORIGINAL_CACHED_COMPONENTS
    )
    res_key = (
        _resolution_cache_key(
            profile_id,
            user_content=user_content,
            has_image_input=has_image_input,
            allow_chatgpt_subscription=allow_chatgpt_subscription,
        )
        if can_use_fast_path
        else None
    )
    if res_key is not None:
        with _components_lock:
            hit = _runtime_resolution_cache.get(res_key)
            if hit is not None:
                _runtime_resolution_cache.move_to_end(res_key)
        if hit is not None:
            cached_runtime, uses_platform = hit
            if uses_platform:
                from .. import platform_ops

                platform_ops.check_platform_quota(current_user_id())
            return cached_runtime

    # Resolve exactly once, before caching; restoring never consults a mutable default.
    from .settings import _settings_lock
    from .model_purposes import selection_catalog

    with _settings_lock(None):
        vision_catalog = None
        initial_profile_id = profile_id
        subscription_default = None
        if selection is None:
            if has_image_input:
                vision_catalog = selection_catalog(include_vision=True)
                if initial_profile_id is None and not vision_catalog["default_profile_id"]:
                    initial_profile_id = vision_catalog["purpose_defaults"].get("vision")
            elif profile_id is None:
                subscription_default = _subscription_chat_default_id(selection_catalog())
                initial_profile_id = subscription_default
        connection = get_profile_connection(initial_profile_id, selection=selection)
        if is_chatgpt_subscription(connection) and subscription_default:
            connection["selection_reason"] = "purpose_default"
        connection = bind_model_stages(
            connection, explicit_profile=profile_id is not None, selection=selection,
            resolve=get_profile_connection, policy=get_routing_policy() if selection is None else None,
        )
        if selection is None and user_content is not None and not is_chatgpt_subscription(connection):
            from ..model_protocol import resolve_model_protocol
            from .model_catalog import get_model_catalog
            from ..models.selection import model_output_types

            image_only = resolve_model_protocol(connection["model_name"], connection.get("model_protocol"), connection.get("model_base_url", "")) == "images"
            output_types, _ = model_output_types(connection, {"protocol": connection.get("model_protocol", "auto")})
            # 聊天运行时只选择文本或看图模型。图片工作台在用户提交后独立解析生图模型。
            chosen = bind_vision_model(connection, catalog=vision_catalog, resolve=get_profile_connection, profile_id=profile_id) if vision_catalog is not None else connection
            if chosen is connection and (image_only or (output_types and "chat" not in output_types) or connection.get("capabilities", {}).get("chat") == "unsupported"):
                chosen = bind_text_model(connection, catalog=get_model_catalog(), resolve=get_profile_connection)
            connection = chosen
        # 文本或看图路由可更换执行模型，构建供应商前检查最终执行模型及全部阶段绑定。
        has_subscription = is_chatgpt_subscription(connection) or any(
            is_chatgpt_subscription(stage) for stage in connection.get("stage_connections", {}).values()
        )
        if has_subscription:
            if not allow_chatgpt_subscription:
                raise ValueError("ChatGPT 订阅仅支持团团内的交互式文本聊天，不支持外部消息渠道")
            if selection is None and has_image_input:
                raise ValueError("ChatGPT 订阅仅支持交互式文本聊天，请为图片请求选择兼容模型")
    runtime, _ = _cached_components(connection)
    if res_key is not None and not has_subscription:
        post_key = _resolution_cache_key(
            profile_id,
            user_content=user_content,
            has_image_input=has_image_input,
            allow_chatgpt_subscription=allow_chatgpt_subscription,
        )
        if post_key == res_key:
            uses_platform = _uses_platform_model(connection)
            with _components_lock:
                _runtime_resolution_cache[res_key] = (runtime, uses_platform)
                _runtime_resolution_cache.move_to_end(res_key)
                while len(_runtime_resolution_cache) > MAX_CACHED_COMPONENTS:
                    _runtime_resolution_cache.popitem(last=False)
    return runtime


def get_agent_capabilities() -> dict[str, Any]:
    from .settings import _settings_lock
    from ..secret_store import secret_backend_name
    from .model_catalog import get_model_catalog
    catalog = get_model_catalog()
    subscription_default = _subscription_chat_default_id(catalog)
    if not subscription_default and not catalog["default_profile_id"]:
        return _build_unconfigured_capabilities({"model_name": "", "model_base_url": "", "model_protocol": "auto", "api_key": ""})

    if subscription_default or secret_backend_name() == "keyring":
        # Capability display is not permission to unlock every stage's key.
        from .model_catalog import get_profile_connection as resolve_profile

        def preview(profile_id=None, **kwargs):
            return resolve_profile(profile_id, resolve_credentials=False, **kwargs)

        with _settings_lock(None):
            connection = preview(subscription_default)
            if subscription_default:
                connection["selection_reason"] = "purpose_default"
            connection = bind_model_stages(
                connection, explicit_profile=False, selection=None,
                resolve=preview, policy=get_routing_policy(),
            )
        subscription = is_chatgpt_subscription(connection)
        configured = (_model_is_configured(connection) if subscription else
                      connection["api_key_configured"] or not protocol_requires_api_key(connection["resolved_model_protocol"]))
        alias = str(connection["profile_id"]) if configured else ""
        setup_message = _SUBSCRIPTION_REAUTHORIZE if subscription else SETUP_MESSAGE
        payload = _capabilities_payload(
            settings=get_settings(), model_connection=connection,
            tools=_build_tool_registry(get_settings()), model_providers=[alias] if alias else [],
            active_model_provider=alias, configured=configured,
            setup_message=None if configured else SETUP_MESSAGE,
        )
        payload["credential_status"] = connection["credential_status"]
        return payload

    from ..platform_ops import PlatformQuotaExceeded
    try:
        with _settings_lock(None):
            model_connection = get_profile_connection()
            model_connection = bind_model_stages(
                model_connection, explicit_profile=False, selection=None,
                resolve=get_profile_connection, policy=get_routing_policy(),
            )
    except PlatformQuotaExceeded as exc:
        settings = get_settings()
        return _capabilities_payload(
            settings=settings,
            model_connection={"model_name": "", "model_base_url": "", "model_protocol": "auto", "api_key": ""},
            tools=_build_tool_registry(settings),
            model_providers=[],
            active_model_provider="",
            configured=False,
            setup_message=str(exc),
        )
    if not _model_is_configured(model_connection):
        return _build_unconfigured_capabilities(model_connection)
    _, capabilities = _cached_components(model_connection)
    return capabilities


def reload_agent_components() -> None:
    user_id = current_user_id()
    retired: list[AgentRuntime] = []
    with _components_lock:
        if user_id is None:
            retired = [runtime for runtime, _ in _components.values()]
            _components.clear()
            _runtime_resolution_cache.clear()
        else:
            for key in [item for item in _components if item[0] == user_id]:
                runtime, _ = _components.pop(key)
                retired.append(runtime)
            for key in [item for item in _runtime_resolution_cache if item[0] == user_id]:
                _runtime_resolution_cache.pop(key, None)
    for runtime in retired:
        _retire_runtime(runtime)


get_agent_runtime.cache_clear = reload_agent_components
get_agent_capabilities.cache_clear = reload_agent_components

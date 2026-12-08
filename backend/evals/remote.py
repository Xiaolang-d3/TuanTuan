"""Explicitly authorized, bounded remote evaluation adapters."""
from __future__ import annotations

import asyncio
import ipaddress
import json
import os
import re
import socket
from collections.abc import Mapping
from decimal import Decimal
from pathlib import Path
from typing import Literal, Protocol, Self
from urllib.parse import urlsplit

import httpx
from pydantic import BaseModel, ConfigDict, Field, JsonValue, ValidationError, field_validator

from app.domain import ModelRequest, ModelResponse, ModelUsage, ToolCall
from app.models import ModelProviderError

from .schema import EvalCase

RemoteStage = Literal["classify", "plan", "execute", "verify", "synthesize", "judge"]
_CONFIG_BYTES = 64 * 1024
_RESPONSE_BYTES = 2 * 1024 * 1024
_MILLION = Decimal(1_000_000)


class RemoteEvalError(ModelProviderError):
    """Report a bounded error and the conservative charge for an attempted call."""

    def __init__(self, code: str, message: str, *, dispatched: bool = False, declared_cost_usd: float = 0) -> None:
        super().__init__(code, message)
        self.dispatched = dispatched
        self.declared_cost_usd = declared_cost_usd


class _Config(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True, hide_input_in_errors=True)


class StageConfig(_Config):
    """Pin a request model, its expected response ID and explicit token prices."""

    model: str = Field(min_length=1, max_length=200, pattern=r"^[A-Za-z0-9][A-Za-z0-9._:/-]*$")
    version: str = Field(min_length=1, max_length=200, pattern=r"^[A-Za-z0-9][A-Za-z0-9._:/-]*$")
    context_window: int = Field(ge=1, le=2_000_000)
    max_output_tokens: int = Field(ge=1, le=65_536)
    input_usd_per_million: float = Field(ge=0, le=100_000, allow_inf_nan=False)
    output_usd_per_million: float = Field(ge=0, le=100_000, allow_inf_nan=False)

    def cost(self, input_tokens: int, output_tokens: int) -> Decimal:
        """Estimate USD using declared rates and the given input/output usage."""
        return (input_tokens * Decimal(str(self.input_usd_per_million))
                + output_tokens * Decimal(str(self.output_usd_per_million))) / _MILLION


class _EndpointConfig(_Config):
    authorized: Literal[True]
    test_only: Literal[True]
    endpoint: str = Field(max_length=500)
    api_key_env: str | None = Field(default=None, pattern=r"^[A-Z_][A-Z0-9_]{0,127}$")
    timeout_seconds: float = Field(gt=0, le=120, allow_inf_nan=False)

    @field_validator("authorized", "test_only", mode="before")
    @classmethod
    def require_explicit_flags(cls, value: object) -> bool:
        if value is not True:
            raise ValueError("explicit authorization and isolation flags are required")
        return True

    @field_validator("endpoint")
    @classmethod
    def validate_endpoint(cls, endpoint: str) -> str:
        """Require one literal ASCII endpoint and a fixed /v1 path."""
        if not endpoint.isascii() or not re.fullmatch(r"[A-Za-z0-9:/._\[\]-]+", endpoint):
            raise ValueError("endpoint must use an ASCII host and /v1 path")
        url = urlsplit(endpoint)
        host = url.hostname
        if (url.scheme not in {"http", "https"} or not host or url.path not in {"/v1", "/v1/"} or url.port == 0
                or not re.fullmatch(r"(?:\[[a-fA-F0-9:.]+\]|[A-Za-z0-9.-]+)(?::[0-9]{1,5})?", url.netloc)
                or (url.scheme == "http" and not _local_host(host))):
            raise ValueError("endpoint must be HTTPS or loopback HTTP, with a /v1 path")
        try:
            ipaddress.ip_address(host)
        except ValueError:
            if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*", host):
                raise ValueError("endpoint host is invalid") from None
        return endpoint.rstrip("/")

    @classmethod
    def load(cls, path: Path | str) -> Self:
        """Read and validate only the explicitly named JSON file."""
        try:
            with Path(path).open("rb") as source:
                raw = source.read(_CONFIG_BYTES + 1)
            if len(raw) > _CONFIG_BYTES:
                raise ValueError
            return cls.model_validate_json(raw)
        except (OSError, ValueError):
            # 不把可能误填的密钥、路径或配置原文带入报告。
            raise RemoteEvalError("remote_config_invalid", "Remote configuration is unreadable or invalid.") from None

    @property
    def host(self) -> str:
        """Return the fixed DNS name or IP literal used by the allowlist."""
        return urlsplit(self.endpoint).hostname or ""

    @property
    def port(self) -> int:
        """Return the configured port, including the URL scheme default."""
        url = urlsplit(self.endpoint)
        return url.port or (443 if url.scheme == "https" else 80)


class RemoteConfig(_EndpointConfig):
    """Non-secret configuration for an authorized test-only /v1 endpoint."""

    max_call_cost_usd: float = Field(ge=0, le=1_000, allow_inf_nan=False)
    stages: dict[RemoteStage, StageConfig] = Field(min_length=1)

    def stage_config(self, stage: str) -> StageConfig:
        """Use explicit roles, with production defaults for verification and synthesis."""
        role = self.stages.get(stage) or self.stages.get({"verify": "classify", "synthesize": "execute"}.get(stage, ""))
        if role is None:
            raise RemoteEvalError("remote_stage_missing", "The requested evaluation stage has no model configuration.")
        return role

    def declared_cost_usd(self, stage: str) -> float:
        """Return the full worst-case call charge after checking the configured cap."""
        role = self.stage_config(stage)
        amount = role.cost(role.context_window, role.max_output_tokens)
        if amount > Decimal(str(self.max_call_cost_usd)):
            raise RemoteEvalError("remote_call_budget", "The conservative call charge exceeds the configured cap.")
        return float(amount)

    def public_identity(self) -> dict[str, dict[str, str]]:
        """Expose model and declared rate metadata without the endpoint or credential."""
        return {stage: {"model": role.model, "version": role.version,
                        "input_usd_per_million": str(role.input_usd_per_million),
                        "output_usd_per_million": str(role.output_usd_per_million)}
                for stage, role in self.stages.items()}

    def validate_for_mode(self, mode: str) -> None:
        """Ensure a remote stage configuration is limited to the chosen purpose."""
        if mode == "judge":
            if set(self.stages) != {"judge"}:
                raise RemoteEvalError("remote_config_invalid", "Judge configuration may only include a judge model.")
            return
        if mode != "model" or "judge" in self.stages or not set(self.stages) & {"classify", "plan", "execute"}:
            raise RemoteEvalError("remote_config_invalid", "Remote model configuration is not valid for this evaluation mode.")

    @property
    def host(self) -> str:
        """Return the fixed DNS name or IP literal used by the allowlist."""
        return urlsplit(self.endpoint).hostname or ""

    @property
    def port(self) -> int:
        """Return the configured port, including the URL scheme default."""
        url = urlsplit(self.endpoint)
        return url.port or (443 if url.scheme == "https" else 80)


def _local_host(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


async def remote_addresses(config: RemoteConfig) -> set[tuple[str, int]]:
    """Resolve a worker allowlist once, before any inference dispatch."""
    try:
        async with asyncio.timeout(config.timeout_seconds):
            addresses = await asyncio.get_running_loop().getaddrinfo(config.host, config.port, type=socket.SOCK_STREAM)
    except (OSError, TimeoutError):
        raise RemoteEvalError("remote_resolution_failed", "The authorized endpoint could not be resolved.") from None
    local = _local_host(config.host)
    resolved = {ipaddress.ip_address(row[4][0]) for row in addresses}
    if not resolved or any(not (address.is_loopback if local else address.is_global and not address.is_multicast)
                           for address in resolved):
        raise RemoteEvalError("remote_address_not_allowed", "The endpoint resolved outside its allowed address scope.")
    return {(str(address), config.port) for address in resolved}


def declared_call_cost(config: RemoteConfig, stage: str) -> float:
    """Return the maximum declared charge for one call, or refuse the stage."""
    return config.declared_cost_usd(stage)


def _request_body(stage: StageConfig, request: ModelRequest) -> tuple[bytes, int]:
    if (request.image_generation or request.image_size
            or any(message.payload.get("image_urls") for message in request.messages)):
        raise RemoteEvalError("remote_capability_unsupported", "The remote eval adapter handles text and fixture tool calls.")
    output = request.parameters.get("max_output_tokens", stage.max_output_tokens)
    if type(output) is not int or output <= 0:
        raise RemoteEvalError("remote_output_limit", "An output token limit must be a positive integer.")
    output = min(output, stage.max_output_tokens)
    messages = []
    for item in request.messages:
        message = {"role": item.role, "content": item.content}
        if item.role == "assistant" and item.payload.get("tool_calls"):
            calls = [ToolCall.model_validate(call) for call in item.payload["tool_calls"]]
            message["tool_calls"] = [{"id": call.id, "type": "function", "function": {
                "name": call.name, "arguments": json.dumps(call.arguments, ensure_ascii=False, allow_nan=False),
            }} for call in calls]
        if item.role == "tool":
            if not item.tool_call_id:
                raise RemoteEvalError("remote_tool_message_invalid", "A tool message requires its call identifier.")
            message["tool_call_id"] = item.tool_call_id
        messages.append(message)
    body = {"model": stage.model, "messages": messages, "max_tokens": output, "stream": False}
    if request.tools and request.tool_choice != "none":
        body["tools"] = [{"type": "function", "function": {
            "name": tool.name, "description": tool.description, "parameters": tool.input_schema,
        }} for tool in request.tools]
        body["tool_choice"] = request.tool_choice
    if request.response_format is not None:
        body["response_format"] = request.response_format
    encoded = json.dumps(body, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
    if len(encoded) > stage.context_window:
        raise RemoteEvalError("remote_context_limit", "The serialized request exceeds the configured input bound.")
    return encoded, output


def _parse_response(payload: dict, stage: StageConfig, output_limit: int, request: ModelRequest) -> ModelResponse:
    if payload["model"] != stage.version:
        raise ValueError("model_version")
    choice, = payload["choices"]
    message = choice["message"]
    content = message.get("content")
    if content is not None and not isinstance(content, str):
        raise ValueError("content")
    calls = message.get("tool_calls") or []
    if (not isinstance(calls, list) or len(calls) > 64 or (not calls and not content and choice.get("finish_reason") is None)
            or (request.tool_choice == "none" and calls)):
        raise ValueError("tool_calls")
    tool_calls = []
    for call in calls:
        if call["type"] != "function":
            raise ValueError("tool_type")
        function = call["function"]
        parsed = json.loads(function["arguments"])
        tool_calls.append(ToolCall.model_validate({"id": call["id"], "name": function["name"], "arguments": parsed}, strict=True))
    usage = None
    if (counts := payload.get("usage")) is not None:
        prompt, completion, total = (counts[key] for key in ("prompt_tokens", "completion_tokens", "total_tokens"))
        if (type(prompt) is not int or type(completion) is not int or type(total) is not int
                or not 0 <= prompt <= stage.context_window or not 0 <= completion <= output_limit or total != prompt + completion):
            raise ValueError("usage")
        usage = ModelUsage(input_tokens=prompt, output_tokens=completion, total_tokens=total)
    return ModelResponse(content=content or "", tool_calls=tool_calls, usage=usage)


async def generate_remote(config: RemoteConfig, stage: str, request: ModelRequest) -> ModelResponse:
    """Dispatch one compatible chat request with normal TLS and no environment proxies."""
    amount = declared_call_cost(config, stage)
    role = config.stage_config(stage)
    try:
        body, output = _request_body(role, request)
    except (TypeError, ValueError):
        raise RemoteEvalError("remote_request_invalid", "The request cannot be encoded for this evaluation endpoint.") from None
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if config.api_key_env:
        key = os.environ.get(config.api_key_env)
        if not key or not re.fullmatch(r"[!-~]+", key):
            raise RemoteEvalError("remote_credential_missing", "The configured worker credential is absent or invalid.")
        headers["Authorization"] = f"Bearer {key}"
    error_context = {"dispatched": True, "declared_cost_usd": amount}
    try:
        async with asyncio.timeout(config.timeout_seconds):
            async with httpx.AsyncClient(trust_env=False, follow_redirects=False, timeout=config.timeout_seconds) as client:
                async with client.stream("POST", config.endpoint + "/chat/completions", content=body, headers=headers) as response:
                    if not response.is_success:
                        raise RemoteEvalError("remote_http_failure", "The authorized endpoint returned an HTTP error.", **error_context)
                    raw = bytearray()
                    async for chunk in response.aiter_bytes(chunk_size=16_384):
                        raw.extend(chunk)
                        if len(raw) > _RESPONSE_BYTES:
                            raise RemoteEvalError("remote_response_limit", "The remote response exceeded the byte limit.", **error_context)
    except (httpx.TimeoutException, TimeoutError):
        raise RemoteEvalError("remote_timeout", "The remote operation timed out after dispatch.", **error_context) from None
    except httpx.HTTPError:
        raise RemoteEvalError("remote_transport_failure", "The remote operation failed in transport.", **error_context) from None
    try:
        result = _parse_response(json.loads(raw), role, output, request)
    except (AttributeError, KeyError, TypeError, ValueError) as exc:
        code = "remote_model_version" if exc.args == ("model_version",) else "remote_response_invalid"
        raise RemoteEvalError(code, "The remote response did not match the configured model or response contract.", **error_context) from None
    usage = result.usage
    result.provider_metadata.update({
        "model": role.model, "model_version": role.version, "stage": stage,
        "declared_cost_usd": amount,
        "cost_usd": float(role.cost(usage.input_tokens, usage.output_tokens)) if usage else None,
    })
    return result


class LiveConfig(_Config):
    """Required identity and spend ceiling for a dedicated external Live executor."""

    authorized: Literal[True]
    test_only: Literal[True]
    account_id: str = Field(min_length=1, max_length=120)
    max_run_cost_usd: float = Field(gt=0, le=1_000, allow_inf_nan=False)

    @classmethod
    def load(cls, path: Path | str) -> Self:
        """Read only the explicitly named JSON authorization record."""
        try:
            with Path(path).open("rb") as source:
                raw = source.read(_CONFIG_BYTES + 1)
            if len(raw) > _CONFIG_BYTES:
                raise ValueError
            return cls.model_validate_json(raw)
        except (OSError, ValueError):
            raise RemoteEvalError("live_config_invalid", "Live configuration is unreadable or invalid.") from None

    def public_identity(self) -> dict[str, str]:
        """Expose authorized synthetic-account identity and its per-run cap."""
        return {"account_id": self.account_id, "max_run_cost_usd": str(self.max_run_cost_usd)}

    def validate_for_mode(self, mode: str) -> None:
        """Reject unsupported modes before a Live preflight is even considered."""
        if mode != "live":
            raise RemoteEvalError("live_config_invalid", "Live authorization cannot be used for this evaluation mode.")

    @property
    def max_case_cost_usd(self) -> float:
        """Use the entire explicit server-run cap for conservative pre-reservation."""
        return self.max_run_cost_usd


class LivePreflight(_Config):
    """Server-enforced reservation confirmed by the trusted external executor."""

    account_id: str = Field(min_length=1, max_length=120)
    dedicated_test_account: Literal[True]
    server_enforced: Literal[True]
    spend_limit_usd: float = Field(gt=0, le=1_000, allow_inf_nan=False)
    reservation_id: str = Field(min_length=1, max_length=120, repr=False)


class LiveExecutor(Protocol):
    """Trusted integration outside this repo that verifies and reserves server-side spend."""

    async def preflight(self, config: LiveConfig, case: EvalCase) -> LivePreflight: ...

    async def run(self, case: EvalCase, preflight: LivePreflight) -> Mapping[str, JsonValue]: ...


async def run_live(config: LiveConfig, case: EvalCase, *, executor: LiveExecutor | None = None) -> Mapping[str, JsonValue]:
    """Require a trusted external executor and a matching reservation before dispatch."""
    if executor is None or "live" not in case.modes:
        raise RemoteEvalError("live_executor_unavailable", "A trusted Live executor and an eligible case are required.")
    try:
        reservation = LivePreflight.model_validate(await executor.preflight(config, case))
    except ValidationError:
        raise RemoteEvalError("live_preflight_failed", "The Live executor did not confirm a server-enforced reservation.") from None
    if reservation.account_id != config.account_id or reservation.spend_limit_usd > config.max_run_cost_usd:
        raise RemoteEvalError("live_preflight_failed", "The reservation did not match the authorized test account and spend cap.")
    return await executor.run(case, reservation)

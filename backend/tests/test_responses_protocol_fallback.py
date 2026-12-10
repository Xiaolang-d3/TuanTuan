from __future__ import annotations

import asyncio
import unittest

from app.domain import AgentMessage, ModelRequest, ModelResponse, ModelStreamEvent
from app.model_protocol import model_protocol_candidates
from app.models.auto_negotiating import AutoNegotiatingModelProvider, clear_protocol_cache
from app.models.base import ModelProviderError
from app.models.factory import build_model_provider
from app.models.openai_compatible import _rejects_chat_completions


class _Provider:
    def __init__(self, name: str, error_code: str | None = None, message: str = "rejected", *, stream_delta: str | None = None) -> None:
        self.name, self.error_code, self.message, self.stream_delta, self.calls = name, error_code, message, stream_delta, []

    async def generate(self, request: ModelRequest) -> ModelResponse:
        self.calls.append("generate")
        if self.error_code:
            raise ModelProviderError(self.error_code, self.message)
        return ModelResponse(content=self.name)

    async def stream(self, request: ModelRequest):
        self.calls.append("stream")
        if self.stream_delta:
            yield ModelStreamEvent(type="text_delta", delta=self.stream_delta)
        if self.error_code:
            raise ModelProviderError(self.error_code, self.message)
        yield ModelStreamEvent(type="completed", response=ModelResponse(content=self.name))


class ResponsesFallbackTests(unittest.TestCase):
    def setUp(self) -> None:
        clear_protocol_cache()

    def test_auto_openai_family_negotiates_responses_second(self) -> None:
        self.assertEqual(model_protocol_candidates("grok-4.7", "auto", "https://gateway.example/v1"), ("openai", "responses"))
        self.assertEqual(model_protocol_candidates("gpt-5.5", "auto", ""), ("openai", "responses"))
        self.assertEqual(model_protocol_candidates("grok-4.7", "openai", "https://gateway.example/v1"), ("openai",))
        self.assertEqual(model_protocol_candidates("qwen3", "auto", "http://localhost:11434"), ("ollama",))

    def test_factory_builds_negotiating_provider_for_auto_openai(self) -> None:
        provider = build_model_provider(api_key="key", model="grok-4.7", base_url="https://gateway.example/v1", protocol="auto")
        self.assertIsInstance(provider, AutoNegotiatingModelProvider)

    def test_detects_explicit_chat_completions_rejection(self) -> None:
        self.assertTrue(_rejects_chat_completions("模型 grok-4.7 不支持 chat completions 协议 (request id: x)"))
        self.assertTrue(_rejects_chat_completions("This model is only supported in v1/responses and not in v1/chat/completions. unsupported"))
        self.assertFalse(_rejects_chat_completions("max_tokens is not supported"))
        self.assertFalse(_rejects_chat_completions("invalid api key"))

    def test_falls_back_to_responses_when_chat_completions_is_rejected(self) -> None:
        chat = _Provider("openai", error_code="protocol_unsupported")
        responses = _Provider("responses")
        provider = AutoNegotiatingModelProvider([("openai", chat), ("responses", responses)], "grok-key")
        request = ModelRequest(messages=[AgentMessage(role="user", content="hi")])
        self.assertEqual(asyncio.run(provider.generate(request)).content, "responses")
        self.assertEqual(provider.name, "responses")

    def test_preserves_preferred_responses_error_when_chat_fallback_rejects_protocol(self) -> None:
        request = ModelRequest(messages=[AgentMessage(role="user", content="hi")])
        for primary_code, primary_message in (
            ("invalid_provider_response", "模型流已结束，但没有返回完整响应"),
            ("route_not_found", "当前地址没有提供 Responses API 路由"),
        ):
            clear_protocol_cache()
            chat = _Provider("openai", error_code="protocol_unsupported", message="模型 grok-4.7 不支持 chat completions 协议")
            responses = _Provider("responses", error_code=primary_code, message=primary_message)
            provider = AutoNegotiatingModelProvider(
                [("openai", chat), ("responses", responses)],
                f"grok-{primary_code}",
                preferred="responses",
            )
            with self.assertRaises(ModelProviderError) as generate_error:
                asyncio.run(provider.generate(request))
            self.assertEqual(generate_error.exception.code, primary_code)
            self.assertEqual(str(generate_error.exception), primary_message)

            async def collect():
                return [event async for event in provider.stream(request)]

            with self.assertRaises(ModelProviderError) as stream_error:
                asyncio.run(collect())
            self.assertEqual(stream_error.exception.code, primary_code)
            self.assertEqual(str(stream_error.exception), primary_message)

    def test_reports_responses_failure_when_chat_completions_is_unsupported(self) -> None:
        request = ModelRequest(messages=[AgentMessage(role="user", content="hi")])
        for secondary_code, secondary_message in (
            ("invalid_provider_response", "模型流已结束，但没有返回完整响应"),
            ("service_unavailable", "模型服务暂时不可用（503）"),
        ):
            clear_protocol_cache()
            chat = _Provider("openai", error_code="protocol_unsupported", message="模型 grok-4.7 不支持 chat completions 协议")
            responses = _Provider("responses", error_code=secondary_code, message=secondary_message)
            provider = AutoNegotiatingModelProvider([("openai", chat), ("responses", responses)], f"grok-sec-{secondary_code}")
            with self.assertRaises(ModelProviderError) as caught:
                asyncio.run(provider.generate(request))
            self.assertEqual(caught.exception.code, secondary_code)
            self.assertEqual(str(caught.exception), secondary_message)

    def test_preserves_primary_invalid_response_when_fallback_returns_route_not_found(self) -> None:
        request = ModelRequest(messages=[AgentMessage(role="user", content="hi")])
        chat = _Provider("openai", error_code="invalid_provider_response", message="模型流已结束，但没有返回完整响应")
        responses = _Provider("responses", error_code="route_not_found", message="当前地址没有提供 Responses API 路由")
        provider = AutoNegotiatingModelProvider([("openai", chat), ("responses", responses)], "route-fallback-key")
        with self.assertRaises(ModelProviderError) as caught:
            asyncio.run(provider.generate(request))
        self.assertEqual(caught.exception.code, "invalid_provider_response")

    def test_stream_raises_fallback_error_directly_after_emitting_delta(self) -> None:
        request = ModelRequest(messages=[AgentMessage(role="user", content="hi")])
        responses = _Provider("responses", error_code="invalid_provider_response", message="responses empty")
        chat = _Provider("openai", error_code="protocol_unsupported", message="chat unsupported", stream_delta="部分")
        provider = AutoNegotiatingModelProvider(
            [("openai", chat), ("responses", responses)],
            "stream-emitted-key",
            preferred="responses",
        )

        async def collect():
            return [event async for event in provider.stream(request)]

        with self.assertRaises(ModelProviderError) as caught:
            asyncio.run(collect())
        self.assertEqual(caught.exception.code, "protocol_unsupported")


if __name__ == "__main__":
    unittest.main()

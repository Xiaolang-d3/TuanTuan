from __future__ import annotations

import asyncio
import unittest
from collections.abc import Callable
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx

from app.domain import AgentMessage, ModelRequest, ToolDefinition
from app.models.base import ModelProviderError
from app.models.openai_compatible import SYSTEM_PROMPT, OpenAICompatibleProvider
from app.models.openai_responses import OpenAIResponsesProvider
from app.observability.model_context import model_call_scope


def build_provider_with_upstream(
    handler: Callable[[httpx.Request], httpx.Response],
    base_url: str = "https://gateway.example.test",
) -> OpenAICompatibleProvider:
    """Wire the provider to a mocked transport so no real request leaves the test."""
    provider = OpenAICompatibleProvider(
        api_key="test-key",
        model="test-model",
        base_url=base_url,
        timeout_seconds=5,
    )
    provider._client._client = httpx.AsyncClient(
        transport=httpx.MockTransport(handler),
        base_url=provider._client.base_url,
    )
    return provider


class OpenAICompatibleProviderTest(unittest.TestCase):
    def test_system_prompt_limits_mindmaps_to_explicit_requests(self) -> None:
        self.assertIn("Mermaid mindmap", SYSTEM_PROMPT)
        self.assertIn("普通回答不要默认生成图", SYSTEM_PROMPT)
        self.assertIn("```cards", SYSTEM_PROMPT)
        self.assertIn("```chart", SYSTEM_PROMPT)
        self.assertIn("```timeline", SYSTEM_PROMPT)
        self.assertIn("```choices", SYSTEM_PROMPT)
        self.assertIn('"groups"', SYSTEM_PROMPT)
        self.assertIn("按所选生成", SYSTEM_PROMPT)
        self.assertIn("ask_user", SYSTEM_PROMPT)
        self.assertIn("不要猜测后继续", SYSTEM_PROMPT)

    def test_chat_request_describes_image_capabilities_and_configuration(self) -> None:
        provider = OpenAICompatibleProvider(api_key="test-key", model="grok-4.7")
        arguments = provider._request_arguments(
            ModelRequest(messages=[AgentMessage(role="user", content="你会生成图片吗")])
        )

        system_message = arguments["messages"][0]
        self.assertEqual(system_message["role"], "system")
        self.assertIn("内置对话支持直接生成图片和编辑图片", system_message["content"])
        self.assertIn("需要配置支持对应操作的图片模型", system_message["content"])
        self.assertIn("未获知配置状态时，只说明配置条件", system_message["content"])
        self.assertIn("只有实际收到图片结果后才能声称已经生成或编辑", system_message["content"])

    def test_system_prompt_does_not_name_lane_tools(self) -> None:
        for name in (
            "analyze_resume_against_jd",
            "search_resume_evidence",
            "generate_tailored_resume_content",
            "generate_interview_advice",
        ):
            self.assertNotIn(name, SYSTEM_PROMPT)
        self.assertNotIn("waiting_approval", SYSTEM_PROMPT)

    def test_required_tool_choice_is_forwarded_to_chat_completions(self) -> None:
        provider = OpenAICompatibleProvider(
            api_key="test-key",
            model="test-model",
            base_url="https://gateway.example.test",
        )

        arguments = provider._request_arguments(
            ModelRequest(
                messages=[AgentMessage(role="user", content="查询")],
                tools=[
                    ToolDefinition(
                        name="lookup",
                        description="查询",
                        input_schema={"type": "object"},
                    )
                ],
                tool_choice="required",
            )
        )

        self.assertEqual(arguments["tool_choice"], "required")

    def test_user_message_with_image_urls_uses_multimodal_content_blocks(self) -> None:
        converted = OpenAICompatibleProvider._convert_message(
            AgentMessage(
                role="user",
                content="请读取这张岗位截图",
                payload={"image_urls": ["https://cdn.example.test/job.png?signature=test"]},
            )
        )

        self.assertEqual(converted["role"], "user")
        self.assertEqual(converted["content"][0], {"type": "text", "text": "请读取这张岗位截图"})
        self.assertEqual(
            converted["content"][1],
            {
                "type": "image_url",
                "image_url": {"url": "https://cdn.example.test/job.png?signature=test"},
            },
        )

    def test_list_models_returns_sorted_unique_model_ids(self) -> None:
        provider = OpenAICompatibleProvider(
            api_key="test-key",
            model="test-model",
            base_url="https://models.example.test",
        )
        response = SimpleNamespace(
            data=[
                SimpleNamespace(id="model-b"),
                SimpleNamespace(id="model-a"),
                SimpleNamespace(id="model-b"),
            ]
        )
        with patch.object(
            provider._client.models,
            "list",
            new=AsyncMock(return_value=response),
        ):
            models = asyncio.run(provider.list_models())

        self.assertEqual(models, ["model-a", "model-b"])

    def test_probe_vision_marks_image_rejections_as_unsupported(self) -> None:
        from openai import APIStatusError

        provider = OpenAICompatibleProvider(
            api_key="test-key",
            model="text-only-model",
            base_url="https://models.example.test",
        )
        error = APIStatusError(
            "this model does not support image inputs",
            response=SimpleNamespace(status_code=400, headers={}, request=None),
            body=None,
        )
        error.status_code = 400
        with patch.object(
            provider._client.chat.completions,
            "create",
            new=AsyncMock(side_effect=error),
        ):
            result = asyncio.run(provider.probe_vision())

        self.assertEqual(result["status"], "unsupported")
        self.assertEqual(result["source"], "probe")

    def test_generate_rejects_a_200_response_without_chat_choices(self) -> None:
        provider = OpenAICompatibleProvider(
            api_key="test-key",
            model="test-model",
            base_url="https://gateway.example.test",
        )
        upstream = SimpleNamespace(choices=[], usage=None, id=None, model=None)
        with patch.object(
            provider._client.chat.completions,
            "create",
            new=AsyncMock(return_value=upstream),
        ):
            with self.assertRaises(ModelProviderError) as caught:
                asyncio.run(provider.generate(ModelRequest(messages=[AgentMessage(role="user", content="hi")])))

        self.assertEqual(caught.exception.code, "invalid_provider_response")
        self.assertIn("HTTP 200", str(caught.exception))
        self.assertIn("Chat Completions", str(caught.exception))

    def test_health_check_rejects_a_200_response_without_chat_choices(self) -> None:
        provider = OpenAICompatibleProvider(
            api_key="test-key",
            model="test-model",
            base_url="https://gateway.example.test",
        )
        upstream = SimpleNamespace(choices=[], usage=None, id=None, model=None)
        with patch.object(
            provider._client.chat.completions,
            "create",
            new=AsyncMock(return_value=upstream),
        ):
            with self.assertRaises(ModelProviderError) as caught:
                asyncio.run(provider.check_connection())

        self.assertEqual(caught.exception.code, "invalid_provider_response")

    def test_stream_rejects_a_200_response_without_any_sse_chunks(self) -> None:
        provider = OpenAICompatibleProvider(
            api_key="test-key",
            model="test-model",
            base_url="https://gateway.example.test",
        )

        class EmptyStream:
            def __aiter__(self):
                async def events():
                    if False:
                        yield None

                return events()

            async def close(self):
                return None

        with patch.object(
            provider._client.chat.completions,
            "create",
            new=AsyncMock(return_value=EmptyStream()),
        ):
            async def collect():
                return [event async for event in provider.stream(ModelRequest(messages=[AgentMessage(role="user", content="hi")]))]

            with self.assertRaises(ModelProviderError) as caught:
                asyncio.run(collect())

        self.assertEqual(caught.exception.code, "invalid_provider_response")

    def test_internal_stage_requests_omit_chat_system_prompt_and_persona(self) -> None:
        openai_provider = OpenAICompatibleProvider(api_key="test-key", model="test-model")
        responses_provider = OpenAIResponsesProvider(api_key="test-key", model="gpt-5")
        user_request = ModelRequest(messages=[AgentMessage(role="user", content="请分类")])
        explicit_flag_request = ModelRequest(
            messages=[AgentMessage(role="user", content="请分类")],
            include_chat_system_prompt=False,
        )
        with_stage_system = ModelRequest(
            messages=[
                AgentMessage(role="system", content="阶段提示词"),
                AgentMessage(role="user", content="请规划"),
            ]
        )

        # 正常聊天请求应保留完整 SYSTEM_PROMPT 与人设偏好。
        with model_call_scope(None, stage="execute"):
            chat_openai = openai_provider._request_arguments(user_request)
            chat_responses = responses_provider._request_arguments(user_request)
        self.assertEqual(chat_openai["messages"][0]["role"], "system")
        self.assertIn(SYSTEM_PROMPT, chat_openai["messages"][0]["content"])
        self.assertIn("用户可配置的人设偏好", chat_openai["messages"][0]["content"])
        self.assertIn(SYSTEM_PROMPT, chat_responses["instructions"])
        self.assertIn("用户可配置的人设偏好", chat_responses["instructions"])

        # 显式标记 include_chat_system_prompt=False 时不拼入长聊天提示词。
        flag_openai = openai_provider._request_arguments(explicit_flag_request)
        flag_responses = responses_provider._request_arguments(explicit_flag_request)
        self.assertEqual(flag_openai["messages"], [{"role": "user", "content": "请分类"}])
        self.assertNotIn("instructions", flag_responses)

        # classify / plan 调用作用域下同样省略长聊天提示词，仅保留显式请求中的 system 消息。
        for stage in ("classify", "plan"):
            with model_call_scope(None, stage=stage):
                stage_openai = openai_provider._request_arguments(user_request)
                stage_responses = responses_provider._request_arguments(user_request)
                stage_responses_with_sys = responses_provider._request_arguments(with_stage_system)
            self.assertEqual(stage_openai["messages"], [{"role": "user", "content": "请分类"}])
            self.assertNotIn("instructions", stage_responses)
            self.assertEqual(stage_responses_with_sys["instructions"], "阶段提示词")


class ListModelsUpstreamTest(unittest.TestCase):
    """Every upstream shape must end up as a classified ModelProviderError."""

    def list_models(self, handler, base_url: str = "https://gateway.example.test") -> list[str]:
        provider = build_provider_with_upstream(handler, base_url)
        return asyncio.run(provider.list_models())

    def expect_error(self, handler, base_url: str = "https://gateway.example.test") -> ModelProviderError:
        with self.assertRaises(ModelProviderError) as caught:
            self.list_models(handler, base_url)
        return caught.exception

    def test_base_url_without_v1_is_used_as_the_exact_api_root(self) -> None:
        requested: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            requested.append(str(request.url))
            return httpx.Response(
                200,
                json={"object": "list", "data": [{"id": "gpt-5.5"}, {"id": "gpt-4.1"}]},
            )

        models = self.list_models(handler, "https://gateway.example.test")

        self.assertEqual(requested, ["https://gateway.example.test/models"])
        self.assertEqual(models, ["gpt-4.1", "gpt-5.5"])

    def test_base_url_with_v1_keeps_the_explicit_version_path(self) -> None:
        requested: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            requested.append(str(request.url))
            return httpx.Response(200, json={"object": "list", "data": []})

        self.list_models(handler, "https://gateway.example.test/v1/")

        self.assertEqual(requested, ["https://gateway.example.test/v1/models"])

    def test_custom_api_prefix_is_not_rewritten(self) -> None:
        requested: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            requested.append(str(request.url))
            return httpx.Response(200, json={"object": "list", "data": []})

        self.list_models(handler, "https://gateway.example.test/openai/")

        self.assertEqual(requested, ["https://gateway.example.test/openai/models"])

    def test_html_catalog_response_explains_the_base_url_instead_of_crashing(self) -> None:
        def handler(_request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                200,
                text="<html><body>packy gateway</body></html>",
                headers={"content-type": "text/html"},
            )

        error = self.expect_error(handler)

        self.assertEqual(error.code, "invalid_model_catalog")
        self.assertIn("https://gateway.example.test/models", str(error))
        self.assertIn("Base URL", str(error))
        self.assertFalse(error.retryable)

    def test_json_catalog_without_data_reads_as_an_empty_catalog(self) -> None:
        models = self.list_models(
            lambda _request: httpx.Response(200, json={"object": "list"})
        )

        self.assertEqual(models, [])

    def test_unparsable_catalog_body_explains_the_base_url(self) -> None:
        error = self.expect_error(
            lambda _request: httpx.Response(
                200, text="", headers={"content-type": "application/json"}
            )
        )

        self.assertEqual(error.code, "invalid_model_catalog")

    def test_not_found_catalog_reports_the_upstream_status(self) -> None:
        error = self.expect_error(
            lambda _request: httpx.Response(
                404, text="<html>404</html>", headers={"content-type": "text/html"}
            )
        )

        self.assertEqual(error.code, "route_not_found")
        self.assertIn("Chat Completions", str(error))
        self.assertFalse(error.retryable)

    def test_account_pool_exhaustion_is_classified_without_protocol_fallback(self) -> None:
        error = self.expect_error(
            lambda _request: httpx.Response(
                503,
                json={"error": {"message": "All available accounts exhausted"}},
            )
        )

        self.assertEqual(error.code, "account_pool_exhausted")
        self.assertTrue(error.retryable)
        self.assertIn("上游账户", str(error))

    def test_unsupported_model_is_distinct_from_a_missing_route(self) -> None:
        error = self.expect_error(
            lambda _request: httpx.Response(
                404,
                json={"error": {"message": "model is not supported by any configured account"}},
            )
        )

        self.assertEqual(error.code, "model_unavailable")
        self.assertFalse(error.retryable)

    def test_bad_request_includes_the_upstream_reason(self) -> None:
        error = self.expect_error(
            lambda _request: httpx.Response(
                400,
                json={"error": {"message": "model claude-sonnet-5 does not exist"}},
            )
        )

        self.assertEqual(error.code, "provider_error")
        self.assertIn("400", str(error))
        self.assertIn("does not exist", str(error))

    def test_html_error_body_is_not_shown_to_the_user(self) -> None:
        error = self.expect_error(
            lambda _request: httpx.Response(400, text="<html><body>Bad Gateway</body></html>")
        )

        self.assertEqual(error.code, "provider_error")
        self.assertIn("400", str(error))
        self.assertNotIn("<html", str(error))

    def test_unauthorized_catalog_reports_an_invalid_key(self) -> None:
        error = self.expect_error(
            lambda _request: httpx.Response(401, json={"error": {"message": "bad key"}})
        )

        self.assertEqual(error.code, "authentication_failed")
        self.assertIn("API Key", str(error))

    def test_upstream_timeout_stays_retryable(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            raise httpx.ReadTimeout("too slow", request=request)

        error = self.expect_error(handler)

        self.assertEqual(error.code, "request_timeout")
        self.assertTrue(error.retryable)

    def test_unreachable_upstream_reports_a_connection_problem(self) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("no route", request=request)

        error = self.expect_error(handler)

        self.assertEqual(error.code, "service_unavailable")
        self.assertTrue(error.retryable)


if __name__ == "__main__":
    unittest.main()

"""Isolated browser-test server with the real API, SQLite and Agent runtime.

Model generation and public feeds are replaced; no external requests are made.
"""
from __future__ import annotations

import asyncio
import base64
import json
import os
import sys
import tempfile
from email import policy
from email.parser import BytesParser
from io import BytesIO
from pathlib import Path


def _image_provider_response(request):
    """Return synthetic images and review results at the outbound HTTP boundary."""
    import httpx
    from PIL import Image

    assert request.url.host == "image-skill.example.test", request.url
    body = request.content
    path = request.url.path
    if path == "/v1/chat/completions":
        payload = json.loads(body)
        assert payload["model"] == "gpt-4o"
        assert any("实际图片像素" in message["content"] for message in payload["messages"] if message["role"] == "system")
        parts = payload["messages"][-1]["content"]
        requirements = json.loads(parts[0]["text"])
        prompt = requirements["requirements"]
        expected_widths = [48]
        if "参考这张图" in prompt:
            expected_widths = [56, 32]
        elif "把背景换成蓝色" in prompt:
            expected_widths = [64, 56]
        images = [Image.open(BytesIO(base64.b64decode(part["image_url"]["url"].split(",", 1)[1])))
                  for part in parts[1:]]
        assert [image.width for image in images] == expected_widths
        for image in images:
            image.verify()
        assert requirements["result_image_count"] == 1
        assert requirements["last_image_is_original"] == (len(expected_widths) == 2)
        checks = {criterion: {"status": "pass", "evidence": f"已核对 {expected_widths[0]} 像素宽的测试图"}
                  for criterion in ("subject", "composition", "text")}
        return httpx.Response(200, json={"id": "e2e-review", "object": "chat.completion", "created": 1,
            "model": "gpt-4o", "choices": [{"index": 0, "finish_reason": "stop", "message": {
                "role": "assistant", "content": json.dumps({"images": [{"image": 1, **checks}]})}}]})

    if path == "/v1/images/generations":
        payload = json.loads(body)
        assert payload["model"] == "gpt-image-1" and payload["n"] == 1
        assert "画一张夏日海报" in payload["prompt"] or "冷灰无缝背景" in payload["prompt"]
        width, color = 48, "yellow"
    elif path == "/v1/images/edits":
        content_type = request.headers["content-type"].encode("ascii")
        message = BytesParser(policy=policy.default).parsebytes(b"Content-Type: " + content_type + b"\r\n\r\n" + body)
        fields = {part.get_param("name", header="content-disposition"): part.get_payload(decode=True)
                  for part in message.iter_parts()}
        assert fields["model"] == b"gpt-image-1" and fields["n"] == b"1"
        with Image.open(BytesIO(fields["image"])) as source:
            prompt = fields["prompt"].decode()
            if "参考这张图" in prompt:
                assert "Use the attached image only as a visual reference" in prompt
                assert source.width == 32 and source.getpixel((0, 0))[:3] == (255, 0, 0)
                width, color = 56, "green"
            else:
                assert "把背景换成蓝色" in prompt and "修改指定原图" in prompt
                assert source.width == 56 and source.getpixel((0, 0))[:3] == (0, 128, 0)
                width, color = 64, "blue"
    else:
        raise AssertionError(f"Unexpected model request: {request.method} {path}")
    output = BytesIO()
    Image.new("RGB", (width, 32), color).save(output, format="PNG")
    return httpx.Response(200, json={"created": 1, "data": [{"b64_json": base64.b64encode(output.getvalue()).decode()}]})


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="tuantuan-e2e-") as data_dir:
        os.environ.update({
            "TUANTUAN_DATA_DIR": data_dir, "MODEL_PROTOCOL": "ollama",
            "MODEL_NAME": "e2e-local-model", "EMBEDDING_BACKEND": "hash",
            "OPENAI_API_KEY": "", "ATTACHMENT_STORAGE": "local", "ATTACHMENT_VISION_ENABLED": "true",
            "TUANTUAN_SECRET_BACKEND": "memory", "TUANTUAN_MODEL_BACKEND": "native",
            "WEB_RESEARCH_ENABLED": "false", "BIND_HOST": "127.0.0.1",
        })
        sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
        from app.main import app
        from app.agent.bootstrap import _build_tool_registry
        from app.agent.runtime import AgentRuntime
        from app.agent.run_store import AgentRunStore
        from app.config import get_settings
        from app.domain import ModelResponse, ToolCall
        from app.models import ModelProviderRegistry, openai_compatible
        from app.chat import execution
        from app.feeds import sources as feed_sources
        import httpx
        import uvicorn
        from openai import AsyncOpenAI
        from starlette.responses import JSONResponse
        from starlette.routing import Route

        review_started = False

        async def image_review_started(request):
            return JSONResponse(review_started)

        # 测试探针要在前端的根路径静态挂载之前匹配。
        app.router.routes.insert(0, Route('/__e2e/image-review-started', image_review_started))

        async def image_provider_response(request):
            nonlocal review_started
            if not review_started and request.url.path == '/v1/chat/completions' and '断线恢复'.encode() in request.content:
                review_started = True
                await asyncio.Future()
            return _image_provider_response(request)

        def test_openai_client(**kwargs):
            with_transport = httpx.AsyncClient(transport=httpx.MockTransport(image_provider_response))
            return AsyncOpenAI(**{**kwargs, "http_client": with_transport})

        openai_compatible.AsyncOpenAI = test_openai_client

        class LocalTestModel:
            name = "e2e"

            async def generate(self, request):
                system = request.messages[0].content
                if system.startswith("对照用户目标和编号完成条件"):
                    review = json.loads(request.messages[-1].content)
                    evidence = [card for observation in review["observations"] for card in observation["evidence"]]
                    if not evidence:
                        return ModelResponse(content='{"action":"partial","gap":"没有可引用的资料"}')
                    card = evidence[0]
                    return ModelResponse(content=json.dumps({"action": "deliver", "support": [
                        {"criterion": int(criterion), "source_id": card["source_id"], "quote": card["excerpt"]}
                        for criterion in review["criteria"]
                    ]}))
                if system.startswith("独立核对最终回答"):
                    return ModelResponse(content='{"verified":true}')
                finalizing = any(message.payload.get("execution_finalization") for message in request.messages)
                if not request.tools and not finalizing:
                    prompt = request.messages[-1].content
                    if prompt.startswith("分析用户当前要完成的任务"):
                        # 语义分类：没有生图指令的画面描述被识别为图片请求，授权仍由用户另行给出。
                        return ModelResponse(content=json.dumps({
                            "kind": "conversation", "sources": [], "needs_planning": False,
                            "image_request": "generate" if "冷灰无缝背景" in prompt else "none"}))
                    if '"kind"' in prompt and "判断" in prompt:
                        return ModelResponse(content='{"kind":"conversation"}')
                    tools = []
                    if "get_library_context" in prompt:
                        tools.append("get_library_context")
                    if "read_library_source" in prompt:
                        tools.append("read_library_source")
                    if not tools:
                        tools = ["get_library_context"]
                    if "propose_library_knowledge" in prompt:
                        tools.append("propose_library_knowledge")
                    return ModelResponse(content=json.dumps({"goal": "处理阅读资料", "steps": [
                        {"id": f"step-{i}", "title": name, "tool_name": name}
                        for i, name in enumerate(tools)
                    ]}))
                executed = {message.tool_call_id for message in request.messages if message.role == "tool"}
                available = {tool.name for tool in request.tools}
                targets = [
                    target
                    for message in request.messages
                    if message.role == "user"
                    for target in message.payload.get("document_targets", [])
                ]
                calls = []
                if "get_library_context" in available and "e2e-read" not in executed:
                    calls.append(ToolCall(id="e2e-read", name="get_library_context"))
                if targets and "read_library_source" in available and "e2e-read-doc" not in executed:
                    calls.append(ToolCall(id="e2e-read-doc", name="read_library_source", arguments=targets[-1]))
                if calls:
                    return ModelResponse(tool_calls=calls)
                if "propose_library_knowledge" in available and "e2e-write" not in executed:
                    return ModelResponse(tool_calls=[ToolCall(
                        id="e2e-write", name="propose_library_knowledge",
                        arguments={"statements": ["每周整理一次阅读笔记"]},
                    )])
                documents = []
                for message in request.messages:
                    if message.role == "tool":
                        context = message.payload
                        for card in context.get("evidence", []):
                            documents.append(
                                f"{card['excerpt']} [[cite:{card['citation_id']}]]"
                            )
                if "e2e-write" in executed:
                    return ModelResponse(content="知识已提交，等待你确认。")
                return ModelResponse(content="已根据资料库完成：" + "\n".join(documents))

        def test_runtime(profile_id=None, *, selection=None, user_content=None, has_image_input=False, allow_chatgpt_subscription=False):
            """Mirror get_agent_runtime's signature: e2e always uses the local test model."""
            models = ModelProviderRegistry()
            models.register("e2e", LocalTestModel())
            return AgentRuntime(
                models=models, tools=_build_tool_registry(get_settings()),
                model_provider="e2e", platform_name="local", max_tool_rounds=5,
                run_store=AgentRunStore(),
            )

        execution.get_agent_runtime = test_runtime
        feed_sources.fetch_source = lambda source: []
        uvicorn.run(app, host="127.0.0.1", port=4184, log_level="warning")


if __name__ == "__main__":
    main()

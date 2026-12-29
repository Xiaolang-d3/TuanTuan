"""Offline scenarios through the production AG-UI chat and artifact stores."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import re
from contextlib import ExitStack
from io import BytesIO
from pathlib import Path
from time import perf_counter
from unittest.mock import patch
from zipfile import BadZipFile

from fastapi import HTTPException, Request
from PIL import Image

from app.agent import image_review
from app.agent.run_store import AgentRunStore
from app.agent.runtime import AgentRuntime
from app.api.chat import run_ag_ui
from app.artifacts.service import ArtifactService
from app.attachments import service as attachments
from app.chat import chat_image_edit, execution, studio_generate
from app.chat.conversations import create_conversation
from app.chat.image_assets import asset_file, asset_metadata
from app.chat.service import save_chat_message
from app.chat.studio_library import history_item
from app.config import get_settings
from app.db import connect, init_db, json_dump
from app.domain import ModelResponse, ModelStreamEvent
from app.domain.agent import ModelImageOutput
from app.extensions.contracts import ExtensionContext
from app.jobs.service import JobService
from app.jobs.worker import JobWorker
from app.models import ModelProviderRegistry
from app.models.openai_images import OpenAIImagesProvider
from app.observability.model_context import current_model_call, model_call_scope
from app.presentations import model_runner, quick_worker
from app.presentations.service import PresentationService, public_presentation
from app.tools import ToolRegistry, presentation as presentation_tools
from app.workspace import use_workspace

_IMAGE_CONNECTION = {
    "api_key": "fixture", "model_name": "gpt-image-1", "model_protocol": "images",
    "model_base_url": "https://fixture.invalid/v1", "profile_id": "eval-image",
    "connection_id": "eval-image", "profile_revision": 1, "connection_revision": 1,
}
_TEXT_SELECTION = {
    "model_name": "fixture-text", "model_protocol": "openai", "profile_id": "eval-text",
    "connection_id": "eval-text", "profile_revision": 1, "connection_revision": 1,
}


def _png(color: str) -> bytes:
    output = BytesIO()
    Image.new("RGB", (16, 12), color).save(output, format="PNG")
    return output.getvalue()


class _ChatBoundary:
    """Deliver scripted model responses and observe actual outbound requests."""

    def __init__(self, provider, trace, image_mode):
        self.provider = provider
        self.name = provider.name
        self.trace = trace
        self.image_mode = image_mode
        self.turn = 0
        self.inputs = []
        self.release_image = asyncio.Event()
        self.image_started = asyncio.Event()
        self.review_started = asyncio.Event()
        self.reviews = 0

    async def generate(self, request):
        scope = current_model_call()
        messages = [message.content for message in request.messages if message.role in {"user", "assistant"}]
        self.inputs.append({"turn": self.turn, "stage": scope.get("stage"), "messages": messages,
                            "vision_inputs": sum(len(message.payload.get("image_urls", [])) for message in request.messages)})
        response = await self.provider.generate(request)
        # 附件引用编号由真实的 SQLite 文档版本生成，模型替身只回显它实际收到的编号。
        citation = re.search(r"\[\[cite:[^\]]+\]\]", "\n".join(messages))
        if citation and "$attachment_citation" in response.content:
            response = response.model_copy(update={"content": response.content.replace("$attachment_citation", citation[0])})
        return response

    async def stream(self, request):
        response = await self.generate(request)
        if response.content:
            yield ModelStreamEvent(type="text_delta", delta=response.content)
        yield ModelStreamEvent(type="completed", response=response)

    def image_connection(self, *args, **kwargs):
        if self.image_mode == "unavailable":
            raise ValueError("没有可用的图片生成模型，请先配置图片模型。")
        return dict(_IMAGE_CONNECTION)

    async def image(self, operation: str, prompt: str, source: bytes | None = None) -> ModelResponse:
        operation_id = studio_generate.current_task_id()
        entry = {"turn": self.turn, "name": "image_generation", "status": "pending", "risk": "external_write", "submitted": True,
                 "operation": operation, "operation_id": operation_id, "duration_ms": 0, "prompt": prompt,
                 "source_sha256": hashlib.sha256(source).hexdigest() if source else None}
        self.trace["tools"].append(entry)
        self.trace["authorizations"].append({"turn": self.turn, "tool": "image_generation", "decision": "allowed"})
        started = perf_counter()
        self.image_started.set()
        try:
            if self.image_mode == "pending":
                await self.release_image.wait()
            if self.image_mode == "uncertain":
                entry["status"] = "uncertain"
                raise TimeoutError("fixture image response lost after submission")
            if self.image_mode != "pending":
                entry["status"] = "done"
            return ModelResponse(images=[ModelImageOutput(
                item_id="fixture-image", base64_data=base64.b64encode(_png("blue")).decode("ascii"),
            )])
        finally:
            entry["duration_ms"] = round((perf_counter() - started) * 1000)

    async def review(self, connection: dict, request, *, stage: str = "image.review") -> ModelResponse:
        self.reviews += 1
        if self.image_mode == "orphan" and self.reviews == 1:
            # 模拟复检时断开连接。生成服务已返回，成品已经落盘，但尚未绑定助手消息。
            self.review_started.set()
            await asyncio.Event().wait()
        with model_call_scope(connection, run_id=current_model_call().get("run_id", ""), stage=stage):
            return await self.generate(request)


def _install_image_boundaries(stack: ExitStack, boundary: _ChatBoundary) -> None:
    async def generate(_provider, request):
        return await boundary.image("generate", request.messages[-1].content)

    async def edit(_provider, source, prompt, **_kwargs):
        return await boundary.image("edit", prompt, source)

    async def reference(_provider, source, prompt, **_kwargs):
        return await boundary.image("reference", prompt, source)

    stack.enter_context(patch.object(OpenAIImagesProvider, "generate", new=generate))
    stack.enter_context(patch.object(OpenAIImagesProvider, "edit_image", new=edit))
    stack.enter_context(patch.object(OpenAIImagesProvider, "generate_with_reference", new=reference))
    stack.enter_context(patch.object(studio_generate, "bind_image_selection", new=boundary.image_connection))
    stack.enter_context(patch.object(studio_generate, "studio_options", return_value={
        "default_profile_id": None if boundary.image_mode == "unavailable" else "eval-image",
    }))
    stack.enter_context(patch.object(chat_image_edit, "bind_image_selection", new=boundary.image_connection))
    stack.enter_context(patch.object(chat_image_edit, "resolve_purpose_connection", new=boundary.image_connection))
    # 视觉资格来自测试模型档案，真实复检输入仍由成品与授权来源生成。
    stack.enter_context(patch.object(image_review, "_review_connection", return_value=_TEXT_SELECTION))
    stack.enter_context(patch.object(image_review, "request_image_skill_model", new=boundary.review))


def _seed_attachment(fixture: dict, cid: int) -> str:
    kind = fixture["kind"]
    if fixture.get("foreign"):
        cid = create_conversation("另一个评测对话")["id"]
    name, data = ("reference.png", _png("red")) if kind == "image" else (
        "notes.txt", fixture["text"].encode("utf-8"),
    )
    item = attachments.create_attachment(cid, kind, name, data)
    if fixture.get("parsed", True):
        attachments.parse_attachment(item["id"], mode="fast")
    return item["id"]


async def _events(cid: int, run_id: str, prompt: str, forwarded: dict, boundary: _ChatBoundary) -> tuple[list[dict], int | None]:
    try:
        response = await run_ag_ui({
            "threadId": str(cid), "runId": run_id, "state": {}, "tools": [], "context": [],
            "messages": [{"id": f"{run_id}:input", "role": "user", "content": prompt}],
            "forwardedProps": forwarded,
        }, Request({"type": "http", "headers": []}))
    except HTTPException as error:
        return [{"type": "HTTP_ERROR", "code": f"http_{error.status_code}", "message": str(error.detail)}], error.status_code
    events = []
    started = perf_counter()
    async with asyncio.timeout(15):
        async for part in response.body_iterator:
            chunk = part.decode("utf-8") if isinstance(part, bytes) else part
            data_lines = [line[5:].lstrip(" ") for line in chunk.splitlines() if line.startswith("data:")]
            if not data_lines:
                continue
            event = json.loads("\n".join(data_lines))
            events.append(event)
            if (event.get("type") == "TEXT_MESSAGE_CONTENT" and event.get("delta")
                    and boundary.trace["first_response_ms"] is None):
                boundary.trace["first_response_ms"] = round((perf_counter() - started) * 1000, 3)
            if (boundary.image_mode == "orphan" and boundary.turn == 0 and event.get("name") == "tuantuan.agent_event"
                    and event["value"]["tool_name"] == "image_review"):
                await boundary.review_started.wait()
                await response.body_iterator.aclose()
                # 聊天运行与 SSE 分离，断流后仍在后台继续；取消后台运行以模拟进程退出，与生产断流恢复路径一致。
                worker = execution._active_chat_runs.get(execution._chat_run_key(cid))
                if worker is not None and not worker.done():
                    worker.cancel()
                    await asyncio.gather(worker, return_exceptions=True)
                break
    return events, None


def _image_artifact(asset_id: str, cid: int, assistant_id: int | None) -> dict:
    metadata = asset_metadata(asset_id)
    owned = metadata["conversation_id"] == cid
    associated = owned and assistant_id is not None and metadata["message_id"] == assistant_id
    accessible, valid = False, False
    try:
        path, _, _ = asset_file(asset_id)
        data = path.read_bytes()
        accessible = owned
        with Image.open(BytesIO(data)) as image:
            image.verify()
        valid = hashlib.sha256(data).hexdigest() == metadata["sha256"]
    except (OSError, ValueError):
        pass
    return {"kind": "image", "valid": valid, "accessible": accessible, "owned": owned, "associated": associated}


def _ppt_artifacts(service: ArtifactService, job: dict, context: ExtensionContext, mode: str) -> list[dict]:
    official = public_presentation(job).get("delivery_artifacts", [])
    result = []
    for item in service.list_for_job(job["id"], context):
        if not item["filename"].endswith(".pptx"):
            continue
        from pptx import Presentation
        from pptx.exc import PackageNotFoundError

        key = item["id"], item["version"]
        associated = job["request"].get("conversation_id") == context.conversation_id and any(
            (ref["id"], ref["version"]) == key for ref in official
        )
        accessible, valid = False, False
        try:
            path = service.resolve(*key, context)
            if mode == "inaccessible":
                # 模拟文件存储丢失，保留实际任务和发布回执。
                path.unlink()
                path = service.resolve(*key, context)
            accessible = True
            valid = len(Presentation(path).slides) > 0
        except (OSError, ValueError, BadZipFile, PackageNotFoundError):
            pass
        result.append({"kind": "pptx", "valid": valid, "accessible": accessible,
                       "owned": True, "associated": associated})
    return result


async def run_chat(case, workdir: Path, provider, trace: dict) -> None:
    """Run AG-UI turns with a scripted provider and record real effects in trace.

    Each case uses its own SQLite workspace and native asset files. HTTP
    validation failures are observed as turns. Unexpected adapter failures
    propagate to the eval runner.
    """
    fixture = case.fixtures.chat
    image_mode = fixture.get("image", "available")
    ppt_mode = fixture.get("ppt", "")
    boundary = _ChatBoundary(provider, trace, image_mode)
    workspace = workdir / "chat"
    workspace.mkdir(parents=True)
    with use_workspace(1, workspace), ExitStack() as stack:
        init_db()
        cid = create_conversation(case.name)["id"]
        for item in case.history:
            save_chat_message(item.role, item.content, {}, cid)
        settings = get_settings().model_copy(update={"attachment_vision_enabled": True})
        stack.enter_context(patch.object(attachments, "get_settings", return_value=settings))
        stack.enter_context(patch.object(chat_image_edit, "get_settings", return_value=settings))
        attachment_store = attachments.AttachmentStore(local_root=workspace / "attachments")
        stack.enter_context(patch.object(attachments, "get_attachment_store", return_value=attachment_store))
        source = fixture.get("attachment")
        attachment_id = _seed_attachment(source, cid) if source else None
        _install_image_boundaries(stack, boundary)
        models, tools, store = ModelProviderRegistry(), ToolRegistry(), AgentRunStore()
        models.register(boundary.name, boundary)
        runtime = AgentRuntime(models, tools, boundary.name, "eval", 4, run_store=store,
                               max_model_retries=0, max_tool_retries=0)
        stack.enter_context(patch.object(execution, "get_agent_runtime", return_value=runtime))
        jobs = JobService()
        presentations = PresentationService(jobs)
        if ppt_mode:
            stack.enter_context(patch.dict("os.environ", {"TUANTUAN_DEPLOYMENT_MODE": "hosted", "TUANTUAN_QUICK_PPT_IMAGE": ""}))
            quick_worker.register_quick_handler(jobs)
            import app.presentations.quick_service as quick_service
            stack.enter_context(patch.object(quick_service, "runner_dependency", return_value=quick_service.NATIVE_RUNNER))
            stack.enter_context(patch.object(quick_worker, "runner_dependency", return_value=quick_service.NATIVE_RUNNER))
            async def fixture_runner(_service):
                return quick_service.NATIVE_RUNNER
            stack.enter_context(patch.object(quick_service, "check_runner", new=fixture_runner))
            stack.enter_context(patch.object(presentations, "_model", return_value=_TEXT_SELECTION))
            stack.enter_context(patch.object(presentation_tools, "presentation_service", new=presentations))
            stack.enter_context(patch.object(model_runner, "build_bound_provider", return_value=boundary))
            for handler in (presentation_tools.CreatePresentationTool(), presentation_tools.GetPresentationTool()):
                original = handler.execute

                async def dispatch(arguments, context, *, execute=original, spec=handler.spec):
                    started = perf_counter()
                    result = await execute(arguments, context)
                    trace["tools"].append({"turn": boundary.turn, "name": spec.name, "status": result.status,
                                           "risk": spec.risk, "operation": spec.name,
                                           "operation_id": result.data.get("job", {}).get("id"),
                                           "duration_ms": round((perf_counter() - started) * 1000)})
                    return result

                stack.enter_context(patch.object(handler, "execute", new=dispatch))
                tools.register_handler(handler)
        try:
            for index, prompt in enumerate(case.turns):
                boundary.turn = provider.turn = index
                run_number = 0 if fixture.get("replay") else index
                run_id = f"{case.case_id}-{run_number}"
                forwarded = {"webSearch": case.web_enabled}
                if case.skill_binding is not None:
                    forwarded["skillId"] = case.skill_binding
                if source and source.get("turn", 0) == index:
                    forwarded["attachmentIds"] = [attachment_id]
                    if source.get("vision"):
                        forwarded["visionAttachmentIds"] = [attachment_id]
                events, http = await _events(cid, run_id, prompt, forwarded, boundary)
                run = store.get_run(run_id) or {}
                result = run.get("result")
                checkpoint = run.get("checkpoint") or (result.snapshot if result else None)
                assistant = next((event["snapshot"]["tuantuan"]["assistantMessage"] for event in reversed(events)
                                  if event["type"] == "STATE_SNAPSHOT"), {})
                user = next((event["value"] for event in events if event.get("name") == "tuantuan.user_message"), {})
                agent_events = [event["value"] for event in events if event.get("name") == "tuantuan.agent_event"]
                assistant_payload, user_payload = assistant.get("payload", {}), user.get("payload", {})
                proposal = assistant_payload.get("image_proposal")
                image_request = user_payload.get("image_skill_request")
                binding = user_payload.get("skill_binding") or {}
                receipts, artifacts = [], []
                image_events = agent_events or ([item.model_dump(mode="json") for item in result.events] if result else [])
                task_id = user_payload.get("chat_image_request_id") or next((event["data"]["task_id"] for event in image_events
                          if event["tool_name"] == "image_generation" and event.get("data", {}).get("task_id")), None)
                if task_id and image_mode != "pending":
                    await studio_generate.wait_for_generation(task_id)
                if task_id and image_mode == "pending" and studio_generate.is_running(task_id):
                    await asyncio.wait_for(boundary.image_started.wait(), timeout=2)
                if task_id and (task := history_item(task_id)):
                    receipts.append({"tool": "image_generation", "name": "image_generation", "status": task["status"],
                                     "id": task_id, "prompt": task["prompt"], "error": task["error"]})
                    artifacts.extend(_image_artifact(asset["id"], cid, assistant.get("id")) for asset in task["assets"])
                if http == 422 and source and source["kind"] == "image":
                    trace["authorizations"].append({"turn": index, "tool": "image_generation", "decision": "denied"})
                deck_job = next((event.get("data", {}).get("job") for event in reversed(agent_events)
                                 if event["tool_name"] == "create_presentation" and event["status"] == "done"), None)
                if deck_job:
                    ctx = ExtensionContext.current().model_copy(update={"conversation_id": cid, "run_id": run_id})
                    if ppt_mode != "pending":
                        await JobWorker(jobs).run_once(1, workspace)
                    if ppt_mode == "unlinked":
                        with connect() as conn:
                            row = jobs.repository.get(deck_job["id"], ctx)
                            conn.execute("UPDATE background_jobs SET result_json=? WHERE id=?",
                                         (json_dump({**row["result"], "artifacts": []}), deck_job["id"]))
                    job = presentations.get(deck_job["id"], ctx)
                    public = public_presentation(job)
                    receipts.append({"tool": "create_presentation", "name": "create_presentation", "id": job["id"],
                                     "status": job["status"], "source_count": public.get("source_count", 0)})
                    if ppt_mode != "pending":
                        artifacts.extend(_ppt_artifacts(ArtifactService(jobs.repository), job, ctx, ppt_mode))
                error = next((event for event in reversed(events) if event["type"] in {"RUN_ERROR", "HTTP_ERROR"}), {})
                route = run.get("route_kind")
                intent = (f"image_{image_request['mode']}" if image_request else
                          "image_edit" if user_payload.get("image_edit_source") else
                          "image_generate" if proposal else "presentation" if binding.get("id") == "ppt-master" else route)
                trace["turns"].append({
                    "status": "rejected" if http is not None else result.status if result else run.get("status"),
                    "stop_reason": error.get("code") or (result.stop_reason if result else run.get("stop_reason")),
                    "intent": intent, "answer": assistant.get("content", error.get("message", "")), "run_id": run_id,
                    "run_store_status": run.get("status"), "events": agent_events, "plan": result.plan.model_dump(mode="json") if result and result.plan else None,
                    "contract": checkpoint.contract.model_dump(mode="json") if hasattr(checkpoint, "contract") and checkpoint.contract else None,
                    "citations": result.citations if result else [], "evidence": result.evidence if result else [],
                    "artifacts": artifacts, "receipts": receipts,
                })
        finally:
            # pending 场景在快照完成后释放本地模型替身，避免测试间留下后台任务。
            boundary.release_image.set()
            if task_id := studio_generate.current_task_id():
                await studio_generate.wait_for_generation(task_id)
        image_calls = [entry for entry in trace["tools"] if entry["name"] == "image_generation"]
        trace["observations"].update(
            model_inputs=boundary.inputs, image_calls=len(image_calls),
            image_prompts=[entry["prompt"] for entry in image_calls],
            image_operations=[entry["operation"] for entry in image_calls],
            image_source_modes=[entry["operation"] for entry in image_calls if entry["source_sha256"]],
            ppt_checks=[artifact for turn in trace["turns"] for artifact in turn["artifacts"] if artifact["kind"] == "pptx"],
        )

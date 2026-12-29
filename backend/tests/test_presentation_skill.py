from __future__ import annotations

import asyncio
from importlib.util import find_spec
from io import BytesIO

import pytest

from app import db
from app.extensions.contracts import ExtensionContext
from app.extensions.repository import ExtensionRepository
from app.extensions.skills import SkillService
from app.presentations.service import PresentationUnavailable
from app.tools import presentation as presentation_tools
from app.tools.base import ToolContext
from app.workspace import use_workspace


@pytest.fixture
def scope(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "default.db")
    with use_workspace(1, tmp_path / "one"):
        db.init_db()
        yield ExtensionContext.current()


def builtin_item(context):
    return next(item for item in SkillService().list(context) if item["id"] == "ppt-master")


class FakeService:
    def __init__(self, *, fail: PresentationUnavailable | None = None):
        self.fail = fail
        self.created: list[tuple] = []
        self.requested: tuple | None = None

    def create(self, request, context, idempotency_key):
        if self.fail is not None:
            raise self.fail
        self.created.append((request, context, idempotency_key))
        return {"id": "a" * 32}

    def get(self, job_id, context):
        self.requested = (job_id, context)
        return {"id": job_id}


def tool_context() -> ToolContext:
    return ToolContext(platform_name="local", agent_run_id="run-1", conversation_id=7)


def test_builtin_ppt_skill_is_seeded_idempotently(scope):
    item = builtin_item(scope)
    assert item["source"] == "builtin"
    assert item["kind"] == "skill"
    assert item["enabled"] is True
    assert item["user_invocable"] is True
    assert item["model_invocable"] is False
    assert item["name"] == "PPT Master"

    db.init_db()
    assert len([entry for entry in SkillService().list(scope) if entry["id"] == "ppt-master"]) == 1


def test_builtin_ppt_skill_keeps_disabled_choice(scope):
    repository = ExtensionRepository()
    repository.set_enabled("ppt-master", False, scope)
    db.init_db()
    item = builtin_item(scope)
    assert item["enabled"] is False
    assert len([entry for entry in ExtensionRepository().list(scope) if entry["id"] == "ppt-master"]) == 1


def test_builtin_rows_sort_after_user_skills(scope):
    repository = ExtensionRepository()
    repository.add("skill", {"name": "周报助手", "description": "汇总每周工作"}, "整理材料", {}, scope)
    assert [entry["id"] for entry in repository.list(scope)][-1] == "ppt-master"


def test_seed_refreshes_changed_content_without_reordering(scope):
    repository = ExtensionRepository()
    repository.seed_builtin("skill", "ppt-master", {"name": "PPT Master", "description": "更新后的说明"}, "新的正文")
    item = repository.get("ppt-master", scope)
    assert item["description"] == "更新后的说明"
    assert item["content"] == "新的正文"


def test_create_presentation_tool_creates_job_for_current_conversation(scope, monkeypatch):
    fake = FakeService()
    monkeypatch.setattr(presentation_tools, "presentation_service", fake)
    monkeypatch.setattr(presentation_tools, "public_presentation", lambda job: job)
    tool = presentation_tools.CreatePresentationTool()

    result = asyncio.run(tool.execute({"topic": "季度产品复盘", "page_count": 6}, tool_context()))

    assert result.ok is True
    assert result.data["job"]["id"] == "a" * 32
    (request, context, key), = fake.created
    assert request.topic == "季度产品复盘"
    assert request.conversation_id == 7
    assert request.options.page_count == 6
    assert context.user_id == scope.user_id
    assert context.conversation_id == 7
    assert len(key) == 64


def test_create_presentation_tool_reports_unavailable(scope, monkeypatch):
    fake = FakeService(fail=PresentationUnavailable("model_unavailable", "请先配置可用且有固定版本的文本模型"))
    monkeypatch.setattr(presentation_tools, "presentation_service", fake)
    tool = presentation_tools.CreatePresentationTool()

    result = asyncio.run(tool.execute({"topic": "季度产品复盘"}, tool_context()))

    assert result.ok is False
    assert result.status == "failed"
    assert result.error is not None and result.error.code == "model_unavailable"
    assert fake.created == []


def test_create_presentation_tool_requires_conversation(scope, monkeypatch):
    monkeypatch.setattr(presentation_tools, "presentation_service", FakeService())
    tool = presentation_tools.CreatePresentationTool()

    result = asyncio.run(tool.execute({"topic": "季度产品复盘"}, ToolContext(platform_name="local")))

    assert result.ok is False
    assert result.error is not None and result.error.code == "presentation_context_missing"


def test_get_presentation_tool_reads_bound_context(scope, monkeypatch):
    fake = FakeService()
    monkeypatch.setattr(presentation_tools, "presentation_service", fake)
    monkeypatch.setattr(presentation_tools, "public_presentation", lambda job: job)
    tool = presentation_tools.GetPresentationTool()

    result = asyncio.run(tool.execute({"job_id": "b" * 32}, tool_context()))

    assert result.ok is True
    assert result.data["job"]["id"] == "b" * 32
    job_id, context = fake.requested
    assert job_id == "b" * 32
    assert context.conversation_id == 7


@pytest.mark.parametrize("kind", ["ppt.generate", "ppt.quick_generate"])
def test_get_presentation_tool_enforces_conversation_access(scope, kind):
    repository = presentation_tools.presentation_service.jobs.repository
    request = {"topic": "同一工作区的演示", "sources": [], "conversation_id": 7}
    job = repository.enqueue(kind, request, {"model_selection": {}}, scope, "tool-job")
    tool = presentation_tools.GetPresentationTool()
    arguments = {"job_id": job["id"]}
    allowed = asyncio.run(tool.execute(arguments, tool_context()))
    denied = asyncio.run(tool.execute(arguments, ToolContext(platform_name="local", conversation_id=8)))
    missing = asyncio.run(tool.execute({"job_id": "b" * 32}, tool_context()))
    assert allowed.ok and allowed.data["job"]["id"] == job["id"]
    assert not denied.ok and denied.error.code == missing.error.code == "presentation_not_found"
    assert not denied.data


def test_bootstrap_registers_presentation_tool_surface(scope):
    from app.agent.bootstrap import _build_tool_registry

    registry = _build_tool_registry(object())
    assert "create_presentation" in registry.names()
    assert "get_presentation" in registry.names()
    assert registry.spec("create_presentation").risk == "local_pending_write"
    assert registry.spec("get_presentation").risk == "read_only"


def test_presentation_tools_are_visible_only_for_ppt_skill_binding(scope):
    from app.agent.runtime import AgentRuntime
    from app.models import ModelProviderRegistry
    from app.tools.base import ToolRegistry

    tools = ToolRegistry()
    tools.register_handler(presentation_tools.CreatePresentationTool())
    tools.register_handler(presentation_tools.GetPresentationTool())
    runtime = AgentRuntime(
        models=ModelProviderRegistry(),
        tools=tools,
        model_provider="test",
        platform_name="test",
        max_tool_rounds=1,
    )

    assert runtime._interrupt_tools() == frozenset()

    token = runtime._skill_context.set({"id": "ppt-master"})
    try:
        assert runtime._interrupt_tools() == frozenset({"create_presentation", "get_presentation"})
    finally:
        runtime._skill_context.reset(token)

    token = runtime._skill_context.set({"id": "another-skill"})
    try:
        assert runtime._interrupt_tools() == frozenset()
    finally:
        runtime._skill_context.reset(token)


def test_ppt_skill_bypasses_route_planning(scope):
    from app.agent.capability_resolver import TaskRoute
    from app.agent.runtime import AgentRuntime
    from app.models import ModelProviderRegistry
    from app.tools.base import ToolRegistry

    runtime = AgentRuntime(
        models=ModelProviderRegistry(),
        tools=ToolRegistry(),
        model_provider="test",
        platform_name="test",
        max_tool_rounds=1,
    )
    route = TaskRoute(
        kind="content_creation",
        needs_plan=True,
        allowed_tools=("get_library_context",),
    )

    assert runtime._plan_mode(route, None) in {"static", "llm"}

    token = runtime._skill_context.set({"id": "ppt-master"})
    try:
        assert runtime._plan_mode(route, None) == "none"
    finally:
        runtime._skill_context.reset(token)


@pytest.mark.parametrize("request_text,expected", [
    ("帮我做个PPT，介绍产品规划", True),
    ("请根据附件制作一份季度汇报演示文稿", True),
    ("Create a slide deck about our project", True),
    ("怎么制作 PPT？", False),
    ("制作 PPT 的方法有哪些？", False),
    ("生成一张 PPT 封面图", False),
])
def test_online_chat_selects_presentation_skill_for_creation_only(scope, monkeypatch, request_text, expected):
    from app.chat.contracts import ChatMessageIn
    from app.chat.execution import _resolve_skill_binding
    from app.chat.run_recovery import RunRecovery

    monkeypatch.setenv("TUANTUAN_DEPLOYMENT_MODE", "hosted")
    payload = ChatMessageIn(content=request_text, skill_id=None)
    recovery = RunRecovery(None, None, None, False)
    binding = _resolve_skill_binding(payload, recovery, None, False)
    assert (binding is not None) is expected
    if binding:
        assert binding["id"] == "ppt-master"
        assert binding["auto_selected"] is True


@pytest.mark.parametrize("pages", [None, 5])
def test_online_chat_tool_queues_quick_job_with_current_attachments(scope, monkeypatch, pages):
    from app.chat.conversations import create_conversation
    from app.jobs.service import JobService
    from app.presentations import quick_worker
    from app.presentations.service import PresentationService

    monkeypatch.setenv("TUANTUAN_DEPLOYMENT_MODE", "hosted")
    monkeypatch.delenv("TUANTUAN_QUICK_PPT_IMAGE", raising=False)
    monkeypatch.setattr(presentation_tools.quick_service, "find_spec", lambda name: object())
    jobs = JobService()
    quick_worker.register_quick_handler(jobs)
    service = PresentationService(jobs)
    monkeypatch.setattr(presentation_tools, "presentation_service", service)
    monkeypatch.setattr(service, "_model", lambda profile: {"model_name": "test"})
    monkeypatch.setattr(presentation_tools.quick_service, "resolve_sources", lambda conversation_id, refs, topic: (
        [{"id": ref["id"], "revision": "revision-1"} for ref in refs], [],
    ))
    conversation = create_conversation("产品汇报")
    context = tool_context().model_copy(update={"conversation_id": conversation["id"], "document_attachment_ids": ("source",)})
    from app.tools.base import ToolRegistry

    arguments = {"topic": "季度产品复盘", **({"page_count": pages} if pages else {})}
    tool = presentation_tools.CreatePresentationTool()
    registry = ToolRegistry()
    registry.register_handler(tool)
    normalized = registry.validate_arguments("create_presentation", arguments)
    result = asyncio.run(tool.execute(normalized, context))
    replay = asyncio.run(tool.execute(normalized, context))
    assert result.ok, result.message
    assert result.data["job"]["kind"] == "ppt.quick_generate"
    assert replay.data["job"]["id"] == result.data["job"]["id"]
    [job] = jobs.repository.list(scope)
    assert job["request"].get("page_count") == pages
    assert job["request"]["sources"] == [{"id": "source", "revision": "revision-1"}]


@pytest.mark.parametrize('render_file,summary', [
    (False, False), (False, True), (False, 'missing'), (False, 'duplicate'), (False, 'images'),
    pytest.param(True, True, marks=pytest.mark.skipif(
        find_spec('pptx') is None, reason='requires the locked python-pptx renderer')),
    pytest.param(True, False, marks=pytest.mark.skipif(
        find_spec('pptx') is None, reason='requires the locked python-pptx renderer')),
])
def test_online_ag_ui_request_queues_job_visible_to_presentation_card(tmp_path, monkeypatch, render_file, summary):
    from app.agent.runtime import AgentRuntime
    from app.api import presentations
    from app.chat import execution
    from app.domain import ModelResponse, ToolCall
    from app.jobs.service import JobService
    from app.main import app
    from app.models import ModelProviderRegistry
    from app.presentations import quick_worker
    from app.presentations.service import PresentationService
    from app.tools.base import ToolRegistry
    from api_client import register_authenticated_client
    from test_agent_runtime import ScriptedModel

    monkeypatch.setattr(db, "DB_PATH", tmp_path / "accounts.db")
    monkeypatch.setenv("TUANTUAN_DEPLOYMENT_MODE", "hosted")
    monkeypatch.delenv("TUANTUAN_QUICK_PPT_IMAGE", raising=False)
    monkeypatch.setattr(presentation_tools.quick_service, "find_spec", lambda name: object())
    monkeypatch.setattr("app.jobs.worker.JobWorkerManager.start", lambda self: None)
    db.init_db()
    jobs = JobService()
    quick_worker.register_quick_handler(jobs)
    service = PresentationService(jobs)
    monkeypatch.setattr(service, "_model", lambda profile: {"model_name": "test"})
    monkeypatch.setattr(presentation_tools, "presentation_service", service)
    monkeypatch.setattr(presentations, "presentation_service", service)
    models = ModelProviderRegistry()
    topic = '本季度发布了主版本，下季度将进行复查。' if summary else '季度产品复盘'
    submitted = []
    original_create = presentation_tools.quick_service.create

    async def capture(data, *args, **kwargs):
        submitted.append(data)
        return await original_create(data, *args, **kwargs)

    monkeypatch.setattr(presentation_tools.quick_service, 'create', capture)
    model = ScriptedModel([
        ModelResponse(tool_calls=[ToolCall(id="ppt", name="create_presentation", arguments={"topic": topic, "page_count": 5})]),
        *([ModelResponse(content='{"complete":true,"reason":"两份材料均已涵盖"}')] if summary and summary != 'missing' else []),
        *([ModelResponse(tool_calls=[ToolCall(id='again', name='create_presentation', arguments={'topic': '另一份摘要'})])]
          if summary == 'duplicate' else []),
        ModelResponse(content="制作任务已提交。"),
    ])
    models.register("scripted", model)
    tools = ToolRegistry()
    tools.register_handler(presentation_tools.CreatePresentationTool())
    runtime = AgentRuntime(models=models, tools=tools, model_provider="scripted", platform_name="manual", max_tool_rounds=3)
    monkeypatch.setattr(execution, "get_agent_runtime", lambda *args, **kwargs: runtime)

    with register_authenticated_client(app, "ppt-chat@example.com") as client:
        conversation_id = client.post("/conversations", json={"title": "季度汇报"}).json()["id"]
        upload = client.post("/attachments", data={"conversation_id": str(conversation_id), "kind": "document"},
                             files={"file": ("notes.txt", b"The main release shipped this quarter.", "text/plain")})
        assert upload.status_code in {200, 201}, upload.text
        attachment_id = upload.json()["id"]
        assert client.post(f"/attachments/{attachment_id}/parse", data={"mode": "fast"}).status_code == 200
        request = "仅使用上传的资料，帮我制作一份5页PPT，介绍季度产品复盘" if render_file else "帮我制作一份5页PPT，介绍季度产品复盘"
        ids = [attachment_id]
        if summary and summary != 'missing':
            second = client.post('/attachments', data={'conversation_id': str(conversation_id), 'kind': 'document'},
                                 files={'file': ('next.txt', b'Review is planned for next quarter.', 'text/plain')})
            ids.append(second.json()['id'])
            assert client.post(f'/attachments/{ids[-1]}/parse', data={'mode': 'fast'}).status_code == 200
        if summary:
            request = '读这两份附件，只用本地资料写一份摘要，再做成 PPT。'
            if summary == 'images':
                request += '另配两张图。'
        response = client.post("/ag-ui", json={
            "threadId": str(conversation_id), "runId": "ppt-chat-run", "state": {},
            "messages": [{"id": "user-ppt", "role": "user", "content": request}],
            "tools": [], "context": [], "forwardedProps": {"skillId": 'ppt-master' if summary else None, "attachmentIds": ids},
        })
        assert response.status_code == 200
        assert {tool.name for tool in model.requests[0].tools} == {"create_presentation"}
        if summary == 'missing':
            assert not submitted and '未能核对全部任务附件' in response.text
            assert not client.get(f'/presentations?conversation_id={conversation_id}').json()['jobs']
            return
        [job] = client.get(f"/presentations?conversation_id={conversation_id}").json()["jobs"]
        assert job["kind"] == "ppt.quick_generate" and job["status"] == "queued"
        assert job["source_count"] == len(ids)
        if summary:
            assert topic in response.text and [data.topic for data in submitted] == [topic]
            assert len(model.requests) == 3
        assert job["id"] in response.text
        if summary == 'images':
            assert 'RUN_ERROR' in response.text and 'completion_obligations_unmet' in response.text
            assert 'partial_result' in response.text and '未收到 2 张图片' in response.text
            assert '演示文稿任务已提交' in response.text
            return
        assert "RUN_ERROR" not in response.text, response.text[-1800:]
        assert "delivery_pending" in response.text
        if not render_file:
            return

        from app.jobs.worker import JobWorker
        from app.workspace import ensure_workspace
        from pptx import Presentation

        async def generate(model, stage, inputs, selection, *, instructions, retry_attempts):
            assert inputs["page_count"] == 5
            assert "The main release shipped this quarter." in inputs["sources"][0]["text"]
            item = {"label": "交付", "text": "本季度已发布主版本"}
            return {"title": "季度产品复盘", "slides": [
                {"layout": "cover", "title": "季度产品复盘", "takeaway": "回顾交付", "items": []},
                *[{"layout": "points", "title": title, "takeaway": "关注实际交付", "items": [item, {"label": "核对", "text": "回看发布记录"}]}
                  for title in ("项目进展", "重点工作", "后续计划")],
                {"layout": "summary", "title": "下一步", "takeaway": "复核优先事项", "items": [item]},
            ]}

        monkeypatch.setattr(quick_worker.PptModelRunner, "generate_stage", generate)
        user_id = client.get("/auth/me").json()["user"]["id"]
        finished = asyncio.run(JobWorker(jobs).run_once(user_id, ensure_workspace(user_id)))
        assert finished["status"] == "succeeded", finished["error"]
        item, = client.get(f"/presentations/{job['id']}").json()["delivery_artifacts"]
        download = client.get(f"/artifacts/{item['id']}/versions/{item['version']}/file")
        assert download.status_code == 200
        deck = Presentation(BytesIO(download.content))
        assert len(deck.slides) == 5
        assert any(shape.has_text_frame and shape.text == "本季度已发布主版本" for shape in deck.slides[1].shapes)

        from app.agent.completion import verify_contract
        from app.domain.agent import AgentMessage, CompletionCriterion, TaskContract
        from app.workspace import use_workspace

        contract = TaskContract(objective=request, criteria=(
            CompletionCriterion(id="pptx", kind="presentation", requirement="可访问的 PPTX 文件"),
        ))
        messages = [AgentMessage(role="tool", tool_call_id="ppt", payload={
            "tool_name": "create_presentation", "status": "done", "job": job,
        }), AgentMessage(role="tool", tool_call_id="check-ppt", payload={
            "tool_name": "get_presentation", "status": "done", "job": {**job, "status": "succeeded"},
        })]
        with use_workspace(user_id, ensure_workspace(user_id)):
            result, = verify_contract(contract, [], messages, {"create_presentation"}, {}, conversation_id=conversation_id)
            assert result.status == "satisfied" and result.method == "artifact_digest"
            assert result.references == (f"{item['id']}:{item['version']}",)
            # 恢复时只有原始排队回执，也应读取同一作业的新状态。
            restored, = verify_contract(contract, [], messages[:1], {'create_presentation'}, {}, conversation_id=conversation_id)
            assert restored == result
            inaccessible, = verify_contract(contract, [], messages, {"create_presentation"}, {}, conversation_id=-1)
            assert inaccessible.status == "unsatisfied" and inaccessible.method == "receipt"

from io import BytesIO
from types import SimpleNamespace

import pytest
from PIL import Image

from app import db
from app.agent.run_store import AgentRunStore
from app.domain import AgentRunResult, AgentStreamEvent, ToolError, ToolEvent
from app.main import app
from api_client import create_authenticated_client


@pytest.fixture
def failed_turn(tmp_path, monkeypatch, request):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "retry.db")
    db.init_db()
    calls = []

    class Runtime:
        async def run_stream(self, content, **kwargs):
            calls.append((content, kwargs))
            if len(calls) == 1:
                yield AgentStreamEvent(type="error", result=AgentRunResult(
                    content="规划失败", provider="test", platform="manual", rounds=0, status="failed",
                    error=ToolError(code="planning_failed", message="规划失败"),
                    events=[ToolEvent(tool_call_id="agent-plan", tool_name="agent_planner", round=0,
                                      status="failed", message="规划失败")],
                ))
                return
            yield AgentStreamEvent(type="completed", result=AgentRunResult(
                content="完成", provider="test", platform="manual", rounds=1,
            ))

    monkeypatch.setattr("app.chat.execution.get_agent_runtime", lambda *args, **kwargs: Runtime())
    client = create_authenticated_client(app)
    cid = client.post("/conversations", json={"title": "重试"}).json()["id"]
    image = BytesIO()
    Image.new("RGB", (1, 1)).save(image, format="PNG")
    ids = []
    files = [("image", ("job.png", image.getvalue(), "image/png"))]
    if getattr(request, "param", "mixed") == "mixed":
        files.insert(0, ("document", ("source.txt", "原始文档".encode(), "text/plain")))
    for kind, file in files:
        uploaded = client.post("/attachments", data={"conversation_id": str(cid), "kind": kind}, files={"file": file})
        ids.append(uploaded.json()["id"])
        assert client.post(f"/attachments/{ids[-1]}/parse").status_code == 200
    monkeypatch.setattr("app.attachments.service.get_settings", lambda: SimpleNamespace(
        attachment_vision_enabled=True, attachment_storage="local"))
    body = {
        "threadId": str(cid), "runId": "first", "state": {}, "tools": [], "context": [],
        "messages": [{"id": "u", "role": "user", "content": "分析文档和图"}],
        "forwardedProps": {"attachmentIds": ids, "visionAttachmentIds": ids[-1:]},
    }
    assert client.post("/ag-ui", json=body).status_code == 200
    body["runId"] = "retry"
    body["forwardedProps"]["retryAssistantMessageId"] = AgentRunStore().get_run("first")["assistant_message_id"]
    yield client, body, calls
    client.close()


@pytest.mark.parametrize("failed_turn", ["image"], indirect=True)
def test_image_retry_checks_current_vision_permission(failed_turn, monkeypatch):
    client, body, calls = failed_turn
    monkeypatch.setattr("app.attachments.service.get_settings", lambda: SimpleNamespace(
        attachment_vision_enabled=False, attachment_storage="local"))
    assert client.post("/ag-ui", json=body).status_code == 422
    assert len(calls) == 1
    assert AgentRunStore().get_run("retry") is None


def test_retry_reuses_bound_message_and_replays_once(failed_turn):
    client, body, calls = failed_turn
    for _ in range(2):
        assert client.post("/ag-ui", json=body).status_code == 200
    messages = client.get("/chat/messages", params={"conversation_id": body["threadId"]}).json()
    assert [item["content"] for item in messages] == ["分析文档和图", "规划失败", "完成"]
    assert AgentRunStore().get_run("retry")["user_message_id"] == messages[0]["id"]
    assert len(calls) == 2
    assert "原始文档" in calls[1][0] == calls[0][0]
    for key in ("history", "document_targets", "image_urls"):
        assert calls[1][1][key] == calls[0][1][key]
    assert calls[1][1]["image_urls"]
    assert client.post("/ag-ui", json={**body, "runId": "duplicate"}).status_code == 409


@pytest.mark.parametrize("case", [
    "other_chat", "changed_content", "revision", "vision", "wrong_attachment", "executed", "validation", "tool", "cutoff",
])
def test_retry_rejects_changed_or_unsafe_inputs(failed_turn, case):
    client, body, calls = failed_turn
    props = body["forwardedProps"]
    if case == "other_chat":
        body["threadId"] = str(client.post("/conversations", json={"title": "其他"}).json()["id"])
    if case == "changed_content":
        body["messages"][0]["content"] = "其他任务"
    if case == "revision":
        with db.connect() as conn:
            conn.execute("UPDATE document_source_state SET current_revision=? WHERE source_key=?",
                         ("a" * 64, props["attachmentIds"][0]))
    if case == "vision":
        props["visionAttachmentIds"] = []
    if case == "wrong_attachment":
        props["attachmentIds"] = props["attachmentIds"][1:]
    if case == "executed":
        with db.connect() as conn:
            conn.execute("UPDATE agent_execution_runs SET result_json=json_set(result_json,'$.rounds',1)")
    if case == "cutoff":
        with db.connect() as conn:
            conn.execute("UPDATE conversations SET context_cutoff_message_id=?", (props["retryAssistantMessageId"],))
    if case == "validation":
        with db.connect() as conn:
            conn.execute("UPDATE agent_execution_runs SET result_json=json_set(result_json,'$.error.code','plan_validation_failed')")
    if case == "tool":
        from app.domain import ToolCall
        from app.tooling import ToolSpec

        with db.connect() as conn:
            conn.execute("UPDATE agent_execution_runs SET status='running'")
        AgentRunStore().prepare_tool_call(
            "first", "write", ToolCall(id="write", name="write", arguments={}),
            ToolSpec(name="write", title="写入", risk="local_pending_write", capabilities=frozenset({"library.write"})),
        )
        with db.connect() as conn:
            conn.execute("UPDATE agent_execution_runs SET status='failed'")
    assert client.post("/ag-ui", json=body).status_code == 409
    assert len(calls) == 1
    assert AgentRunStore().get_run("retry") is None

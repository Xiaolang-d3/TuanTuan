import pytest

from app import db
from app.agent.run_store import AgentRunStore
from app.chat.service import save_chat_message
from app.domain import AgentRunResult, AgentStreamEvent, ToolError, ToolEvent
from app.main import app
from app.models import ModelProviderError
from api_client import create_authenticated_client


@pytest.fixture
def failed_chat(tmp_path, monkeypatch, request):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "context-retry.db")
    db.init_db()
    calls = []
    case = request.param

    class Runtime:
        async def run_stream(self, content, **kwargs):
            calls.append((content, kwargs))
            if len(calls) > 1:
                yield AgentStreamEvent(type="completed", result=AgentRunResult(
                    content="完成", provider="test", platform="manual", rounds=1,
                ))
                return
            if case == "raised":
                raise ModelProviderError("model_context_limit", "模型上下文超限")
            planning = case in {"document", "ordinary"}
            yield AgentStreamEvent(type="error", result=AgentRunResult(
                content="失败", provider="test", platform="manual", rounds=0 if planning else 1, status="failed",
                error=ToolError(code="planning_failed" if case == "ordinary" else "context_window_exceeded", message="失败"),
                events=[ToolEvent(tool_call_id="agent-plan" if planning else "model-round-1",
                                  tool_name="agent_planner" if planning else "model_provider",
                                  round=0 if planning else 1, status="failed", message="失败")],
            ))

    monkeypatch.setattr("app.chat.execution.get_agent_runtime", lambda *args, **kwargs: Runtime())
    client = create_authenticated_client(app)
    cid = client.post("/conversations", json={"title": "上下文重试"}).json()["id"]
    save_chat_message("user", "背景" * 200, conversation_id=cid)
    save_chat_message("assistant", "第一轮", conversation_id=cid)
    save_chat_message("user", "后续", conversation_id=cid)
    save_chat_message("assistant", "第二轮", conversation_id=cid)
    props = {"contextOptions": {"pause_memory": True}}
    if case in {"document", "ordinary"}:
        file = client.post("/attachments", data={"conversation_id": str(cid), "kind": "document"},
                           files={"file": ("doc.txt", b"contents", "text/plain")}).json()
        assert client.post(f"/attachments/{file['id']}/parse").status_code == 200
        props["attachmentIds"] = [file["id"]]
    body = {
        "threadId": str(cid), "runId": "first", "state": {}, "tools": [], "context": [],
        "messages": [{"id": "u", "role": "user", "content": "原问题"}], "forwardedProps": props,
    }
    assert client.post("/ag-ui", json=body).status_code == 200
    props["retryAssistantMessageId"] = AgentRunStore().get_run("first")["assistant_message_id"]
    props["contextOptions"].update(compact=True, retry_compact=True)
    body["runId"] = "compact"
    yield client, body, calls
    client.close()


@pytest.mark.parametrize("failed_chat", ["text", "document", "raised"], indirect=True)
def test_explicit_compact_retry_reuses_user_and_only_changes_history(failed_chat):
    client, body, calls = failed_chat
    path = f"/chat/messages?conversation_id={body['threadId']}"
    original = client.get(path).json()
    assert original[-1]["payload"]["agent"]["error"]["code"] in {"context_window_exceeded", "model_context_limit"}
    for _ in range(2):
        assert client.post("/ag-ui", json=body).status_code == 200
    assert len(calls) == 2
    assert calls[0][0] == calls[1][0]
    assert calls[0][1].get("document_targets") == calls[1][1].get("document_targets")
    assert calls[1][1]["pause_memory"]
    assert len(calls[1][1]["history"][0].content) < len(calls[0][1]["history"][0].content)
    saved = client.get(path).json()
    assert saved[:-1] == original
    assert saved[-1]["content"] == "完成"
    assert client.post("/ag-ui", json={**body, "runId": "duplicate"}).status_code == 409


@pytest.mark.parametrize("failed_chat", ["ordinary"], indirect=True)
def test_normal_retry_does_not_accept_compact_override(failed_chat):
    client, body, calls = failed_chat
    assert client.post("/ag-ui", json=body).status_code == 409
    body["forwardedProps"]["contextOptions"] = {"compact": True}
    assert client.post("/ag-ui", json=body).status_code == 200
    assert calls[1][1]["history"] == calls[0][1]["history"]
    assert calls[1][1]["pause_memory"]

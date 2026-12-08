import asyncio

import pytest
from fastapi import HTTPException

from app import db
from app.agent.run_store import AgentRunStore
from app.agent.runtime import AgentRuntime
from app.agent.snapshots import save_run_snapshot
from app.chat import execution
from app.chat.contracts import ChatMessageIn
from app.chat.conversations import create_conversation, ensure_active_task
from app.chat.service import save_chat_message
from app.domain import AgentMessage, AgentRunResult, AgentRunSnapshot
from app.models import ModelProviderRegistry
from app.search_options import WebSearchOptions
from app.tools import ToolRegistry


@pytest.fixture
def waiting_reply(monkeypatch, tmp_path):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "parent-recovery.sqlite")
    db.init_db()
    conversation_id = create_conversation("恢复确认回复")["id"]
    task_id = ensure_active_task(conversation_id)
    snapshot = AgentRunSnapshot(
        route_kind="conversation", needs_plan=False,
        messages=[AgentMessage(role="user", content="保留原任务")],
    )
    store = AgentRunStore()
    store.start_run("parent", conversation_id=conversation_id, task_id=task_id, user_content="保留原任务")
    store.finish("parent", AgentRunResult(
        content="请确认", provider="test", platform="manual", rounds=1, status="waiting_user", snapshot=snapshot,
    ))
    save_run_snapshot(conversation_id, snapshot)
    return store, conversation_id, task_id, snapshot


def save_interrupted_reply(store, conversation_id, task_id, checkpoint=None):
    options = WebSearchOptions(enabled=False)
    store.start_run("reply", conversation_id=conversation_id, task_id=task_id, user_content="确认执行",
                    web_search_options=options)
    user = save_chat_message("user", "确认执行", {"web_search_options": options.model_dump()},
                             conversation_id, task_id)
    store.bind_messages("reply", user_message_id=user["id"])
    assert store.link_waiting_resume(conversation_id, "reply") == "parent"
    if checkpoint is not None:
        store.checkpoint("reply", checkpoint)
    assert store.interrupt_run("reply")


class RecordingRuntime(AgentRuntime):
    def __init__(self, store):
        super().__init__(ModelProviderRegistry(), ToolRegistry(), "test", "manual", 2, run_store=store)
        self.started = asyncio.Event()
        self.calls = []
        self.pause = False

    async def run(self, user_content, *, resume, web_search_options, **kwargs):
        self.calls.append((user_content, resume, web_search_options.enabled))
        self.started.set()
        if self.pause:
            await asyncio.Event().wait()
        return AgentRunResult(content="已完成", provider="test", platform="manual", rounds=1)


def test_live_precheckpoint_disconnect_resumes_linked_reply(waiting_reply, monkeypatch):
    store, conversation_id, task_id, snapshot = waiting_reply
    runtime = RecordingRuntime(store)
    monkeypatch.setattr(execution, "get_agent_runtime", lambda *args, **kwargs: runtime)
    run_key = execution._chat_run_key(conversation_id)
    original = ChatMessageIn(content="确认执行", conversation_id=conversation_id)
    retry = ChatMessageIn(content="换个话题，不用继续", conversation_id=conversation_id, web_search=True)

    async def exercise():
        runtime.pause = True
        context = execution._prepare_run(original, "reply", False)
        task = asyncio.create_task(execution._execute_run(context, asyncio.Queue(), run_key))
        await asyncio.wait_for(runtime.started.wait(), timeout=5)
        task.cancel()
        await task
        interrupted = store.get_run("reply")
        assert interrupted["status"] == "interrupted"
        assert interrupted["checkpoint"] is None
        assert execution.current_durable_agent_run(conversation_id)["run"]["can_resume"] is True

        # 另一个待回复任务不能替换已提交的父子关联。
        unrelated = AgentRunSnapshot(route_kind="conversation", needs_plan=False,
                                     messages=[AgentMessage(role="user", content="另一轮的任务")])
        store.start_run("other", conversation_id=conversation_id, task_id=task_id, user_content="另一个任务")
        store.finish("other", AgentRunResult(
            content="另一个任务也需要确认", provider="test", platform="manual", rounds=1,
            status="waiting_user", snapshot=unrelated,
        ))
        save_run_snapshot(conversation_id, unrelated)

        runtime.pause = False
        context = execution._prepare_run(retry, "reply", False)
        assert context.routing_content == "确认执行"
        await execution._execute_run(context, asyncio.Queue(), run_key)

    asyncio.run(exercise())

    assert [(content, resume.messages, consent) for content, resume, consent in runtime.calls] == [
        ("确认执行", snapshot.messages, False), ("确认执行", snapshot.messages, False),
    ]
    run = store.get_run("reply")
    assert run["status"] == "completed" and run["parent_run_id"] == "parent"
    assert store.get_run("other")["resumed_by_run_id"] is None
    with db.connect() as connection:
        saved = connection.execute(
            "SELECT content FROM chat_messages WHERE conversation_id = ? AND role = 'user'", (conversation_id,),
        ).fetchall()
    assert [row["content"] for row in saved] == ["确认执行"]


@pytest.mark.parametrize("damage", ["cancelled", "different_conversation", "reverse_link", "checkpoint_mode", "corrupt_child"])
def test_interrupted_reply_with_invalid_linked_checkpoint_fails_closed(waiting_reply, monkeypatch, damage):
    store, conversation_id, task_id, snapshot = waiting_reply
    save_interrupted_reply(store, conversation_id, task_id)
    other_id = create_conversation("另一对话")["id"]
    with db.connect() as connection:
        if damage == "cancelled":
            assert store.request_cancel("parent")
        elif damage == "different_conversation":
            connection.execute("UPDATE agent_execution_runs SET conversation_id = ? WHERE run_id = 'parent'", (other_id,))
        elif damage == "reverse_link":
            connection.execute("UPDATE agent_execution_runs SET resumed_by_run_id = NULL WHERE run_id = 'parent'")
        elif damage == "checkpoint_mode":
            checkpoint = snapshot.model_copy(update={"resume_mode": "checkpoint"})
            connection.execute("UPDATE agent_execution_runs SET checkpoint_json = ? WHERE run_id = 'parent'",
                               (checkpoint.model_dump_json(),))
        elif damage == "corrupt_child":
            connection.execute("UPDATE agent_execution_runs SET checkpoint_json = '{' WHERE run_id = 'reply'")
    monkeypatch.setattr(execution, "get_agent_runtime", lambda *args, **kwargs: pytest.fail("不可分派模型"))

    assert execution.current_durable_agent_run(conversation_id)["run"]["can_resume"] is False
    with pytest.raises(HTTPException, match="原待回复任务不可用") as error:
        execution._prepare_run(ChatMessageIn(content="重连", conversation_id=conversation_id), "reply", False)
    assert error.value.status_code == 409


def test_interrupted_reply_uses_its_own_checkpoint_when_available(waiting_reply, monkeypatch):
    store, conversation_id, task_id, _ = waiting_reply
    child_checkpoint = AgentRunSnapshot(
        route_kind="conversation", resume_mode="checkpoint", needs_plan=False,
        messages=[AgentMessage(role="user", content="子运行已恢复的状态")],
    )
    save_interrupted_reply(store, conversation_id, task_id, child_checkpoint)
    assert store.request_cancel("parent")
    runtime = RecordingRuntime(store)
    monkeypatch.setattr(execution, "get_agent_runtime", lambda *args, **kwargs: runtime)

    assert execution.current_durable_agent_run(conversation_id)["run"]["can_resume"] is True
    context = execution._prepare_run(ChatMessageIn(content="重连", conversation_id=conversation_id), "reply", False)
    asyncio.run(execution._execute_run(context, asyncio.Queue(), execution._chat_run_key(conversation_id)))

    assert len(runtime.calls) == 1
    content, resumed, consent = runtime.calls[0]
    assert content == "确认执行" and not consent
    assert resumed.resume_mode == "checkpoint" and resumed.messages == child_checkpoint.messages

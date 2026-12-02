import asyncio
import threading
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app.api import chat, conversations
from app.chat import studio_generate as studio
from app.chat.contracts import RestoreChatMessagesIn
from app.chat.conversations import create_conversation
from app.db import connect, init_db
from app.workspace import resolve_db_path, use_workspace


@pytest.fixture
def image_turn(tmp_path):
    root = tmp_path / "workspace"
    with use_workspace(1, root):
        init_db()
        cid = create_conversation("图片对话")["id"]
        request_id = str(uuid4())
        with connect() as conn:
            user_id = conn.execute(
                "INSERT INTO chat_messages(conversation_id,role,content) VALUES (?,'user','画图')", (cid,)
            ).lastrowid
            assistant_id = conn.execute(
                "INSERT INTO chat_messages(conversation_id,role,content) VALUES (?,'assistant','')", (cid,)
            ).lastrowid
            conn.execute(
                "INSERT INTO chat_image_proposals(request_id,user_message_id,assistant_message_id,prompt) VALUES (?,?,?,'画图')",
                (request_id, user_id, assistant_id),
            )
        yield root, cid, user_id, assistant_id, request_id


def mutation(kind, cid, user_id):
    if kind == "tail":
        return chat.rewind_chat_messages(user_id, cid)
    if kind == "turn":
        return chat.delete_chat_turn(user_id, cid)
    if kind == "restore":
        return chat.restore_chat_messages(RestoreChatMessagesIn(
            conversation_id=cid, messages=[{"id": user_id, "role": "user", "content": "替换"}],
        ))
    return conversations.conversations_delete(cid)


@pytest.mark.parametrize("kind", ["tail", "turn", "restore", "conversation"])
def test_running_image_blocks_mutation_until_publish(image_turn, kind):
    root, cid, user_id, assistant_id, request_id = image_turn
    image_dir = root / "chat-images"
    image_dir.mkdir()
    image_file = image_dir / "asset.png"
    image_file.write_bytes(b"image")
    with connect() as conn:
        conn.execute("INSERT INTO chat_image_operations(id,conversation_id) VALUES (?,?)", (request_id, cid))
        conn.execute(
            "INSERT INTO chat_image_assets(id,operation_id,conversation_id,provider_item_id,stored_path,metadata_json) "
            "VALUES ('asset',?,?,'item','chat-images/asset.png','{}')", (request_id, cid),
        )
        conn.execute(
            "INSERT INTO image_studio_tasks(id,conversation_id,request_hash,prompt,status) VALUES (?,?,?,'画图','running')",
            (request_id, cid, "hash"),
        )
    assert studio._reserve(resolve_db_path(), request_id, cid)
    try:
        with pytest.raises(HTTPException) as exc:
            mutation(kind, cid, user_id)
        assert exc.value.status_code == 409
        studio._publish(request_id, cid, {"content": "", "assets": [], "output_blocks": []}, "test", assistant_id)
        with connect() as conn:
            assert conn.execute("SELECT message_id FROM chat_image_assets WHERE id='asset'").fetchone()[0] == assistant_id
            assert conn.execute("SELECT status FROM image_studio_tasks WHERE id=?", (request_id,)).fetchone()[0] == "done"
            assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
        assert image_file.exists()
    finally:
        studio.release_edit(request_id)
    mutation(kind, cid, user_id)
    with connect() as conn:
        assert conn.execute("SELECT 1 FROM chat_image_assets WHERE id='asset'").fetchone() is None
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    assert not image_file.exists()
    assert studio.current_task_id() is None


def test_failed_mutation_releases_reservation(image_turn):
    root, cid, user_id, assistant_id, request_id = image_turn
    with pytest.raises(HTTPException) as exc:
        chat.rewind_chat_messages(assistant_id, cid)
    assert exc.value.status_code == 400
    assert studio.current_task_id() is None
    assert studio.try_reserve_edit(request_id, cid)
    studio.release_edit(request_id)


def test_running_other_conversation_blocks_mutation(image_turn):
    root, cid, user_id, assistant_id, request_id = image_turn
    other = create_conversation("其他对话")["id"]
    assert studio.try_reserve_edit(request_id, other)
    try:
        with pytest.raises(HTTPException) as exc:
            mutation("tail", cid, user_id)
        assert exc.value.status_code == 409
    finally:
        studio.release_edit(request_id)


def test_submit_racing_rewind_cannot_start(image_turn, monkeypatch):
    root, cid, user_id, assistant_id, request_id = image_turn
    entered = threading.Event()
    resume = threading.Event()
    original = chat._delete_message_range
    errors = []

    def paused_delete(*args):
        entered.set()
        assert resume.wait(5)
        return original(*args)

    def delete():
        try:
            with use_workspace(1, root):
                chat.rewind_chat_messages(user_id, cid)
        except Exception as exc:
            errors.append(exc)

    monkeypatch.setattr(chat, "_delete_message_range", paused_delete)
    monkeypatch.setattr(studio, "bind_image_selection", lambda *args, **kwargs: {"model_name": "test"})
    monkeypatch.setattr(studio, "connection_image_adapter", lambda connection: SimpleNamespace(size_for_wire=lambda *args: None))
    thread = threading.Thread(target=delete)
    thread.start()
    try:
        assert entered.wait(5)
        with pytest.raises(studio.StudioBusy):
            asyncio.run(studio.submit(studio.GenerateIn(request_id=request_id, prompt="画图"),
                                      source_message_id=assistant_id, conversation_id=cid))
    finally:
        resume.set()
        thread.join(5)
    assert not thread.is_alive() and not errors
    with connect() as conn:
        assert conn.execute("SELECT 1 FROM image_studio_tasks WHERE id=?", (request_id,)).fetchone() is None
        assert conn.execute("SELECT 1 FROM chat_messages WHERE id=?", (assistant_id,)).fetchone() is None
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    assert studio.current_task_id() is None

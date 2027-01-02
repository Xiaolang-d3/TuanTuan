from __future__ import annotations

import base64
import json
import os
import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from app import db
from app.agent.run_store import AgentRunStore
from app.agent.settings import save_agent_settings
import app.chat.execution as main_module
from app.agent.kernels.base import (
    KernelUnavailable,
    resolve_kernel_runtime,
    validate_kernel_selection,
)
from app.agent.kernels.builtin import BuiltinKernelRuntime
from app.chat import studio_generate
from app.chat.conversations import create_conversation
from app.chat.conversations import ensure_active_task
from app.db import connect
from app.domain import AgentRunResult, AgentStreamEvent, ModelResponse
from app.domain.agent import ModelImageOutput
from app.models.openai_images import OpenAIImagesProvider
from app.main import app
from api_client import create_authenticated_client


class FakeAgentRuntime:
    def __init__(self) -> None:
        self.calls: list[dict] = []

    async def run_stream(self, user_content, **kwargs):
        self.calls.append({"user_content": user_content, "kwargs": kwargs})
        yield AgentStreamEvent(type="text_delta", delta="测试回复")
        yield AgentStreamEvent(
            type="completed",
            result=AgentRunResult(content="测试回复", provider="test", platform="manual", rounds=1),
        )


class KernelRoutingTest(unittest.TestCase):
    def setUp(self) -> None:
        self._temp_dir = tempfile.TemporaryDirectory()
        self._original_db_path = db.DB_PATH
        db.DB_PATH = Path(self._temp_dir.name) / "routing.db"
        db.init_db(db.DB_PATH)
        self._previous_dsh = os.environ.pop("TUANTUAN_DSH_ENABLED", None)
        self.client = create_authenticated_client(app)
        self._original_get_runtime = main_module.get_agent_runtime

    def tearDown(self) -> None:
        main_module.get_agent_runtime = self._original_get_runtime
        if self._previous_dsh is not None:
            os.environ["TUANTUAN_DSH_ENABLED"] = self._previous_dsh
        self.client.close()
        db.DB_PATH = self._original_db_path
        self._temp_dir.cleanup()

    def with_runtime(self, runtime, action):
        main_module.get_agent_runtime = lambda *args, **kwargs: runtime
        try:
            return action()
        finally:
            main_module.get_agent_runtime = self._original_get_runtime

    def run_ag_ui(self, conversation_id: int, content: str, run_id: str) -> list[dict]:
        with self.client.stream("POST", "/ag-ui", json={
            "threadId": str(conversation_id), "runId": run_id, "state": {},
            "messages": [{"id": f"user-{run_id}", "role": "user", "content": content}],
            "tools": [], "context": [], "forwardedProps": {},
        }) as response:
            return response.status_code, [
                json.loads(line.removeprefix("data: ")) for line in response.iter_lines() if line.startswith("data: ")
            ]

    def enable_dsh(self) -> None:
        os.environ["TUANTUAN_DSH_ENABLED"] = "1"
        with db.connect() as conn:
            conn.execute(
                """
                INSERT INTO model_connections (id, name, base_url, effective_base_url, protocol, data_boundary)
                VALUES ('deepseek-1', 'DeepSeek', 'https://api.deepseek.com', 'https://api.deepseek.com', 'auto', 'deepseek-1')
                """
            )
            conn.execute(
                """
                INSERT INTO model_profiles (id, connection_id, model_name, name)
                VALUES ('deepseek-profile', 'deepseek-1', 'deepseek-chat', 'DeepSeek Chat')
                """
            )

    def test_resolve_builtin_and_unavailable_kernels(self) -> None:
        runtime = FakeAgentRuntime()
        self.assertIsInstance(resolve_kernel_runtime("tuantuan", runtime), BuiltinKernelRuntime)
        with self.assertRaises(KernelUnavailable):
            validate_kernel_selection("other")

    def test_tuantuan_conversation_streams_through_builtin_kernel(self) -> None:
        conversation = create_conversation("自研内核对话")
        runtime = FakeAgentRuntime()
        status, events = self.with_runtime(runtime, lambda: self.run_ag_ui(conversation["id"], "你好", "run-builtin"))
        self.assertEqual(status, 200)
        self.assertEqual(runtime.calls[0]["kwargs"]["conversation_id"], conversation["id"])
        self.assertIn("测试回复", "".join(
            event.get("delta", "") for event in events if event.get("type") == "TEXT_MESSAGE_CONTENT"
        ))

    def test_chat_previews_image_and_preserves_independent_text_even_with_old_flag(self) -> None:
        conversation = create_conversation("显式生图入口")
        runtime = FakeAgentRuntime()
        with patch.dict(os.environ, {"CHAT_AUTO_IMAGE_ENABLED": "true"}), patch.object(main_module, "get_agent_runtime", return_value=runtime) as get_runtime:
            for index, prompt in enumerate(("生成一张猫咪海报", "写一句文案，再生成一张猫咪海报", "再生成一张")):
                status, _ = self.run_ag_ui(conversation["id"], prompt, f"preview-{index}")
                self.assertEqual(status, 200)
            self.assertEqual([call["user_content"] for call in runtime.calls], ["写一句文案"])
            self.assertEqual(get_runtime.call_count, 1)
            self.assertTrue(all(call.kwargs.get("user_content") == "" for call in get_runtime.call_args_list))
        with connect() as conn:
            proposals = conn.execute("SELECT prompt,assistant_message_id FROM chat_image_proposals ORDER BY user_message_id").fetchall()
            self.assertEqual(len(proposals), 3)
            self.assertEqual([row["prompt"] for row in proposals[:2]], ["生成一张猫咪海报", "生成一张猫咪海报"])
            self.assertIn("生成一张猫咪海报", proposals[2]["prompt"])
            self.assertTrue(all(row["assistant_message_id"] for row in proposals))
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM chat_image_operations").fetchone()[0], 0)

    def test_conversation_submits_complete_image_brief_without_text_model(self) -> None:
        conversation = create_conversation("多句画面描述")
        prompt = (
            "画一张等距视角的治愈系游戏场景。"
            "暖色阁楼里有窗边书架、木地板和一张小床，一位角色坐在床上读书。"
            "用细密线稿和柔和的午后阳光表现空间层次。"
        )
        image = BytesIO()
        Image.new("RGB", (8, 8), "blue").save(image, "PNG")
        output = ModelImageOutput(item_id="scene", base64_data=base64.b64encode(image.getvalue()).decode())
        connection = {"api_key": "fixture", "model_name": "gpt-image-1", "model_protocol": "images",
                      "model_base_url": "https://model.invalid/v1"}
        started_at = (datetime.now(timezone.utc) - timedelta(seconds=8)).isoformat(timespec="milliseconds")
        with (
            patch("app.agent.run_store._utc_now", return_value=started_at),
            patch.object(main_module, "get_agent_runtime", side_effect=AssertionError("不应调用聊天模型")),
            patch.object(studio_generate, "bind_image_selection", return_value=connection),
            patch.object(OpenAIImagesProvider, "generate", return_value=ModelResponse(images=[output])) as generate,
            self.client,
        ):
            status, events = self.run_ag_ui(conversation["id"], prompt, "multisentence-image-brief")
            self.assertEqual(status, 200)
            self.assertEqual(events[-1]["type"], "RUN_FINISHED")
            history = self.client.get("/chat/messages", params={"conversation_id": conversation["id"]}).json()
            self.assertEqual(history[0]["content"], prompt)
            request_id = history[1]["payload"]["image_proposal"]["request_id"]
            task = self.client.get(f"/image-studio/tasks/{request_id}/completion").json()
            self.assertEqual(task["status"], "done")
            self.assertEqual(history[1]["payload"]["agent"]["duration_ms"], 0)
            self.assertGreaterEqual(task["duration_ms"], 8_000)
            [asset] = task["assets"]
            status, _ = self.run_ag_ui(conversation["id"], prompt, "multisentence-image-brief")
            self.assertEqual(status, 200)
            reloaded = self.client.get("/chat/messages", params={"conversation_id": conversation["id"]}).json()
            self.assertEqual(len(reloaded), 2)
            self.assertEqual(reloaded[1]["payload"]["image_proposal"]["request_id"], request_id)
            saved_task = self.client.get(f"/image-studio/tasks/{request_id}").json()
            self.assertEqual(saved_task["assets"], [asset])
            self.assertEqual(saved_task["duration_ms"], task["duration_ms"])
            response = self.client.get(f"/chat-assets/{asset['id']}/file")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(Image.open(BytesIO(response.content)).getpixel((0, 0)), (0, 0, 255))
        generate.assert_awaited_once()
        self.assertEqual(generate.await_args.args[0].messages[0].content, prompt)

    def test_image_result_backfill_enqueues_once_after_atomic_rollback(self) -> None:
        conversation = create_conversation("图片回复补写")
        run_id = "image-binding-fault"
        bind = AgentRunStore.bind_messages

        def fail_assistant_bind(store, current_run_id, **kwargs):
            if kwargs.get("assistant_message_id") is not None:
                raise sqlite3.OperationalError("injected assistant binding failure")
            return bind(store, current_run_id, **kwargs)

        with patch.object(main_module, "submit_chat_proposal") as submit:
            with patch.object(AgentRunStore, "bind_messages", fail_assistant_bind):
                status, events = self.run_ag_ui(conversation["id"], "生成一张猫咪海报", run_id)
            self.assertEqual(status, 200)
            self.assertEqual(events[-1]["type"], "RUN_ERROR")
            self.assertEqual(events[-1]["code"], "run_result_persist_failed")
            with connect() as conn:
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM chat_messages WHERE role='assistant'").fetchone()[0], 0)
                self.assertEqual(conn.execute('SELECT COUNT(*) FROM image_studio_tasks').fetchone()[0], 0)
            for _ in range(2):
                status, events = self.run_ag_ui(conversation["id"], "生成一张猫咪海报", run_id)
                self.assertEqual(status, 200)
                self.assertEqual(events[-1]["type"], "RUN_FINISHED")
            submit.assert_not_called()

        with connect() as conn:
            task = conn.execute("SELECT status,error FROM image_studio_tasks").fetchone()
            assistant = conn.execute("SELECT content FROM chat_messages WHERE role='assistant'").fetchone()
            self.assertEqual(task["status"], "failed")
            self.assertTrue(task['error'])
            self.assertIn(task['error'], assistant['content'])
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM image_studio_tasks").fetchone()[0], 1)

    def test_image_replay_recovers_previously_enqueued_receipt(self) -> None:
        conversation = create_conversation("图片提交前中断")
        run_id = "image-missing-receipt"
        with patch.object(main_module, "submit_chat_proposal") as submit:
            status, events = self.run_ag_ui(conversation["id"], "生成一张猫咪海报", run_id)
            self.assertEqual(status, 200)
            self.assertEqual(events[-1]["type"], "RUN_FINISHED")
            message_id, request_id = submit.await_args.args
            self.assertEqual(self.client.get("/chat/messages", params={"conversation_id": conversation["id"]}).status_code, 200)
            self.assertEqual(self.client.get(f"/image-studio/tasks/{request_id}").json()['status'], 'running')
            with connect() as conn:
                self.assertIsNotNone(conn.execute("SELECT id FROM chat_messages WHERE id=?", (message_id,)).fetchone())
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM image_studio_tasks").fetchone()[0], 1)
                self.assertEqual(conn.execute('SELECT COUNT(*) FROM chat_image_operations').fetchone()[0], 0)
            for _ in range(2):
                status, events = self.run_ag_ui(conversation["id"], "生成一张猫咪海报", run_id)
                self.assertEqual(status, 200)
                self.assertEqual(events[-1]["type"], "RUN_FINISHED")
            self.assertEqual(submit.await_count, 1)
        with connect() as conn:
            task = conn.execute("SELECT status,error FROM image_studio_tasks WHERE id=?", (request_id,)).fetchone()
            assistant = conn.execute("SELECT content FROM chat_messages WHERE id=?", (message_id,)).fetchone()
            self.assertEqual(task["status"], "failed")
            self.assertTrue(task['error'])
            self.assertIn(task['error'], assistant['content'])
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM image_studio_tasks").fetchone()[0], 1)

    def test_image_replay_does_not_resubmit_existing_receipt(self) -> None:
        from app.chat.studio_generate import _request_digest

        conversation = create_conversation("图片结果重放")
        run_id = "image-existing-receipt"

        async def submit(message_id, request_id):
            with connect() as conn:
                proposal = conn.execute(
                    "SELECT prompt FROM chat_image_proposals WHERE assistant_message_id=?", (message_id,),
                ).fetchone()
                conn.execute(
                    "UPDATE image_studio_tasks SET request_hash=? WHERE id=?",
                    (_request_digest(proposal["prompt"], None, "auto", message_id), request_id),
                )
            return request_id

        with patch.object(main_module, "submit_chat_proposal", side_effect=submit) as submit_mock:
            for _ in range(2):
                status, events = self.run_ag_ui(conversation["id"], "生成一张猫咪海报", run_id)
                self.assertEqual(status, 200)
                self.assertEqual(events[-1]["type"], "RUN_FINISHED")
            self.assertEqual(submit_mock.await_count, 1)
        with connect() as conn:
            self.assertEqual(conn.execute("SELECT status FROM image_studio_tasks").fetchone()[0], "running")

    def test_dsh_conversation_rejected_when_feature_disabled(self) -> None:
        conversation = create_conversation("DSH 对话", kernel="dsh")
        status = self.with_runtime(FakeAgentRuntime(), lambda: self.client.post("/ag-ui", json={
            "threadId": str(conversation["id"]), "runId": "run-dsh-off", "state": {},
            "messages": [{"id": "user-1", "role": "user", "content": "你好"}],
            "tools": [], "context": [], "forwardedProps": {},
        }).status_code)
        self.assertEqual(status, 409)

    def test_legacy_dsh_flag_cannot_create_or_run_a_conversation(self) -> None:
        self.enable_dsh()
        save_agent_settings({"default_kernel": "dsh"})
        conversation = create_conversation("旧 DSH 对话", kernel="dsh")
        task_id = ensure_active_task(conversation["id"])
        with connect() as conn:
            conn.execute(
                "INSERT INTO chat_messages (conversation_id, task_id, role, content) VALUES (?, ?, 'assistant', ?)",
                (conversation["id"], task_id, "已有答复"),
            )

        for mode in ("local", "hosted"):
            with self.subTest(mode=mode), patch.dict(os.environ, {"TUANTUAN_DEPLOYMENT_MODE": mode}):
                catalog = self.client.get("/agent/kernels").json()
                self.assertEqual([choice["id"] for choice in catalog["choices"]], ["tuantuan"])
                self.assertEqual(catalog["default_kernel"], "tuantuan")
                self.assertEqual(self.client.get("/agent/settings").json()["default_kernel"], "tuantuan")
                settings = self.client.put("/agent/settings", json={"persona_role": "助手", "default_kernel": "dsh"})
                self.assertEqual(settings.status_code, 400)
                self.assertEqual(self.client.post("/conversations", json={"title": "新 DSH", "kernel": "dsh"}).status_code, 400)
                with patch.object(main_module, "get_agent_runtime", side_effect=AssertionError("不应初始化运行时")):
                    status, _ = self.run_ag_ui(conversation["id"], "你好", "run-hosted-dsh")
                self.assertEqual(status, 409)
                self.assertIsNone(AgentRunStore().get_run("run-hosted-dsh"))
                self.assertEqual(self.client.get("/conversations").json()[0]["kernel"], "dsh")
                messages = self.client.get("/chat/messages", params={"conversation_id": conversation["id"]}).json()
                self.assertEqual([message["content"] for message in messages], ["已有答复"])

    def test_adapter_import_does_not_register_a_chat_kernel(self) -> None:
        from app.agent.kernels.dsh.adapter import build_dsh_runtime

        self.assertTrue(callable(build_dsh_runtime))
        with self.assertRaises(KernelUnavailable):
            resolve_kernel_runtime("dsh", FakeAgentRuntime())

    def test_edit_fork_copies_only_message_attachments_and_keeps_originals(self) -> None:
        from app.attachments.service import AttachmentStore, create_attachment, delete_attachment, get_attachment, parse_attachment
        from app.chat.service import attachment_context

        store = AttachmentStore(local_root=Path(self._temp_dir.name) / "objects")
        source = create_conversation("带附件的问题")["id"]
        buffer = BytesIO()
        Image.new("RGB", (1, 1)).save(buffer, format="PNG")
        with patch("app.attachments.service.get_attachment_store", return_value=store):
            doc = create_attachment(source, "document", "note.txt", b"text for review")["id"]
            image = create_attachment(source, "image", "photo.png", buffer.getvalue())["id"]
            parse_attachment(doc)
            parse_attachment(image)
            _, summaries, _ = attachment_context(source, [doc], [])
            summaries.append({"id": image, "kind": "image", "vision_status": "consented"})
            with connect() as conn:
                question = conn.execute(
                    "INSERT INTO chat_messages (conversation_id, task_id, role, content, payload_json) VALUES (?, ?, 'user', '原问题', ?)",
                    (source, ensure_active_task(source), json.dumps({"attachments": summaries})),
                ).lastrowid
            body = {"kernel": "tuantuan", "before_message_id": question, "restore_attachments": True}
            url = f"/conversations/{source}/fork"
            response = self.client.post(url, json=body)
            self.assertEqual(response.status_code, 200, response.text)
            branch = response.json()
            self.assertIn("draft_attachments", branch)
            copied_doc, copied_image = branch["draft_attachments"]
            self.assertNotEqual(copied_doc["id"], doc)
            self.assertNotEqual(copied_image["id"], image)
            self.assertEqual(copied_image["vision_status"], "consented")
            self.assertNotIn("object_key", copied_image)
            _, copied, _ = attachment_context(branch["id"], [copied_doc["id"]], [])
            self.assertEqual(copied[0]["source_revision"], summaries[0]["source_revision"])
            delete_attachment(copied_image["id"])
            self.assertEqual(store.get(get_attachment(image)["object_key"]), buffer.getvalue())
            self.assertEqual(self.client.post(f"/conversations/{branch['id']}/fork", json=body).status_code, 400)
            original_image = summaries[-1]
            for invalid in (
                {**original_image, "vision_status": "not_requested"},
                {**summaries[0], "source_revision": "different"},
                {**summaries[0], "id": copied_doc["id"]},
            ):
                with connect() as conn:
                    conn.execute("UPDATE chat_messages SET payload_json=? WHERE id=?",
                                 (json.dumps({"attachments": [invalid]}), question))
                self.assertEqual(self.client.post(url, json=body).status_code, 400)
            with connect() as conn:
                conn.execute("UPDATE chat_messages SET payload_json=? WHERE id=?",
                             (json.dumps({"attachments": summaries}), question))
            delete_attachment(image)
            before = set(store.local_root.rglob("*.txt"))
            self.assertEqual(self.client.post(url, json=body).status_code, 400)
            self.assertEqual(set(store.local_root.rglob("*.txt")), before)
            with connect() as conn:
                self.assertEqual(conn.execute("SELECT count(*) FROM conversations WHERE title='带附件的问题（分支）'").fetchone()[0], 1)

    def test_nested_fork_keeps_one_title_suffix(self) -> None:
        for title, expected in [
            ("方案", "方案（分支）"),
            ("方案（分支）（分支）", "方案（分支）"),
            ("甲（分支）乙", "甲（分支）乙（分支）"),
            ("长" * 80, "长" * 76 + "（分支）"),
        ]:
            with self.subTest(title=title):
                source = create_conversation(title)
                for _ in range(2):
                    response = self.client.post(f"/conversations/{source['id']}/fork", json={"kernel": "tuantuan"})
                    self.assertEqual(response.status_code, 200, response.text)
                    source = response.json()
                    self.assertEqual(source["title"], expected)

    def test_fork_endpoint_leaves_running_source_task_in_place(self) -> None:
        self.enable_dsh()
        source = create_conversation("运行中的方案")
        task_id = ensure_active_task(source["id"])
        with connect() as conn:
            conn.execute(
                "INSERT INTO chat_messages (conversation_id, task_id, role, content) VALUES (?, ?, 'user', ?)",
                (source["id"], task_id, "已完成的问题"),
            )
            conn.execute(
                "INSERT INTO chat_messages (conversation_id, task_id, role, content) VALUES (?, ?, 'assistant', ?)",
                (source["id"], task_id, "已完成的回答"),
            )
            pending_id = conn.execute(
                "INSERT INTO chat_messages (conversation_id, task_id, role, content) VALUES (?, ?, 'user', ?)",
                (source["id"], task_id, "正在执行的问题"),
            ).lastrowid
        run_store = AgentRunStore()
        run_store.start_run(
            "fork-active-run",
            conversation_id=source["id"],
            task_id=task_id,
            user_content="正在执行的问题",
        )
        run_store.bind_messages("fork-active-run", user_message_id=pending_id)

        response = self.client.post(
            f"/conversations/{source['id']}/fork",
            json={"kernel": "tuantuan"},
        )

        self.assertEqual(response.status_code, 200)
        forked = response.json()
        self.assertEqual(forked["kernel"], "tuantuan")
        self.assertNotEqual(forked["id"], source["id"])
        self.assertEqual(run_store.get_run("fork-active-run")["status"], "running")
        with connect() as conn:
            seed = conn.execute(
                "SELECT content FROM conversation_context_seeds WHERE conversation_id = ?",
                (forked["id"],),
            ).fetchone()["content"]
            target_message_count = conn.execute(
                "SELECT COUNT(*) AS count FROM chat_messages WHERE conversation_id = ?",
                (forked["id"],),
            ).fetchone()["count"]
        self.assertIn("已完成的问题", seed)
        self.assertNotIn("正在执行的问题", seed)
        self.assertEqual(target_message_count, 0)

    def test_api_rejects_unavailable_explicit_dsh_kernel(self) -> None:
        response = self.client.post("/conversations", json={"title": "不可用 DSH", "kernel": "dsh"})
        self.assertEqual(response.status_code, 400)

    def test_api_rejects_switching_or_forking_to_dsh_with_legacy_flag(self) -> None:
        self.enable_dsh()
        conversation = create_conversation("待切换内核")

        response = self.client.patch(f"/conversations/{conversation['id']}", json={"kernel": "dsh"})

        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.client.post(f"/conversations/{conversation['id']}/fork", json={"kernel": "dsh"}).status_code, 400)
        self.assertEqual(
            self.client.get("/conversations").json()[0]["kernel"],
            "tuantuan",
        )

    def test_api_falls_back_when_saved_default_dsh_is_unavailable(self) -> None:
        save_agent_settings({"default_kernel": "dsh"})

        response = self.client.post("/conversations", json={"title": "默认回退"})

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["kernel"], "tuantuan")


if __name__ == "__main__":
    unittest.main()

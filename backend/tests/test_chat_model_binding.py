from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from app import db
from app.agent.run_store import AgentRunStore
from app.chat import execution, run_messages, run_recovery
from app.chat.image_assets import IMAGE_REPEAT_PREFIX, IMAGE_REPEAT_SUFFIX, begin_generation, persist_images
from app.chat.service import save_chat_message
from app.db import connect
from app.workspace import use_workspace
from test_chat_image_generation import response as image_response
from app.domain import AgentClarification, AgentRunResult, AgentRunSnapshot, AgentStreamEvent, ClarificationOption
from app.main import app
from app.secret_store import SecretStoreUnavailable
from api_client import create_authenticated_client


def selection(profile_id="account-default", revision=1):
    return {
        "profile_id": profile_id, "profile_revision": revision,
        "connection_id": "connection-one", "connection_revision": 1,
        "model_name": "test-model", "model_base_url": "https://model.example.test/v1",
        "model_protocol": "openai", "secret_ref": "memory:fake-private-reference",
    }


class BoundRuntime:
    def __init__(self, binding):
        self.model_selection = binding
        self.calls = []
        self.inputs = []

    async def run_stream(self, *args, **kwargs):
        self.calls.append(kwargs)
        self.inputs.append(args[0])
        yield AgentStreamEvent(type="completed", result=AgentRunResult(
            content="完成回答", provider=self.model_selection["profile_id"], platform="manual", rounds=1,
            model_selection=kwargs["model_selection"],
        ))


class ChatModelBindingTest(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.original_db_path = db.DB_PATH
        db.DB_PATH = Path(self.temp_dir.name) / "chat-bindings.db"
        db.init_db()
        self.client = create_authenticated_client(app)
        self.conversation = self.client.post("/conversations", json={"title": "模型绑定测试"}).json()

    def tearDown(self):
        self.client.close()
        db.DB_PATH = self.original_db_path
        self.temp_dir.cleanup()

    def stream(self, run_id, forwarded=None, content="你好"):
        return self.client.post("/ag-ui", json={
            "threadId": str(self.conversation["id"]), "runId": run_id, "state": {},
            "messages": [{"id": f"user-{run_id}", "role": "user", "content": content}],
            "tools": [], "context": [], "forwardedProps": forwarded or {},
        })

    def test_request_override_inherit_and_explicit_null_capture_one_runtime(self):
        # Patch the conversation lookup so this test isolates selection precedence.
        conversation = {**self.conversation, "model_profile_id": "conversation-model"}
        resolved = []
        runtimes = []

        def resolve(profile_id=None, **kwargs):
            resolved.append((profile_id, kwargs))
            runtime = BoundRuntime(selection(profile_id or "account-default"))
            runtimes.append(runtime)
            return runtime

        with patch.object(execution, "require_conversation", return_value=conversation), patch.object(execution, "get_agent_runtime", side_effect=resolve):
            for run_id, props in (
                ("inherit", {}), ("override", {"modelProfileId": "explicit-model"}),
                ("default", {"modelProfileId": None}),
            ):
                response = self.stream(run_id, props)
                self.assertEqual(response.status_code, 200)
        self.assertEqual([item[0] for item in resolved], ["conversation-model", "explicit-model", None])
        self.assertEqual([len(runtime.calls) for runtime in runtimes], [1, 1, 1])
        self.assertEqual(
            [runtime.calls[0]["model_selection"]["selection_reason"] for runtime in runtimes],
            ["conversation_profile", "explicit_profile", "default_profile"],
        )

    def test_public_history_and_stream_remove_secret_reference(self):
        runtime = BoundRuntime(selection())
        with patch.object(execution, "get_agent_runtime", return_value=runtime) as resolve:
            response = self.stream("public-binding")
        self.assertEqual(response.status_code, 200)
        resolve.assert_called_once_with(None, selection=None, user_content="", has_image_input=False, allow_chatgpt_subscription=True)
        self.assertEqual(runtime.inputs, ["你好"])
        with use_workspace(1):
            self.assertEqual(AgentRunStore().get_run("public-binding")["route_kind"], "chat")
        self.assertNotIn("secret_ref", response.text)
        messages = self.client.get(f"/chat/messages?conversation_id={self.conversation['id']}").json()
        agent = messages[-1]["payload"]["agent"]
        self.assertEqual(agent["model_selection"]["profile_id"], "account-default")
        self.assertNotIn("secret_ref", json.dumps(agent))

    def test_direct_image_proposal_does_not_need_a_text_binding_or_credentials(self):
        prompt = "生成一张小猫在窗边晒太阳，把自己蜷成了一团毛球图"
        with patch.object(execution, "get_agent_runtime", side_effect=SecretStoreUnavailable("文字模型凭证不可用")) as resolve:
            response = self.stream("image-proposal", {"modelProfileId": "chat-model"}, content=prompt)
        self.assertEqual(response.status_code, 200)
        resolve.assert_not_called()
        messages = self.client.get(f"/chat/messages?conversation_id={self.conversation['id']}").json()
        self.assertEqual(messages[0]["content"], prompt)
        # 自动提交失败（本测试未配置图片模型）时，原因写回原回复。
        self.assertIn("图片未生成", messages[1]["content"])
        self.assertNotIn("image_proposal", messages[1]["payload"])
        self.assertEqual(messages[1]["payload"]["agent"]["rounds"], 0)
        self.assertNotIn("profile_id", messages[1]["payload"]["agent"]["model_selection"])

    def test_interrupted_proposal_reuses_server_prompt_without_model_lookup(self):
        cid = self.conversation["id"]
        prompt = "生成一张海边灯塔图"
        request_id = "439ba02c-8a26-46ba-84e6-fb40a42e2aac"
        with use_workspace(1):
            store = AgentRunStore()
            store.start_run("interrupted-proposal", conversation_id=cid, task_id=None,
                            user_content=prompt, route_kind="image_proposal")
            save_chat_message("user", prompt, conversation_id=cid,
                              image_proposal={"request_id": request_id, "prompt": prompt},
                              run_id="interrupted-proposal")
            self.assertEqual(store.interrupt_active_runs(), 1)
        with patch.object(execution, "get_agent_runtime", side_effect=AssertionError("unexpected model lookup")):
            restored = self.stream("interrupted-proposal", content="修改原描述")
            self.assertEqual(restored.status_code, 200, restored.text)
            self.assertEqual(self.stream("interrupted-proposal", content="再修改").status_code, 200)
        messages = self.client.get(f"/chat/messages?conversation_id={cid}").json()
        self.assertEqual(len(messages), 2)
        self.assertEqual(messages[0]["content"], prompt)
        self.assertIn("图片未生成", messages[1]["content"])
        self.assertNotIn("image_proposal", messages[1]["payload"])
        with use_workspace(1), connect() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM chat_image_operations").fetchone()[0], 0)

    def test_interrupted_mixed_proposal_can_resume_its_frozen_text(self):
        cid = self.conversation["id"]
        run_id = "interrupted-mixed"
        text = "介绍灯塔的历史"
        prompt = "生成一张海边灯塔图"
        original = f"{text}，然后{prompt}"
        proposal = {"request_id": "439ba02c-8a26-46ba-84e6-fb40a42e2aac", "prompt": prompt}
        binding = selection()
        with use_workspace(1):
            store = AgentRunStore()
            save_chat_message("user", "我们在讨论海边灯塔。", conversation_id=cid)
            store.start_run(run_id, conversation_id=cid, task_id=None, user_content=text, model_selection=binding)
            save_chat_message("user", original, conversation_id=cid, image_proposal=proposal, run_id=run_id)
            self.assertEqual(store.interrupt_active_runs(), 1)
        current = self.client.get(f"/agent/runs/current?conversation_id={cid}").json()["run"]
        self.assertTrue(current["can_resume"])
        runtime = BoundRuntime(binding)
        with patch.object(execution, "get_agent_runtime", return_value=runtime):
            restored = self.stream(run_id, content="被更改的重连内容")
        self.assertEqual(restored.status_code, 200, restored.text)
        self.assertEqual(runtime.inputs, [text])
        self.assertEqual(runtime.calls[0]["routing_content"], text)
        self.assertEqual([message.content for message in runtime.calls[0]["history"]], ["我们在讨论海边灯塔。"])
        messages = self.client.get(f"/chat/messages?conversation_id={cid}").json()
        self.assertEqual(len(messages), 3)
        self.assertEqual(messages[1]["content"], original)
        self.assertTrue(messages[2]["content"].startswith("完成回答"))
        self.assertIn("图片未生成", messages[2]["content"])
        self.assertNotIn("image_proposal", messages[2]["payload"])
        with use_workspace(1), connect() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM chat_image_operations").fetchone()[0], 0)

    def test_first_save_failure_rolls_back_run_message_and_proposal(self):
        cid = self.conversation["id"]
        run_id = "rolled-back-image-proposal"
        prompt = "生成一张海边灯塔图"

        def fail_after_insert(*args, **kwargs):
            save_chat_message(*args, **kwargs)
            raise ValueError("injected failure after binding the first message")

        with patch.object(run_messages, "save_chat_message", side_effect=fail_after_insert):
            rejected = self.stream(run_id, content=prompt)
        self.assertEqual(rejected.status_code, 409, rejected.text)
        with use_workspace(1), connect() as conn:
            self.assertIsNone(AgentRunStore().get_run(run_id))
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM chat_messages").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM chat_image_proposals").fetchone()[0], 0)
        self.assertEqual(self.stream(run_id, content=prompt).status_code, 200)
        messages = self.client.get(f"/chat/messages?conversation_id={cid}").json()
        self.assertEqual(len(messages), 2)
        self.assertIn("图片未生成", messages[1]["content"])
        self.assertNotIn("image_proposal", messages[1]["payload"])

    def test_v45_missing_grok_image_receipt_cannot_fall_into_text(self):
        cid = self.conversation["id"]
        for case, protocol, prompt, route_kind, blocked in (
            ("responses", "responses", "生成一张海边灯塔图", "", True),
            ("auto", "auto", "生成图片：一座海边灯塔", "", True),
            ("ordinary-text", "responses", "请解释海边灯塔的历史", "", False),
            ("current-chat", "auto", "生成图片：一座海边灯塔", "chat", False),
        ):
            with self.subTest(case=case):
                run_id = f"grok-{case}"
                binding = {**selection(), "model_name": "grok-4.7", "model_protocol": protocol,
                           "model_base_url": "https://api.x.ai/v1", "selection_reason": "default_profile"}
                with use_workspace(1):
                    store = AgentRunStore()
                    store.start_run(run_id, conversation_id=cid, task_id=None, user_content=prompt,
                                    model_selection=binding, route_kind=route_kind)
                    save_chat_message("user", prompt, conversation_id=cid, run_id=run_id)
                    self.assertEqual(store.interrupt_active_runs(), 1)
                runtime = BoundRuntime(binding)
                with patch.object(execution, "get_agent_runtime", return_value=runtime) as resolve:
                    result = self.stream(run_id, content="替换恢复输入")
                if blocked:
                    self.assertEqual(result.status_code, 409, result.text)
                    resolve.assert_not_called()
                    self.assertEqual(runtime.inputs, [])
                else:
                    self.assertEqual(result.status_code, 200, result.text)
                    self.assertEqual(runtime.inputs, [prompt])

    def test_v45_image_receipts_recover_through_api_without_model_lookup(self):
        for state in ("done", "pending", "missing"):
            with self.subTest(state=state):
                cid = self.conversation["id"]
                run_id = f"v45-{state}"
                prompt = "生成一张海边灯塔图"
                binding = {**selection("removed-image"), "model_protocol": "images", "selection_reason": "image_intent"}
                with use_workspace(1):
                    store = AgentRunStore()
                    store.start_run(run_id, conversation_id=cid, task_id=None, user_content=prompt, model_selection=binding)
                    user = save_chat_message("user", prompt, conversation_id=cid)
                    store.bind_messages(run_id, user_message_id=user["id"])
                    if state != "missing":
                        begin_generation(run_id, cid, binding)
                    receipt = persist_images(run_id, image_response(), binding["model_name"], prompt=prompt) if state == "done" else None
                    self.assertEqual(store.interrupt_active_runs(), 1)
                    run = store.get_run(run_id)
                    self.assertNotIn("image_intent", run["model_selection"])
                    self.assertEqual(execution._durable_run_payload(run)["can_resume"], state != "missing")
                with patch.object(execution, "get_agent_runtime", side_effect=AssertionError("unexpected model lookup")):
                    replay = self.stream(run_id, content="change the prompt")
                    if state == "missing":
                        self.assertEqual(replay.status_code, 409)
                        continue
                    self.assertEqual(replay.status_code, 200, replay.text)
                    self.assertEqual(self.stream(run_id).status_code, 200)
                with use_workspace(1), connect() as conn:
                    finished = store.get_run(run_id)
                    result = finished["result"]
                    row = conn.execute("SELECT status FROM chat_image_operations WHERE id=?", (run_id,)).fetchone()
                    self.assertEqual(row[0], "done" if receipt else "started")
                    if receipt:
                        self.assertEqual(result.assets, receipt["assets"])
                        self.assertEqual(result.image_generation_prompt, prompt)
                        asset = conn.execute("SELECT message_id FROM chat_image_assets WHERE operation_id=?", (run_id,)).fetchone()
                        self.assertEqual(asset[0], finished["assistant_message_id"])
                    else:
                        self.assertEqual(result.error.code, "image_generation_uncertain")
                        self.assertFalse(result.error.retryable)

    def test_repeat_proposal_preserves_visible_user_text_and_replay(self):
        prompt = f"{IMAGE_REPEAT_PREFIX}生成一张小猫玩小鱼玩具图{IMAGE_REPEAT_SUFFIX}"
        with patch.object(execution, "resolve_image_followup", return_value=prompt) as followup, patch.object(execution, "get_agent_runtime") as resolve:
            response = self.stream("repeat-image", content="再生成一张")
            self.assertEqual(response.status_code, 200)
            followup.assert_called_once_with("再生成一张", self.conversation["id"])
            replay = self.stream("repeat-image", content="改成其他内容")
            self.assertEqual(replay.status_code, 200)
            self.assertEqual(followup.call_count, 1)
            resolve.assert_not_called()
        messages = self.client.get(f"/chat/messages?conversation_id={self.conversation['id']}").json()
        self.assertEqual(messages[0]["content"], "再生成一张")
        self.assertIn("图片未生成", messages[1]["content"])
        self.assertNotIn("image_proposal", messages[1]["payload"])
        with use_workspace(1), connect() as conn:
            row = conn.execute("SELECT prompt FROM chat_image_proposals ORDER BY user_message_id DESC LIMIT 1").fetchone()
            self.assertEqual(row[0], prompt)
        self.assertEqual(len(messages), 2)

    def test_waiting_resume_uses_original_versions_despite_explicit_new_model(self):
        binding = selection("original-model", revision=1)
        snapshot = AgentRunSnapshot(
            route_kind="conversation", needs_plan=False, model_selection=binding,
            clarification=AgentClarification(question="怎么继续", options=[ClarificationOption(id="one", label="继续", send="继续")]),
        )
        with patch.object(run_recovery, "load_run_snapshot", return_value=snapshot), patch.object(execution, "get_agent_runtime", return_value=BoundRuntime(binding)) as resolve:
            response = self.stream("resume-waiting", {"modelProfileId": "new-model"}, content="继续")
        self.assertEqual(response.status_code, 200)
        resolve.assert_called_once_with(None, selection=binding, user_content=None, has_image_input=False, allow_chatgpt_subscription=True)

    def test_removed_historical_version_fails_before_saving_a_user_turn(self):
        snapshot = AgentRunSnapshot(route_kind="conversation", needs_plan=False, model_selection=selection(), resume_mode="checkpoint")
        with patch.object(run_recovery, "load_run_snapshot", return_value=snapshot), patch.object(execution, "get_agent_runtime", side_effect=ValueError("运行快照引用的模型版本不存在，无法恢复")):
            response = self.stream("missing-version", content="继续")
        self.assertEqual(response.status_code, 400)
        messages = self.client.get(f"/chat/messages?conversation_id={self.conversation['id']}").json()
        self.assertEqual(messages, [])

    def test_unavailable_historical_credential_has_actionable_http_error(self):
        with patch.object(execution, "get_agent_runtime", side_effect=SecretStoreUnavailable("运行绑定的模型凭证已改变，无法恢复原配置")):
            response = self.stream("missing-credential")
        self.assertEqual(response.status_code, 503)
        self.assertIn("凭证已改变", response.json()["detail"])
        self.assertEqual(self.client.get(f"/chat/messages?conversation_id={self.conversation['id']}").json(), [])

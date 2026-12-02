"""真实工作区中的聊天图片重启、结果补绑和跨进程执行栅栏。"""
import asyncio
import base64
import multiprocessing
from contextlib import asynccontextmanager
from io import BytesIO
from unittest.mock import patch
from uuid import uuid4

import pytest
from PIL import Image

from app.agent.run_store import AgentRunStore
from app.chat import studio_generate as studio
from app.chat.conversations import create_conversation
from app.chat.image_assets import begin_generation, persist_images
from app.chat.run_messages import RunMessages, persist_run_result
from app.chat.service import save_chat_message
from app.chat.studio_library import history_item
from app.db import connect, init_db
from app.domain import AgentRunResult, ModelResponse
from app.domain.agent import ModelImageOutput
from app.workspace import use_workspace


def enqueue(cid):
    request_id = str(uuid4())
    prompt = '生成一张海边灯塔图'
    store = AgentRunStore()
    store.start_run(request_id, conversation_id=cid, task_id=None, user_content=prompt, route_kind='image_proposal')
    user = save_chat_message('user', prompt, {'chat_image_request_id': request_id}, cid,
                             image_proposal={'request_id': request_id, 'prompt': prompt}, run_id=request_id)
    reply = persist_run_result(store, request_id, cid, RunMessages(None, user, prompt, [], []),
                               AgentRunResult(content='', provider='local', platform='local', rounds=0))
    return request_id, reply['assistant_message']['id']


def image():
    buf = BytesIO()
    Image.new('RGB', (8, 8)).save(buf, 'PNG')
    return ModelResponse(images=[ModelImageOutput(item_id='result', base64_data=base64.b64encode(buf.getvalue()).decode())])


def recover_in_process(workspace, barrier, calls):
    class Adapter:
        def size_for_wire(self, action, size):
            return None

        @asynccontextmanager
        async def open(self, connection):
            yield self

        async def generate(self, request):
            with calls.get_lock():
                calls.value += 1
            return image()

    def bind(*args, **kwargs):
        # 两个进程都已读到未发送任务，只有后续写事务的胜者能调用服务。
        barrier.wait(timeout=30)
        return {'model_name': 'test'}

    with use_workspace(1, workspace), patch.object(studio, 'bind_image_selection', bind), \
            patch.object(studio, 'connection_image_adapter', return_value=Adapter()):
        asyncio.run(studio.recover_chat_proposals())


def test_two_restarting_processes_call_once_and_bind_original_message(tmp_path):
    with use_workspace(1, tmp_path):
        init_db()
        cid = create_conversation('恢复')['id']
        request_id, aid = enqueue(cid)
        assert history_item(request_id)['status'] == 'running'
        ctx = multiprocessing.get_context('spawn')
        barrier, calls = ctx.Barrier(2), ctx.Value('i', 0)
        workers = [ctx.Process(target=recover_in_process, args=(tmp_path, barrier, calls)) for _ in range(2)]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(45)
            assert worker.exitcode == 0
        assert calls.value == 1
        with connect() as conn:
            assert conn.execute('SELECT status FROM chat_image_operations WHERE id=?', (request_id,)).fetchone()[0] == 'done'
            assert conn.execute('SELECT message_id FROM chat_image_assets').fetchone()[0] == aid
            assert conn.execute("SELECT COUNT(*) FROM chat_messages WHERE role='assistant'").fetchone()[0] == 1
        assert history_item(request_id)['status'] == 'done'


def test_busy_workspace_waits_without_blocking_other_user(tmp_path, monkeypatch):
    users = [1, 2]
    calls = []
    request_ids = []
    for user in users:
        with use_workspace(user, tmp_path / str(user)):
            init_db()
            cid = create_conversation('恢复')['id']
            request_ids.append(enqueue(cid)[0])

    class Adapter:
        def size_for_wire(self, action, size):
            return None

        @asynccontextmanager
        async def open(self, connection):
            yield self

        async def generate(self, request):
            calls.append(studio.current_task_id())
            return image()

    monkeypatch.setattr(studio, 'bind_image_selection', lambda *a, **kw: {'model_name': 'test'})
    monkeypatch.setattr(studio, 'connection_image_adapter', lambda conn: Adapter())

    async def recover():
        with use_workspace(1, tmp_path / '1'):
            assert studio.try_reserve_edit('busy', 1)
            first = asyncio.create_task(studio.recover_chat_proposals())
            try:
                await asyncio.sleep(0)
                with use_workspace(2, tmp_path / '2'):
                    await studio.recover_chat_proposals()
                assert calls == [request_ids[1]]
                assert history_item(request_ids[0])['status'] == 'running'
            finally:
                studio.release_edit('busy')
            await first
            assert calls == [request_ids[1], request_ids[0]]

    asyncio.run(recover())


def test_restart_repairs_completed_operation_and_skips_started_or_legacy(tmp_path, monkeypatch):
    with use_workspace(1, tmp_path):
        init_db()
        cid = create_conversation('恢复状态')['id']
        started, aid = enqueue(cid)
        begin_generation(started, cid, {})
        assert not studio.record_chat_submission_failure(aid, started, '并发准备失败')
        done, done_aid = enqueue(cid)
        begin_generation(done, cid, {})
        persist_images(done, image(), 'test')
        legacy, _ = enqueue(cid)
        with connect() as conn:
            conn.execute("UPDATE image_studio_tasks SET request_hash='legacy' WHERE id=?", (legacy,))
            conn.execute("UPDATE image_studio_tasks SET status='uncertain' WHERE id=?", (done,))
        monkeypatch.setattr(studio, 'bind_image_selection', lambda *a, **kw: pytest.fail('unexpected model lookup'))
        for _ in range(2):
            asyncio.run(studio.recover_chat_proposals())
        for tid in [started, legacy]:
            assert history_item(tid)['status'] == 'uncertain'
        with connect() as conn:
            assert conn.execute('SELECT message_id FROM chat_image_assets WHERE operation_id=?', (done,)).fetchone()[0] == done_aid
            assert conn.execute('SELECT status FROM image_studio_tasks WHERE id=?', (done,)).fetchone()[0] == 'done'
            assert conn.execute('SELECT COUNT(*) FROM chat_image_operations').fetchone()[0] == 2

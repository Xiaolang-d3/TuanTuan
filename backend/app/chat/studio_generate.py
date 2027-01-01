"""One explicit, non-retriable paid image generation in the current workspace."""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import threading
from collections.abc import Awaitable, Callable
from contextlib import AbstractAsyncContextManager, asynccontextmanager, nullcontext
from functools import partial
from pathlib import Path
from sqlite3 import Connection, Row
from typing import Literal
from uuid import UUID

from openai import APIError
from pydantic import BaseModel, ConfigDict, Field, ModelWrapValidatorHandler, PrivateAttr, field_validator, model_validator

from ..agent.image_design_skill import image_design_prompt
from ..agent.image_selection import ImageModelCredentialsUnavailable, bind_image_selection
from ..agent.model_purposes import resolve_purpose_connection, selection_catalog
from ..db import connect, json_dump
from ..domain import AgentMessage, ModelRequest, ModelResponse
from ..model_protocol import model_protocol_for_profile
from ..models import ModelProviderError
from ..models.image_adapters import ImageAdapter, ImageSize, connection_image_adapter, image_adapter
from ..models.image_errors import ImageRequestError, image_request_error
from ..models.selection import select_model_for_purpose
from ..observability.model_context import model_call_scope
from ..platform_ops import PlatformQuotaExceeded, media_charge
from ..secret_store import SecretStoreUnavailable
from ..workspace import resolve_db_path
from .image_assets import _operation_selection, begin_generation, persist_images

log = logging.getLogger(__name__)
_CREDENTIALS_ERROR = "模型凭证不可用，请检查图片模型设置"
_UNCERTAIN = "暂未确认生成结果。请先检查所属对话或服务记录，不会自动重新生成。"
_active: dict[Path, tuple[str, int, asyncio.Task]] = {}
# Short-lived generation reservations (until scheduled) and in-flight edits.
_reservations: dict[Path, tuple[str, int]] = {}
_lock = threading.RLock()


class StudioConflict(ValueError):
    pass


class StudioBusy(StudioConflict):
    """The workspace was occupied before this request created a task."""


class StudioProposalNotFound(ValueError):
    pass


def submission_error_message(exc: Exception) -> str:
    """提交图片任务失败时给用户看的原因；对话内直接提交与工作台接口共用。"""
    if isinstance(exc, (ImageModelCredentialsUnavailable, SecretStoreUnavailable)):
        return _CREDENTIALS_ERROR
    return str(exc)


class GenerateIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: UUID
    prompt: str = Field(min_length=1, max_length=8000)
    profile_id: str | None = Field(default=None, min_length=1, max_length=120)
    size: ImageSize = "auto"
    comparison_key: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    _raw_prompt: str | None = PrivateAttr(default=None)

    @model_validator(mode="wrap")
    @classmethod
    def _preserve_agent_prompt(cls, value: object, handler: ModelWrapValidatorHandler[GenerateIn]) -> GenerateIn:
        # 保留工作台现有的去空白行为，同时让 Agent 使用提交的原文。
        request = handler(value)
        if isinstance(value, dict) and isinstance(value.get("prompt"), str):
            request._raw_prompt = value["prompt"]
        return request

    @field_validator("prompt")
    @classmethod
    def nonblank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("请填写画面描述")
        return value.strip()


class _AgentImageSource(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["attachment", "generated"]
    id: str = Field(min_length=1)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")


def studio_options() -> dict:
    catalog = selection_catalog()
    selected = select_model_for_purpose(catalog, "image", strict_capabilities=catalog["strict_capabilities"])
    excluded = {p["profile_id"] for p in selected["excluded"]}
    edit_selection = select_model_for_purpose(catalog, "image", strict_capabilities=catalog["strict_capabilities"], action="image_edit")
    sources = {source["id"]: source for source in catalog["connections"]}
    models = []
    for profile in catalog["profiles"]:
        if profile["id"] in excluded:
            continue
        source = sources[profile["connection_id"]]
        base = source["effective_base_url"]
        name = profile["model_name"]
        protocol = model_protocol_for_profile(name, source["protocol"], profile.get("capabilities"), base)
        adapter = image_adapter(name, protocol, base)
        if adapter is not None:
            models.append({"id": profile["id"], "name": name, "sizes": adapter.generate_sizes,
                           "capabilities": adapter.public_capabilities()})
    return {"default_profile_id": selected["profile_id"], "models": models, "can_edit": edit_selection["eligible"]}


def _live_generation(workspace: Path):
    item = _active.get(workspace)
    return item if item and not item[2].done() else None


def try_reserve_edit(operation_id: str, conversation_id: int) -> bool:
    return _reserve(resolve_db_path(), operation_id, conversation_id)


def _reserve(workspace: Path, operation_id: str, conversation_id: int) -> bool:
    with _lock:
        if workspace in _reservations or _live_generation(workspace):
            return False
        _reservations[workspace] = (operation_id, conversation_id)
        return True


def release_edit(operation_id: str) -> None:
    workspace = resolve_db_path()
    with _lock:
        edit = _reservations.get(workspace)
        if edit and edit[0] == operation_id:
            del _reservations[workspace]


def _current() -> tuple[str, int] | None:
    workspace = resolve_db_path()
    with _lock:
        generation = _live_generation(workspace)
        return generation[:2] if generation else _reservations.get(workspace)


def current_task_id() -> str | None:
    item = _current()
    return item[0] if item else None


def is_running(task_id: str) -> bool:
    return current_task_id() == task_id


def is_conversation_running(conversation_id: int) -> bool:
    item = _current()
    return bool(item and item[1] == conversation_id)


async def wait_for_generation(task_id: str) -> bool:
    """等待当前工作区的生成任务最多 15 秒，返回是否接上本地任务。"""
    with _lock:
        item = _live_generation(resolve_db_path())
    if not item or item[0] != task_id or item[2].get_loop() is not asyncio.get_running_loop():
        return False
    # 客户端断开或等待超时时，生成任务必须继续执行。
    await asyncio.wait({item[2]}, timeout=15)
    return True


async def shutdown_generations() -> None:
    loop = asyncio.get_running_loop()
    with _lock:
        tasks = [task for _, _, task in _active.values() if task.get_loop() is loop]
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


def _existing(conn, task_id: str, digest: str) -> bool:
    if conn.execute("SELECT 1 FROM image_studio_deleted_requests WHERE id=?", (task_id,)).fetchone():
        raise StudioConflict("这次创作已删除，不会重新提交")
    row = conn.execute("SELECT request_hash FROM image_studio_tasks WHERE id=?", (task_id,)).fetchone()
    if row and row[0] != digest:
        raise StudioConflict("此请求编号已用于其他创作")
    return row is not None


def _proposal_prompt(conn, message_id: int, task_id: str) -> str:
    # Message payloads can be restored by clients; only this server-owned
    # binding can authorize entry into the explicit Studio submit flow.
    row = conn.execute(
        "SELECT request_id,prompt FROM chat_image_proposals WHERE assistant_message_id=?", (message_id,),
    ).fetchone()
    if row is None:
        raise StudioProposalNotFound("图片建议不存在")
    if row["request_id"] != task_id:
        raise StudioConflict("图片建议已变化，请重新核对后再提交")
    return row["prompt"]


def _request_digest(prompt: str, profile_id: str | None, size: ImageSize, source_message_id: int | None) -> str:
    identity = [prompt, profile_id, size]
    if source_message_id is not None:
        identity.extend(["chat_proposal", source_message_id])
    return hashlib.sha256(json_dump(identity).encode()).hexdigest()


def _chat_digest(prompt: str, message_id: int, source: dict | None) -> str:
    digest = _request_digest(prompt, None, 'auto', message_id)
    if source is not None:
        digest = hashlib.sha256(json_dump([digest, source['kind'], source['id'], source['sha256']]).encode()).hexdigest()
    return 'chat-v1:' + digest


def enqueue_chat_proposal(conn: Connection, proposal: dict, message_id: int, cid: int, source: dict | None) -> None:
    """在原回复及运行绑定的写事务中保存尚未发出的任务。"""
    conn.execute("INSERT INTO image_studio_tasks(id,conversation_id,request_hash,prompt,source_asset_id,status) "
                 "VALUES (?,?,?,?,?,'running')", (proposal['request_id'], cid,
                 _chat_digest(proposal['prompt'], message_id, source), proposal['prompt'],
                 source['id'] if source and source['kind'] == 'generated' else None))


_CHAT_BINDING = """SELECT t.*,p.assistant_message_id,r.started_at AS run_started_at,
        json_extract(u.payload_json,'$.image_edit_source') edit_source,o.status operation_status
    FROM image_studio_tasks t JOIN chat_image_proposals p ON p.request_id=t.id AND p.prompt=t.prompt
    JOIN chat_messages u ON u.id=p.user_message_id AND u.conversation_id=t.conversation_id AND u.role='user'
    JOIN chat_messages a ON a.id=p.assistant_message_id AND a.conversation_id=t.conversation_id AND a.role='assistant'
    JOIN agent_execution_runs r ON r.user_message_id=u.id AND r.assistant_message_id=a.id AND r.conversation_id=t.conversation_id
    LEFT JOIN chat_image_operations o ON o.id=t.id
    WHERE t.request_hash GLOB 'chat-v1:*' AND json_extract(u.payload_json,'$.chat_image_request_id')=t.id
      AND NOT EXISTS (SELECT 1 FROM image_studio_deleted_requests d WHERE d.id=t.id)"""


def confirmed_chat_proposal_prompt(conn: Connection, assistant_message_id: int, proposal: Row) -> str | None:
    """Recover the prompt only after its exact Chat confirmation produced a Studio image."""
    prompt = proposal["prompt"]
    task = conn.execute("SELECT profile_id,size FROM image_studio_tasks WHERE id=?", (proposal["request_id"],)).fetchone()
    if task is None:
        return None
    # The task's stored profile/size are exactly the values submitted (None when
    # left to automatic selection), reproducing the exact digest bound at submit time.
    digest = _request_digest(prompt, task["profile_id"], task["size"], assistant_message_id)
    success = conn.execute(
        """SELECT 1 FROM image_studio_tasks t
           JOIN chat_image_operations o ON o.id=t.id AND o.conversation_id=t.conversation_id
           JOIN chat_image_assets a ON a.operation_id=o.id AND a.conversation_id=o.conversation_id
           JOIN chat_messages m ON m.id=a.message_id AND m.conversation_id=a.conversation_id AND m.role='assistant'
           WHERE t.id=? AND t.request_hash IN (?,?) AND t.prompt=?
             AND t.source_asset_id IS NULL AND t.status='done' AND o.status='done'
           LIMIT 1""",
        (proposal["request_id"], digest, 'chat-v1:' + digest, prompt),
    ).fetchone()
    return prompt if success else None


def record_chat_submission_failure(message_id: int, request_id: str, reason: str) -> bool:
    """为尚未提交的对话生图保存失败回执；返回是否新建了回执。"""
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        proposal = conn.execute(
            "SELECT p.prompt,m.conversation_id FROM chat_image_proposals p "
            "JOIN chat_messages m ON m.id=p.assistant_message_id "
            "WHERE p.assistant_message_id=? AND p.request_id=?", (message_id, request_id),
        ).fetchone()
        if proposal is not None and conn.execute(
            "UPDATE image_studio_tasks SET status='failed',error=? WHERE id=? AND status='running' "
            "AND id IN (SELECT id FROM (" + _CHAT_BINDING + ") WHERE assistant_message_id=? AND operation_status IS NULL)",
            (reason, request_id, message_id),
        ).rowcount:
            return True
        if proposal is None or conn.execute(
            "SELECT 1 FROM image_studio_tasks WHERE id=? UNION ALL "
            "SELECT 1 FROM chat_image_operations WHERE id=? UNION ALL "
            "SELECT 1 FROM image_studio_deleted_requests WHERE id=?", (request_id, request_id, request_id),
        ).fetchone():
            return False
        conn.execute(
            "INSERT INTO image_studio_tasks(id,request_hash,conversation_id,prompt,size,status,error) "
            "VALUES (?,?,?,?,'auto','failed',?)",
            (request_id, _request_digest(proposal["prompt"], None, "auto", message_id),
             proposal["conversation_id"], proposal["prompt"], reason),
        )
        return True


def retryable_chat_proposal_prompt(conn: Connection, assistant_message_id: int, proposal: Row) -> str | None:
    """仅对身份匹配且确定失败的图片任务返回原提示词。"""
    task = conn.execute(
        "SELECT t.* FROM image_studio_tasks t JOIN chat_messages m ON m.id=? "
        "WHERE t.id=? AND t.conversation_id=m.conversation_id AND t.prompt=? "
        "AND t.status='failed' AND t.source_asset_id IS NULL "
        "AND NOT EXISTS (SELECT 1 FROM image_studio_deleted_requests d WHERE d.id=t.id)",
        (assistant_message_id, proposal["request_id"], proposal["prompt"]),
    ).fetchone()
    if task is None:
        return None
    digest = _request_digest(proposal["prompt"], task["profile_id"], task["size"], assistant_message_id)
    return proposal['prompt'] if task['request_hash'] in (digest, 'chat-v1:' + digest) else None


def _claim_chat_request(task: Row, connection: dict) -> bool:
    # 两个进程可以同时准备模型，但只有持有写锁并成功插入 operation 的进程可以调用。
    with connect() as conn:
        conn.execute('BEGIN IMMEDIATE')
        claimed = conn.execute(
            'INSERT INTO chat_image_operations(id,conversation_id,selection_json) '
            'SELECT id,conversation_id,? FROM (' + _CHAT_BINDING + ') '
            "WHERE id=? AND request_hash=? AND status='running' AND operation_status IS NULL",
            (json_dump(_operation_selection(connection)), task['id'], task['request_hash']),
        )
        if claimed.rowcount:
            conn.execute('UPDATE image_studio_tasks SET model_name=? WHERE id=?', (connection['model_name'], task['id']))
        return bool(claimed.rowcount)


def _schedule_chat_proposal(message_id: int, request_id: str) -> bool:
    with connect() as conn:
        conn.execute('BEGIN IMMEDIATE')
        task = conn.execute(_CHAT_BINDING + ' AND t.id=? AND a.id=?', (request_id, message_id)).fetchone()
        if task is None:
            return False
        source = json.loads(task['edit_source']) if task['edit_source'] else None
        if task['request_hash'] != _chat_digest(task['prompt'], message_id, source):
            return True
        if task['operation_status'] == 'done' and task['status'] in ('running', 'uncertain'):
            # persist_images 已提交且回复绑定前中断，直接补齐结果，不打开模型连接。
            repaired = conn.execute('UPDATE chat_image_assets SET message_id=? WHERE operation_id=? AND conversation_id=?',
                                    (message_id, request_id, task['conversation_id']))
            if repaired.rowcount:
                conn.execute("UPDATE image_studio_tasks SET status='done',error='' WHERE id=?", (request_id,))
            return True
        if task['status'] != 'running' or task['operation_status'] is not None:
            return True
    workspace = resolve_db_path()
    if not _reserve(workspace, request_id, task['conversation_id']):
        if is_running(request_id):
            return True
        raise StudioBusy('工作台正忙，本次图片未提交。请在当前图片任务结束后重试。')
    try:
        if source is not None:
            from .chat_image_edit import prepare_chat_edit
            connection, render = prepare_chat_edit(source=source, conversation_id=task['conversation_id'],
                                                   operation_id=request_id, prompt=task['prompt'])
        else:
            connection = bind_image_selection('image.generate', None, comparison_key=None, resolver=resolve_purpose_connection)
            adapter = connection_image_adapter(connection)
            call = ModelRequest(messages=[AgentMessage(role='user', content=task['prompt'])], image_generation=True,
                                image_size=adapter.size_for_wire('generate', task['size']), allow_option_fallback=False)

            async def render():
                async with adapter.open(connection) as provider:
                    return await provider.generate(call)

        worker = asyncio.create_task(_execute_chat(task, connection, render), name=f'image-studio-{request_id}')
        with _lock:
            _active[workspace] = (request_id, task['conversation_id'], worker)
        worker.add_done_callback(lambda finished: _retire(workspace, finished))
    finally:
        release_edit(request_id)
    return True


async def _execute_chat(task: Row, connection: dict, render: Callable[[], Awaitable[ModelResponse]]) -> None:
    if not _claim_chat_request(task, connection):
        return
    task_id, message_id = task['id'], task['assistant_message_id']
    try:
        with model_call_scope(connection, task_id, selection_reason=connection.get('selection_reason', '')), \
                media_charge(connection, task_id, 'image', 1):
            response = await render()
        result = persist_images(task_id, response, connection['model_name'], prompt=task['prompt'],
                                run_started_at=task['run_started_at'])
        _publish(task_id, task['conversation_id'], result, '', message_id)
    except asyncio.CancelledError:
        _set_error(task_id, 'uncertain', _UNCERTAIN, message_id)
        raise
    except PlatformQuotaExceeded as exc:
        _set_error(task_id, 'failed', str(exc), message_id)
    except Exception as exc:
        upstream = exc.__cause__ if isinstance(exc, ModelProviderError) else exc
        error = image_request_error(upstream) if isinstance(upstream, APIError) else exc
        rejected = isinstance(error, ImageRequestError) and error.definitely_rejected
        _set_error(task_id, 'failed' if rejected else 'uncertain', str(error) if rejected else _UNCERTAIN, message_id)


async def resume_chat_proposal(message_id: int, request_id: str) -> bool:
    """按持久的原消息绑定恢复任务，返回是否识别为新版任务。"""
    try:
        while True:
            try:
                return _schedule_chat_proposal(message_id, request_id)
            except StudioBusy:
                # 恢复扫描可能遇到在用的编辑或生图槽位，待其释放后重新核对持久状态。
                while current_task_id() is not None:
                    await asyncio.sleep(0.1)
    except (ValueError, SecretStoreUnavailable, PlatformQuotaExceeded) as exc:
        reason = submission_error_message(exc)
        if record_chat_submission_failure(message_id, request_id, reason):
            from ..db import row_to_dict
            from .service import fail_image_proposal
            with connect() as conn:
                message = row_to_dict(conn.execute('SELECT * FROM chat_messages WHERE id=?', (message_id,)).fetchone())
            if message is not None:
                fail_image_proposal(message, reason)
        return True


async def recover_chat_proposals() -> None:
    """启动时按当前用户工作区顺序恢复可执行任务和待绑定结果。"""
    with connect() as conn:
        rows = conn.execute(_CHAT_BINDING + " AND (t.status='running' OR (t.status='uncertain' AND o.status='done')) "
                            "ORDER BY t.created_at,t.id").fetchall()
    for row in rows:
        await resume_chat_proposal(row['assistant_message_id'], row['id'])
        with _lock:
            active = _live_generation(resolve_db_path())
        if active and active[0] == row['id']:
            await asyncio.shield(active[2])


async def submit_chat_proposal(message_id: int, request_id: str) -> str:
    """把对话里已落库的图片请求直接提交到所属会话，使用默认图片模型和自动画幅。

    返回图片任务编号；模型未配置、工作台正忙等情况抛出 ``ValueError`` 或 ``SecretStoreUnavailable``，
    平台模型额度用完时抛出 ``PlatformQuotaExceeded``。
    """
    if not _schedule_chat_proposal(message_id, request_id):
        raise StudioConflict('原图片任务未提交，请重新发送生成请求。')
    return request_id


@asynccontextmanager
async def _open_generation(adapter: ImageAdapter, connection: dict, prompt: str,
                           wire_size: str | None, reference_image: bytes | None, *, apply_design: bool):
    if reference_image is not None:
        async with adapter.open_reference_generator(connection) as provider:
            yield partial(provider.generate_with_reference, reference_image, prompt, size=wire_size), provider.name, prompt
        return
    effective_prompt = image_design_prompt(prompt) if apply_design else prompt
    call = ModelRequest(messages=[AgentMessage(role="user", content=effective_prompt)], image_generation=True,
                        image_size=wire_size, allow_option_fallback=False)
    async with adapter.open(connection) as provider:
        yield partial(provider.generate, call), provider.name, effective_prompt


def _can_resume_agent_task(conn: Connection, task_id: str, conversation_id: int, run_id: str) -> bool:
    return conn.execute(
        "SELECT 1 FROM image_studio_tasks t JOIN agent_execution_runs r ON r.conversation_id=t.conversation_id "
        "WHERE t.id=? AND t.conversation_id=? AND t.status='running' AND r.run_id=? "
        "AND r.route_kind='image_skill' AND r.status='running' AND r.cancel_requested=0 "
        "AND NOT EXISTS (SELECT 1 FROM chat_image_operations o WHERE o.id=t.id)",
        (task_id, conversation_id, run_id),
    ).fetchone() is not None


async def submit(request: GenerateIn, *, source_message_id: int | None = None, conversation_id: int | None = None,
                 agent_source: dict | None = None, agent_mode: Literal["generate", "edit"] | None = None,
                 agent_run_id: str | None = None) -> str:
    """提交一次后台图片任务并返回任务编号，重复提交返回原编号。

    Agent 调用须指定会话和操作。显式 Skill 提供原运行编号，以便续派仍未登记发送的任务，并在发送前核对停止状态。
    生成可带一张已授权参考图。编辑须带原图，并沿用对话编辑选模和自动画幅。
    输入、图片授权或模型能力无效时抛出 ValueError，工作区忙时抛出 StudioBusy。
    """
    if agent_mode not in (None, "generate", "edit") or (agent_source is not None and agent_mode is None):
        raise ValueError("请指定有效的智能体图片操作")
    agent_task = agent_mode is not None
    if agent_task and conversation_id is None:
        raise ValueError("智能体图片任务必须指定所属对话")
    if agent_mode == "edit":
        if agent_source is None:
            raise ValueError("编辑图片需要一张原图")
        if request.profile_id is not None or request.size != "auto" or request.comparison_key is not None:
            raise ValueError("智能体图片编辑使用对话选模和自动画幅")
    source = _AgentImageSource.model_validate(agent_source) if agent_source is not None else None
    prompt = (request._raw_prompt or request.prompt) if agent_task else request.prompt
    workspace = resolve_db_path()
    task_id = str(request.request_id)
    # 重放只核对任务身份，不重新读取图片或绑定模型。
    digest = _request_digest(prompt, request.profile_id, request.size, source_message_id)
    if agent_task:
        identity = [digest, agent_mode, conversation_id, source.model_dump() if source else None]
        digest = "agent-v1:" + hashlib.sha256(json_dump(identity).encode()).hexdigest()
    with connect() as conn:
        if _existing(conn, task_id, digest) and (
            agent_run_id is None or is_running(task_id)
            or not _can_resume_agent_task(conn, task_id, conversation_id, agent_run_id)
        ):
            return task_id
    generated_asset_id = source.id if source and source.kind == "generated" else None
    if agent_mode == "edit":
        from .chat_image_edit import prepare_chat_edit
        connection, render = prepare_chat_edit(source=source.model_dump(), conversation_id=conversation_id,
                                               operation_id=task_id, prompt=prompt)
        renderer = nullcontext((render, connection["model_protocol"], prompt))
    else:
        # 会话生成图的外发遵循原图编辑的数据边界，避免换服务时静默发送已有图片。
        connection = bind_image_selection("image.edit" if generated_asset_id else "image.generate", request.profile_id,
                                          asset_id=generated_asset_id, comparison_key=request.comparison_key,
                                          resolver=resolve_purpose_connection)
        adapter = connection_image_adapter(connection)
        reference_image = None
        if source is not None:
            from .chat_image_edit import _read_source
            wire_size = adapter.size_for_reference(request.size)
            try:
                reference_image = _read_source(source.model_dump(), conversation_id)
            except ValueError:
                raise
            except Exception as exc:
                raise ValueError("参考图读取失败，请重新发送参考图") from exc
        else:
            wire_size = adapter.size_for_wire("generate", request.size)
        renderer = _open_generation(adapter, connection, prompt, wire_size, reference_image,
                                    apply_design=not agent_task and source_message_id is None)

    reserved = False
    try:
        with connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            if source_message_id is not None and not agent_task:
                if _proposal_prompt(conn, source_message_id, task_id) != prompt:
                    raise StudioConflict("图片建议已变化，请重新核对后再提交")
            existing = _existing(conn, task_id, digest)
            if existing and (agent_run_id is None or is_running(task_id)
                             or not _can_resume_agent_task(conn, task_id, conversation_id, agent_run_id)):
                return task_id
            if not existing and conn.execute("SELECT 1 FROM chat_image_operations WHERE id=?", (task_id,)).fetchone():
                raise StudioConflict("此请求编号已用于其他图片操作")
            if agent_task:
                if conn.execute("SELECT 1 FROM conversations WHERE id=?", (conversation_id,)).fetchone() is None:
                    raise ValueError("图片任务所属对话不存在")
                if source_message_id is not None and conn.execute(
                    "SELECT 1 FROM chat_messages WHERE id=? AND conversation_id=? AND role='assistant'",
                    (source_message_id, conversation_id),
                ).fetchone() is None:
                    raise ValueError("图片任务所属回复不存在")
            # Make creation of the conversation, user turn and receipt atomic.
            # A Chat image turn reuses its own conversation; only the standalone
            # Studio workspace creates a dedicated one.
            cid = conversation_id if conversation_id is not None else \
                conn.execute("INSERT INTO conversations(title,kernel) VALUES ('图片创作','tuantuan')").lastrowid
            # Never acquire SQLite locks with the in-memory reservation lock held.
            reserved = _reserve(workspace, task_id, cid)
            if not reserved:
                raise StudioBusy("工作台正忙，本次图片未提交。请在当前图片任务结束后重试。")
            if conversation_id is None:
                conn.execute("INSERT INTO conversation_tasks(conversation_id,title) VALUES (?,'当前任务')", (cid,))
                conn.execute("INSERT INTO chat_messages(conversation_id,role,content,payload_json) VALUES (?,'user',?,'{}')",
                             (cid, request.prompt))
            if not existing:
                conn.execute("INSERT INTO image_studio_tasks(id,request_hash,conversation_id,prompt,profile_id,model_name,size,source_asset_id,status) "
                             "VALUES (?,?,?,?,?,?,?,?,'running')", (task_id, digest, cid, prompt,
                             request.profile_id, connection["model_name"], request.size,
                             generated_asset_id if agent_mode == "edit" else None))
        # create_task copies contextvars, including the authenticated workspace.
        task = asyncio.create_task(
            _execute(task_id, cid, connection, renderer, source_message_id=source_message_id,
                     agent_task=agent_task, agent_run_id=agent_run_id),
            name=f"image-studio-{task_id}",
        )
        with _lock:
            _active[workspace] = (task_id, cid, task)
        task.add_done_callback(lambda finished: _retire(workspace, finished))
    finally:
        if reserved:
            release_edit(task_id)
    return task_id


def _retire(workspace: Path, task: asyncio.Task) -> None:
    with _lock:
        active = _active.get(workspace)
        if active and active[2] is task:
            del _active[workspace]
    if not task.cancelled() and task.exception() is not None:
        # Never log a provider response, user prompt or key. A stale running
        # receipt appears uncertain and is never automatically resumed.
        log.error("图片任务未能写入最终状态")


def _set_error(task_id: str, status: str, message: str, source_message_id: int | None = None,
               *, agent_task: bool = False) -> None:
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        changed = conn.execute("UPDATE image_studio_tasks SET status=?,error=? WHERE id=? AND status='running'",
                               (status, message, task_id))
        # 对话里的图片请求由原回复展示任务状态，不再另插一条说明消息。
        if changed.rowcount and source_message_id is None and not agent_task:
            # The linked conversation must not look unanswered, but an unknown
            # outcome is not proof of failure. Publish the same safe explanation.
            conn.execute("INSERT INTO chat_messages(conversation_id,role,content,payload_json) "
                         "SELECT conversation_id,'assistant',?,'{}' FROM image_studio_tasks WHERE id=?",
                         (message, task_id))


def _publish(task_id: str, cid: int, result: dict, provider: str, source_message_id: int | None = None,
             *, agent_task: bool = False) -> None:
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        # Agent 运行的最终回复会自行绑定资产。只有独立工作台创建结果消息。
        message_id = source_message_id
        if message_id is None and not agent_task:
            agent = {**result, "provider": provider, "platform": "local", "rounds": 1, "status": "done", "events": []}
            message_id = conn.execute(
                "INSERT INTO chat_messages(conversation_id,role,content,payload_json) VALUES (?,'assistant',?,?)",
                (cid, result["content"], json_dump({"agent": agent})),
            ).lastrowid
        if message_id is not None:
            conn.execute("UPDATE chat_image_assets SET message_id=? WHERE operation_id=?", (message_id, task_id))
        conn.execute("UPDATE conversations SET updated_at=CURRENT_TIMESTAMP WHERE id=?", (cid,))
        conn.execute("UPDATE image_studio_tasks SET status='done',error='' WHERE id=?", (task_id,))


async def _execute(task_id: str, cid: int, connection: dict,
                   renderer: AbstractAsyncContextManager[tuple[Callable[[], Awaitable[ModelResponse]], str, str]],
                   *, source_message_id: int | None = None, agent_task: bool = False,
                   agent_run_id: str | None = None) -> None:
    def record_error(status: str, message: str) -> None:
        _set_error(task_id, status, message, source_message_id, agent_task=agent_task)

    sent = False
    try:
        async with renderer as (render, provider_name, prompt):
            cached = begin_generation(task_id, cid, connection, agent_run_id=agent_run_id)
            if cached is None:
                with model_call_scope(connection, task_id, selection_reason=connection.get("selection_reason", "")), \
                        media_charge(connection, task_id, "image", 1):
                    sent = True
                    try:
                        response = await render()
                    except (ModelProviderError, APIError) as exc:
                        upstream = exc if isinstance(exc, APIError) else exc.__cause__
                        if isinstance(upstream, APIError):
                            raise image_request_error(upstream) from None
                        raise
                cached = persist_images(task_id, response, connection["model_name"], prompt=prompt)
            _publish(task_id, cid, cached, provider_name, source_message_id, agent_task=agent_task)
    except asyncio.CancelledError:
        # 进程关闭时保留尚未登记的显式任务。主动停止由运行的持久取消标记控制。
        if sent or agent_run_id is None:
            record_error("uncertain" if sent else "failed", _UNCERTAIN if sent else "任务已在调用前停止。")
        raise
    except Exception as exc:
        if isinstance(exc, PlatformQuotaExceeded):
            record_error("failed", str(exc))
            return
        # 下游保存或解码失败，以及网络中断和 5xx，都不能证明服务没有执行。
        if isinstance(exc, ImageRequestError):
            record_error("failed" if exc.definitely_rejected else "uncertain", str(exc))
            return
        if not sent and agent_run_id is not None and isinstance(exc, ModelProviderError):
            if exc.code in {"image_generation_uncertain", "image_operation_conflict"}:
                return  # 已有发送登记，落库由持有发送权的执行器负责。
            if exc.code == "image_run_stopped":
                record_error("failed", str(exc))
                return
        if not sent:
            record_error("failed", "尚未调用生图服务，请检查模型配置。")
            return
        record_error("uncertain", _UNCERTAIN)

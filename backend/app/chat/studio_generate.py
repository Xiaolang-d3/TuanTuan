"""One explicit, non-retriable paid image generation in the current workspace."""
from __future__ import annotations

import asyncio
import hashlib
import logging
import threading
from pathlib import Path
from sqlite3 import Connection, Row
from uuid import UUID

from openai import APIError
from pydantic import BaseModel, ConfigDict, Field, field_validator

from ..agent.image_design_skill import image_design_prompt
from ..agent.image_selection import bind_image_selection
from ..agent.model_purposes import resolve_purpose_connection, selection_catalog
from ..db import connect, json_dump
from ..domain import AgentMessage, ModelRequest
from ..model_protocol import model_protocol_for_profile
from ..models import ModelProviderError
from ..models.image_adapters import ImageAdapter, ImageSize, connection_image_adapter, image_adapter
from ..models.image_errors import ImageRequestError, image_request_error
from ..models.selection import select_model_for_purpose
from ..observability.model_context import model_call_scope
from ..workspace import resolve_db_path
from .image_assets import begin_generation, persist_images

log = logging.getLogger(__name__)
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


class SubmitChatProposalIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: UUID
    profile_id: str | None = Field(default=None, min_length=1, max_length=120)
    size: ImageSize = "auto"
    comparison_key: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


class GenerateIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: UUID
    prompt: str = Field(min_length=1, max_length=8000)
    profile_id: str | None = Field(default=None, min_length=1, max_length=120)
    size: ImageSize = "auto"
    comparison_key: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")

    @field_validator("prompt")
    @classmethod
    def nonblank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("请填写画面描述")
        return value.strip()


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
           WHERE t.id=? AND t.request_hash=? AND t.prompt=?
             AND t.source_asset_id IS NULL AND t.status='done' AND o.status='done'
           LIMIT 1""",
        (proposal["request_id"], digest, prompt),
    ).fetchone()
    return prompt if success else None


async def submit_chat_proposal(message_id: int, confirmation: SubmitChatProposalIn) -> str:
    with connect() as conn:
        prompt = _proposal_prompt(conn, message_id, str(confirmation.request_id))
        conversation_id = conn.execute("SELECT conversation_id FROM chat_messages WHERE id=?", (message_id,)).fetchone()[0]
    request = GenerateIn(request_id=confirmation.request_id, prompt=prompt, profile_id=confirmation.profile_id,
                          size=confirmation.size, comparison_key=confirmation.comparison_key)
    return await submit(request, source_message_id=message_id, conversation_id=conversation_id)


async def submit(request: GenerateIn, *, source_message_id: int | None = None, conversation_id: int | None = None) -> str:
    workspace = resolve_db_path()
    task_id = str(request.request_id)
    # Do not re-resolve the image model during replay. Chat confirmation also
    # binds the idempotency key to the exact saved proposal and its source turn.
    digest = _request_digest(request.prompt, request.profile_id, request.size, source_message_id)
    with connect() as conn:
        if _existing(conn, task_id, digest):
            return task_id
    connection = bind_image_selection("image.generate", request.profile_id,
                                      comparison_key=request.comparison_key, resolver=resolve_purpose_connection)
    adapter = connection_image_adapter(connection)
    wire_size = adapter.size_for_wire("generate", request.size)

    reserved = False
    try:
        with connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            if source_message_id is not None and _proposal_prompt(conn, source_message_id, task_id) != request.prompt:
                raise StudioConflict("图片建议已变化，请重新核对后再提交")
            if _existing(conn, task_id, digest):
                return task_id
            if conn.execute("SELECT 1 FROM chat_image_operations WHERE id=?", (task_id,)).fetchone():
                raise StudioConflict("此请求编号已用于其他图片操作")
            # Make creation of the conversation, user turn and receipt atomic.
            # A Chat confirmation reuses its own conversation; only the standalone
            # Studio workspace creates a dedicated one.
            cid = conversation_id if conversation_id is not None else \
                conn.execute("INSERT INTO conversations(title,kernel) VALUES ('图片创作','tuantuan')").lastrowid
            # Never acquire SQLite locks with the in-memory reservation lock held.
            reserved = _reserve(workspace, task_id, cid)
            if not reserved:
                raise StudioBusy("工作台正忙，本次未提交。请在当前图片任务结束后重新确认。")
            if conversation_id is None:
                conn.execute("INSERT INTO conversation_tasks(conversation_id,title) VALUES (?,'当前任务')", (cid,))
            # Chat confirmation already shows the full prompt in the proposal card
            # above; the echoed turn only needs to record that it was confirmed.
            echo = "确认生成图片" if conversation_id is not None else request.prompt
            conn.execute("INSERT INTO chat_messages(conversation_id,role,content,payload_json) VALUES (?,'user',?,'{}')",
                         (cid, echo))
            conn.execute("INSERT INTO image_studio_tasks(id,request_hash,conversation_id,prompt,profile_id,model_name,size,status) "
                         "VALUES (?,?,?,?,?,?,?,'running')", (task_id, digest, cid, request.prompt,
                         request.profile_id, connection["model_name"], request.size))
        # create_task copies contextvars, including the authenticated workspace.
        task = asyncio.create_task(
            _execute(task_id, cid, request, connection, adapter, wire_size, exact_prompt=source_message_id is not None),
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


def _set_error(task_id: str, status: str, message: str) -> None:
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        changed = conn.execute("UPDATE image_studio_tasks SET status=?,error=? WHERE id=? AND status='running'",
                               (status, message, task_id))
        if changed.rowcount:
            # The linked conversation must not look unanswered, but an unknown
            # outcome is not proof of failure. Publish the same safe explanation.
            conn.execute("INSERT INTO chat_messages(conversation_id,role,content,payload_json) "
                         "SELECT conversation_id,'assistant',?,'{}' FROM image_studio_tasks WHERE id=?",
                         (message, task_id))


def _publish(task_id: str, cid: int, result: dict, provider: str) -> None:
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        agent = {**result, "provider": provider, "platform": "local", "rounds": 1, "status": "done", "events": []}
        message_id = conn.execute("INSERT INTO chat_messages(conversation_id,role,content,payload_json) VALUES (?,'assistant',?,?)",
                                  (cid, result["content"], json_dump({"agent": agent}))).lastrowid
        conn.execute("UPDATE chat_image_assets SET message_id=? WHERE operation_id=?", (message_id, task_id))
        conn.execute("UPDATE conversations SET updated_at=CURRENT_TIMESTAMP WHERE id=?", (cid,))
        conn.execute("UPDATE image_studio_tasks SET status='done',error='' WHERE id=?", (task_id,))


async def _execute(task_id: str, cid: int, request: GenerateIn, connection: dict,
                   adapter: ImageAdapter, wire_size: str | None, *, exact_prompt: bool = False) -> None:
    sent = False
    try:
        effective_prompt = request.prompt if exact_prompt else image_design_prompt(request.prompt)
        call = ModelRequest(messages=[AgentMessage(role="user", content=effective_prompt)], image_generation=True,
                            image_size=wire_size, allow_option_fallback=False)
        async with adapter.open(connection) as provider:
            cached = begin_generation(task_id, cid, connection)
            if cached is None:
                with model_call_scope(connection, task_id, selection_reason=connection.get("selection_reason", "")):
                    sent = True
                    try:
                        response = await provider.generate(call)
                    except (ModelProviderError, APIError) as exc:
                        upstream = exc if isinstance(exc, APIError) else exc.__cause__
                        if isinstance(upstream, APIError):
                            raise image_request_error(upstream) from None
                        raise
                cached = persist_images(task_id, response, connection["model_name"], prompt=effective_prompt)
            _publish(task_id, cid, cached, provider.name)
    except asyncio.CancelledError:
        _set_error(task_id, "uncertain" if sent else "failed", _UNCERTAIN if sent else "任务已在调用前停止。")
        raise
    except Exception as exc:
        # Downstream storage/decoding failures, timeout, disconnect and 5xx do
        # not prove non-execution. Never store arbitrary upstream error strings.
        if isinstance(exc, ImageRequestError):
            _set_error(task_id, "failed" if exc.definitely_rejected else "uncertain", str(exc))
        elif not sent:
            _set_error(task_id, "failed", "尚未调用生图服务，请检查模型配置。")
        else:
            _set_error(task_id, "uncertain", _UNCERTAIN)

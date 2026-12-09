"""Cancellation shared by model requests and tool execution."""

from __future__ import annotations

import asyncio
import threading
from collections.abc import Coroutine
from pathlib import Path
from typing import TYPE_CHECKING, Any, TypeVar

from ..workspace import resolve_db_path

if TYPE_CHECKING:
    from .run_store import AgentRunStore

_OperationResult = TypeVar("_OperationResult")

_waiters_lock = threading.Lock()
_cancel_waiters: dict[tuple[str, str], list[tuple[asyncio.AbstractEventLoop, asyncio.Event]]] = {}


class RunCancellationRequested(Exception):
    """The user requested cancellation through the durable run store."""


def _cancel_key(db_path: str | Path | None, run_id: str) -> tuple[str, str]:
    return (str(resolve_db_path(db_path).resolve()), run_id)


def notify_run_cancelled(db_path: str | Path | None, run_id: str) -> None:
    """唤醒正在等待指定运行取消信号的协程，消除定时轮询 SQLite。"""
    key = _cancel_key(db_path, run_id)
    with _waiters_lock:
        waiters = list(_cancel_waiters.get(key, ()))
    if not waiters:
        return
    try:
        running_loop = asyncio.get_running_loop()
    except RuntimeError:
        running_loop = None
    for loop, event in waiters:
        if loop.is_closed():
            continue
        if running_loop is loop:
            event.set()
            continue
        try:
            loop.call_soon_threadsafe(event.set)
        except RuntimeError:
            pass


def is_run_cancel_requested(store: AgentRunStore | None, run_id: str | None) -> bool:
    """Return whether a durable run has a pending user cancellation."""
    return store is not None and run_id is not None and store.is_cancel_requested(run_id)


async def await_with_cancellation(
    operation: Coroutine[Any, Any, _OperationResult],
    store: AgentRunStore | None,
    run_id: str | None,
) -> _OperationResult:
    """Return the operation result, or stop it and raise RunCancellationRequested."""
    if store is None or run_id is None:
        return await operation
    loop = asyncio.get_running_loop()
    cancel_event = asyncio.Event()
    waiter = (loop, cancel_event)
    key = _cancel_key(getattr(store, "db_path", None), run_id)
    with _waiters_lock:
        _cancel_waiters.setdefault(key, []).append(waiter)
    task: asyncio.Task[_OperationResult] | None = None
    cancel_task: asyncio.Task[bool] | None = None
    try:
        # 先注册 waiter 再查一次持久化标记，避免注册窗口期错过取消信号。
        if is_run_cancel_requested(store, run_id):
            operation.close()
            raise RunCancellationRequested()
        task = asyncio.create_task(operation)
        cancel_task = asyncio.create_task(cancel_event.wait())
        done, _ = await asyncio.wait({task, cancel_task}, return_when=asyncio.FIRST_COMPLETED)
        if task in done:
            cancel_task.cancel()
            await asyncio.gather(cancel_task, return_exceptions=True)
            return await task
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        raise RunCancellationRequested()
    finally:
        with _waiters_lock:
            waiters = _cancel_waiters.get(key)
            if waiters is not None:
                try:
                    waiters.remove(waiter)
                except ValueError:
                    pass
                if not waiters:
                    _cancel_waiters.pop(key, None)
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        if cancel_task is not None and not cancel_task.done():
            cancel_task.cancel()
            await asyncio.gather(cancel_task, return_exceptions=True)

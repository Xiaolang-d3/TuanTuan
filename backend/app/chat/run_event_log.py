from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from ..db import connect, json_dump


def append_run_events(
    db_path: str | Path | None,
    run_id: str,
    entries: list[tuple[int, str, dict[str, Any]]],
) -> None:
    """将运行流事件批量追加到 SQLite，支持跨进程与重启后重放。"""
    if not entries:
        return
    rows = [(run_id, seq, event_name, json_dump(payload)) for seq, event_name, payload in entries]
    with connect(db_path) as conn:
        conn.executemany(
            """
            INSERT OR IGNORE INTO agent_run_events (run_id, seq, event_name, payload_json)
            VALUES (?, ?, ?, ?)
            """,
            rows,
        )


def read_run_events(
    db_path: str | Path | None,
    run_id: str,
    *,
    after_seq: int = 0,
    limit: int = 500,
) -> list[tuple[int, tuple[str, dict[str, Any]]]]:
    """读取指定运行在 after_seq 之后按序号排列的持久化事件。"""
    with connect(db_path) as conn:
        rows = conn.execute(
            """
            SELECT seq, event_name, payload_json
            FROM agent_run_events
            WHERE run_id = ? AND seq > ?
            ORDER BY seq ASC
            LIMIT ?
            """,
            (run_id, max(0, int(after_seq)), max(1, int(limit))),
        ).fetchall()
    events: list[tuple[int, tuple[str, dict[str, Any]]]] = []
    for row in rows:
        try:
            payload = json.loads(row["payload_json"] or "{}")
        except (ValueError, TypeError):
            payload = {}
        events.append((int(row["seq"]), (str(row["event_name"]), payload if isinstance(payload, dict) else {})))
    return events


def has_run_events(db_path: str | Path | None, run_id: str) -> bool:
    """判断运行事件表中是否存在指定运行的事件记录。"""
    with connect(db_path) as conn:
        return conn.execute(
            "SELECT 1 FROM agent_run_events WHERE run_id = ? LIMIT 1",
            (run_id,),
        ).fetchone() is not None


def has_text_before(db_path: str | Path | None, run_id: str, seq: int) -> bool:
    """判断指定序号之前是否已开始正文流，避免续接时重复发送 TEXT_MESSAGE_START。"""
    if seq <= 0:
        return False
    with connect(db_path) as conn:
        return conn.execute(
            """
            SELECT 1 FROM agent_run_events
            WHERE run_id = ? AND seq <= ? AND event_name IN ('text_delta', 'text_reset')
            LIMIT 1
            """,
            (run_id, int(seq)),
        ).fetchone() is not None


def prune_run_events(
    db_path: str | Path | None,
    *,
    max_age_hours: int = 24,
    max_runs: int = 64,
) -> None:
    """按时间和保留条数清理已完成运行的持久化事件，防止数据库无限增长。"""
    with connect(db_path) as conn:
        conn.execute(
            """
            DELETE FROM agent_run_events
            WHERE created_at < datetime('now', ?)
              AND run_id NOT IN (
                  SELECT run_id FROM agent_execution_runs WHERE status IN ('running', 'queued')
              )
            """,
            (f"-{max(1, int(max_age_hours))} hours",),
        )
        conn.execute(
            """
            DELETE FROM agent_run_events
            WHERE run_id NOT IN (
                SELECT run_id
                FROM agent_run_events
                GROUP BY run_id
                ORDER BY MAX(created_at) DESC, MAX(seq) DESC
                LIMIT ?
            )
              AND run_id NOT IN (
                SELECT run_id FROM agent_execution_runs WHERE status IN ('running', 'queued')
            )
            """,
            (max(1, int(max_runs)),),
        )

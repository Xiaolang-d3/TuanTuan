"""导出单次运行的诊断记录，只含步骤状态、耗时、错误码和模型调用，用于定位失败环节。"""
from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from ..db import connect, rows_to_dicts
from ..domain import AgentRunResult

# 事件 data 中可导出的字段，均为运行时写入的状态码或计数。
# 事件 message、计划标题、缺口说明和引文可能含用户原话或网页正文，一律不导出。
_EVENT_FIELDS = (
    "code", "error_code", "review_issue", "repair_error_code", "issue", "decision",
    "retry_number", "retryable", "stage", "criteria_count", "supported_count", "source_count",
)
_SEARCH_TOOLS = frozenset({"search_public_web", "research_company"})


def run_diagnostics(message_id: int, db_path: str | Path | None = None) -> dict[str, Any] | None:
    """返回助手消息所绑定运行的诊断记录。

    参数：message_id 为助手消息 ID；db_path 为工作区数据库，默认使用当前工作区。
    返回：可序列化为 JSON 的诊断记录。网页只保留检索词和来源域名，不含正文、摘录、完整网址和提示词。
    消息没有绑定运行或运行尚未结束时返回 None。
    """
    with connect(db_path) as conn:
        run = conn.execute(
            "SELECT run_id, route_kind, result_json FROM agent_execution_runs WHERE assistant_message_id = ?",
            (message_id,),
        ).fetchone()
        if run is None or not run["result_json"]:
            return None
        # 监控表不存提示词和回答；error_message 可能带上游原文，base_url 可能暴露私有地址，均不导出。
        calls = rows_to_dicts(conn.execute(
            """
            SELECT created_at, request_kind, stage, status, error_code, latency_ms, model_name, input_tokens, output_tokens
            FROM model_service_events WHERE run_id = ? ORDER BY id
            """,
            (run["run_id"],),
        ).fetchall())
    result = AgentRunResult.model_validate_json(run["result_json"])
    steps = []
    for event in result.events:
        step = {
            "round": event.round, "tool": event.tool_name, "status": event.status,
            "started_at": event.started_at, "duration_ms": event.duration_ms,
            **{key: event.data[key] for key in _EVENT_FIELDS if isinstance(event.data.get(key), (str, int, bool))},
        }
        if event.tool_name in _SEARCH_TOOLS:
            step["query"] = str(event.data.get("arguments", {}).get("query") or "")
            step["domains"] = list(dict.fromkeys(
                urlsplit(item["url"]).hostname or "" for item in event.data.get("sources", [])
                if isinstance(item, dict) and isinstance(item.get("url"), str)
            ))
        steps.append(step)
    return {
        "version": 1,
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "run_id": run["run_id"],
        "route": run["route_kind"],
        "status": result.status,
        "stop_reason": result.stop_reason,
        "error_code": result.error.code if result.error else "",
        "rounds": result.rounds,
        "model": result.model_selection.get("model_name", ""),
        "started_at": result.started_at,
        "completed_at": result.completed_at,
        "duration_ms": result.duration_ms,
        "steps": steps,
        "model_calls": calls,
    }

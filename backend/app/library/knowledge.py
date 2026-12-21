"""Durable knowledge proposals and review; IDs are persisted, never derived from text."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Literal

from ..db import connect, json_dump, row_to_dict


KNOWLEDGE_STATUSES = {"pending", "confirmed", "disputed", "retracted", "superseded"}
def _validated_id(item_id: int) -> int:
    if item_id <= 0:
        raise ValueError("知识标识不合法")
    return item_id


def _loads(value: str | None, fallback: Any) -> Any:
    try:
        return json.loads(value or "")
    except (TypeError, ValueError):
        return fallback


def _response(row: Any) -> dict[str, Any]:
    item = row_to_dict(row) or {}
    if not item:
        return item
    item["id"] = int(item["id"])
    item["status"] = {
        "pending": "pending",
        "disputed": "disputed",
    }.get(item.get("status") or "pending", item.get("status") or "pending")
    if not isinstance(item.get("value"), dict):
        item["value"] = _loads(item.pop("value_json", None), {})
    if not isinstance(item.get("metadata"), dict):
        item["metadata"] = _loads(item.pop("metadata_json", None), {})
    item["evidence"] = []
    return item


def propose_knowledge(
    *,
    library_id: int = 1,
    category: str,
    statement: str,
    canonical_key: str = "",
    value: dict[str, Any] | None = None,
    sensitivity: str = "private",
    status: Literal["pending", "confirmed"] = "pending",
    confidence: float = 0.0,
    source_id: int | None = None,
    excerpt: str = "",
    locator: str = "",
    source_kind: str = "agent_proposal",
    restore_existing: bool = False,
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    """创建待确认或直接确认的知识条目；默认保留已撤回状态，显式恢复时可重新确认。"""
    normalized_category = " ".join(category.split())[:50]
    if not normalized_category:
        raise ValueError("知识类别不能为空")
    clean_statement = " ".join(statement.split())
    if library_id != 1:
        raise ValueError("资料库标识不合法")
    if not clean_statement:
        raise ValueError("知识内容不能为空")
    if sensitivity not in {"public", "private", "sensitive"}:
        raise ValueError("知识敏感级别不合法")
    if status not in {"pending", "confirmed"}:
        raise ValueError("知识状态不合法")
    clean_key = canonical_key.strip()[:200]
    item_id: int | None = None
    with connect(db_path) as conn:
        conn.execute("INSERT OR IGNORE INTO library_metadata (id) VALUES (1)")
        existing = None
        if clean_key:
            existing = conn.execute(
                """
                SELECT * FROM library_knowledge
                WHERE library_id = ? AND canonical_key = ?
                  AND status IN ('pending', 'confirmed', 'disputed', 'retracted')
                ORDER BY CASE status
                    WHEN 'confirmed' THEN 0
                    WHEN 'pending' THEN 1
                    WHEN 'disputed' THEN 2
                    WHEN 'retracted' THEN 3
                    ELSE 4
                END, id DESC
                LIMIT 1
                """,
                (library_id, clean_key),
            ).fetchone()
        if existing is None:
            existing = conn.execute(
                """
                SELECT * FROM library_knowledge
                WHERE library_id = ? AND category = ? AND statement = ?
                  AND status IN ('pending', 'confirmed', 'disputed', 'retracted')
                ORDER BY CASE status
                    WHEN 'confirmed' THEN 0
                    WHEN 'pending' THEN 1
                    WHEN 'disputed' THEN 2
                    WHEN 'retracted' THEN 3
                    ELSE 4
                END, id DESC
                LIMIT 1
                """,
                (library_id, normalized_category, clean_statement),
            ).fetchone()
        if existing is not None:
            item_id = int(existing["id"])
            can_restore = restore_existing and existing["status"] in ("retracted", "disputed")
            if status == "confirmed" and (existing["status"] == "pending" or can_restore):
                conn.execute(
                    """
                    UPDATE library_knowledge
                    SET status = 'confirmed',
                        sensitivity = CASE WHEN ? THEN ? ELSE sensitivity END,
                        reviewed_at = CURRENT_TIMESTAMP,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = ?
                    """,
                    (can_restore, sensitivity, item_id),
                )
                _touch_revision(conn)
        if item_id is None:
            cursor = conn.execute(
                """
                INSERT INTO library_knowledge (
                    library_id, category, statement, canonical_key, value_json,
                    status, sensitivity, confidence, source_kind, reviewed_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? = 'confirmed' THEN CURRENT_TIMESTAMP ELSE NULL END)
                """,
                (
                    library_id,
                    normalized_category,
                    clean_statement[:5000],
                    clean_key,
                    json_dump(value or {}),
                    status,
                    sensitivity,
                    max(0.0, min(1.0, float(confidence))),
                    source_kind[:50],
                    status,
                ),
            )
            item_id = int(cursor.lastrowid)
            if status == "confirmed":
                _touch_revision(conn)
            if source_id is not None or excerpt.strip() or locator.strip():
                conn.execute(
                    """
                    INSERT INTO library_evidence (
                        knowledge_id, source_id, excerpt, locator
                    ) VALUES (?, ?, ?, ?)
                    """,
                    (item_id, source_id, excerpt.strip()[:5000], locator.strip()[:500]),
                )
    return get_knowledge(item_id, db_path=db_path) or {}


def _read_knowledge(where: str, values: list[str | int], db_path: str | Path | None) -> list[dict[str, Any]]:
    with connect(db_path) as conn:
        # 两次批量查询读取同一快照，避免并发审核使条目与证据不一致。
        conn.execute("BEGIN")
        items = {row["id"]: _response(row) for row in conn.execute(
            f"SELECT * FROM library_knowledge WHERE {where} "
            "ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, id DESC",
            values,
        )}
        if items:
            for row in conn.execute(f"""
                SELECT e.knowledge_id, e.source_id, COALESCE(NULLIF(s.title, ''), '来源资料') AS source_title,
                       e.excerpt, e.locator, e.created_at
                FROM library_evidence e LEFT JOIN library_sources s ON s.id = e.source_id
                WHERE e.knowledge_id IN (SELECT id FROM library_knowledge WHERE {where})
                ORDER BY e.knowledge_id, e.id
            """, values):
                evidence = dict(row)
                items[evidence.pop("knowledge_id")]["evidence"].append(evidence)
    return list(items.values())


def get_knowledge(item_id: int, db_path: str | Path | None = None) -> dict[str, Any] | None:
    """按正整数 ID 读取知识及证据，未找到返回 None，无效 ID 抛出 ValueError。"""
    items = _read_knowledge("id = ?", [_validated_id(item_id)], db_path)
    return items[0] if items else None


def list_knowledge(
    *,
    library_id: int = 1,
    status: str | None = None,
    category: str | None = None,
    db_path: str | Path | None = None,
) -> list[dict[str, Any]]:
    """按资料库、状态和类别返回知识及证据；未知状态抛出 ValueError。"""
    if status is not None and status not in KNOWLEDGE_STATUSES:
        raise ValueError("知识状态不合法")
    clauses = ["library_id = ?"]
    values: list[str | int] = [library_id]
    if status is not None:
        clauses.append("status = ?")
        values.append(status)
    if category:
        clauses.append("category = ?")
        values.append(category)
    return _read_knowledge(" AND ".join(clauses), values, db_path)


def list_panel_knowledge(db_path: str | Path | None = None) -> list[dict[str, Any]]:
    """读取指定工作区面板展示的待确认和已确认知识，排除历史求职分类。"""
    return _read_knowledge(
        "library_id = 1 AND status IN ('pending', 'confirmed') "
        "AND category NOT IN ('career_goal', 'career_strategy', 'job_preference')",
        [], db_path,
    )


def review_knowledge(
    item_id: int,
    *,
    action: Literal["confirm", "edit", "reject", "retract"],
    statement: str = "",
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    internal_id = _validated_id(item_id)
    next_status = {
        "confirm": "confirmed",
        "edit": "confirmed",
        "reject": "disputed",
        "retract": "retracted",
    }[action]
    with connect(db_path) as conn:
        row = conn.execute(
            "SELECT * FROM library_knowledge WHERE id = ?", (internal_id,)
        ).fetchone()
        if row is None:
            raise ValueError("知识条目不存在")
        if row["status"] == "superseded":
            raise ValueError("已合并的知识不能再次审核")
        clean_statement = " ".join(statement.split())
        if action == "edit" and not clean_statement:
            raise ValueError("编辑后内容不能为空")
        conn.execute(
            """
            UPDATE library_knowledge
            SET status = ?, statement = COALESCE(NULLIF(?, ''), statement),
                reviewed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            """,
            (next_status, clean_statement[:5000], internal_id),
        )
        _touch_revision(conn)
    return get_knowledge(item_id, db_path=db_path) or {}


def merge_knowledge(
    source_item_id: int,
    target_item_id: int,
    *,
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    source_id, target_id = _validated_id(source_item_id), _validated_id(target_item_id)
    if source_id == target_id:
        raise ValueError("不能合并同一条知识")
    with connect(db_path) as conn:
        source = conn.execute("SELECT library_id, status, superseded_by_id FROM library_knowledge WHERE id = ?", (source_id,)).fetchone()
        target = conn.execute("SELECT library_id, status, superseded_by_id FROM library_knowledge WHERE id = ?", (target_id,)).fetchone()
        if source is None or target is None or source["library_id"] != target["library_id"]:
            raise ValueError("知识条目不存在或不属于同一资料库")
        if target["status"] == "superseded":
            raise ValueError("不能合并到已被替代的知识")
        if source["status"] == "superseded":
            if source["superseded_by_id"] == target_id:
                return get_knowledge(target_item_id, db_path=db_path) or {}
            raise ValueError("知识已合并到其他条目")
        rows = conn.execute(
            "SELECT source_id, excerpt, locator FROM library_evidence WHERE knowledge_id = ?",
            (source_id,),
        ).fetchall()
        conn.executemany(
            """
            INSERT INTO library_evidence (knowledge_id, source_id, excerpt, locator)
            VALUES (?, ?, ?, ?)
            """,
            ((target_id, row["source_id"], row["excerpt"], row["locator"]) for row in rows),
        )
        conn.execute(
            """
            UPDATE library_knowledge
            SET status = 'superseded', superseded_by_id = ?, reviewed_at = CURRENT_TIMESTAMP,
                updated_at = CURRENT_TIMESTAMP WHERE id = ?
            """,
            (target_id, source_id),
        )
        _touch_revision(conn)
    return get_knowledge(target_item_id, db_path=db_path) or {}


def update_knowledge(
    item_id: int,
    *,
    statement: str | None = None,
    category: str | None = None,
    sensitivity: str | None = None,
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    """更新知识条目内容、分类或敏感级别，保留当前审核状态。"""
    internal_id = _validated_id(item_id)
    next_statement: str | None = None
    if statement is not None:
        next_statement = " ".join(statement.split())[:5000]
        if not next_statement:
            raise ValueError("知识内容不能为空")
    next_category: str | None = None
    if category is not None:
        next_category = category.strip()[:50]
        if not next_category:
            raise ValueError("知识类别不能为空")
    if sensitivity is not None and sensitivity not in {"public", "private", "sensitive"}:
        raise ValueError("知识敏感级别不合法")
    with connect(db_path) as conn:
        row = conn.execute(
            "SELECT status FROM library_knowledge WHERE id = ?", (internal_id,)
        ).fetchone()
        if row is None:
            raise ValueError("知识条目不存在")
        if row["status"] == "superseded":
            raise ValueError("已合并的知识不能编辑")
        conn.execute(
            """
            UPDATE library_knowledge
            SET statement = COALESCE(?, statement),
                category = COALESCE(?, category),
                sensitivity = COALESCE(?, sensitivity),
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            """,
            (next_statement, next_category, sensitivity, internal_id),
        )
        _touch_revision(conn)
    return get_knowledge(internal_id, db_path=db_path) or {}


def search_library_knowledge(
    query: str,
    *,
    limit: int = 10,
    collection_id: int | None = None,
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    """在已加入知识库的文档片段与知识条目中执行混合检索，严格隔离对话附件。"""
    from ..knowledge.service import search_knowledge

    clean_query = query.strip()
    if not clean_query:
        return {"query": "", "chunks": [], "facts": []}
    with connect(db_path) as conn:
        if collection_id is not None and not conn.execute(
            "SELECT 1 FROM library_collections WHERE id = ?", (collection_id,)
        ).fetchone():
            raise ValueError("主题集合不存在")
        collection_clause = (
            " AND EXISTS (SELECT 1 FROM library_collection_sources c WHERE c.collection_id = ? AND c.source_id = s.id)"
            if collection_id is not None
            else ""
        )
        params: tuple[Any, ...] = (collection_id,) if collection_id is not None else ()
        rows = conn.execute(
            """
            SELECT s.id, s.title, s.mime_type, s.privacy_mode, v.current_revision
            FROM library_sources s
            LEFT JOIN document_source_state v
              ON v.source_kind = 'library' AND v.source_key = CAST(s.id AS TEXT)
            WHERE s.enabled = 1
              AND s.parse_status = 'ready'
              AND json_extract(s.metadata_json, '$.organization.trashed_at') IS NULL
            """
            + collection_clause,
            params,
        ).fetchall()

    sources_by_id = {int(row["id"]): dict(row) for row in rows}
    source_filters = [
        ("library_source", str(row["id"]), row["current_revision"])
        for row in rows
    ]
    raw_chunks = (
        search_knowledge(
            clean_query,
            source_types=["library_source"],
            limit=limit,
            db_path=db_path,
            relevant_only=True,
            source_filters=source_filters,
            allow_unversioned=True,
        )
        if source_filters
        else []
    )
    chunks: list[dict[str, Any]] = []
    for item in raw_chunks:
        sid = int(item["source_id"])
        source_meta = sources_by_id.get(sid)
        if source_meta is None:
            continue
        meta = item.get("metadata") if isinstance(item.get("metadata"), dict) else {}
        mime_type = str(source_meta.get("mime_type") or "application/octet-stream")
        chunks.append(
            {
                "id": int(item["id"]),
                "source_id": sid,
                "source_title": str(source_meta.get("title") or item.get("title") or "资料"),
                "mime_type": mime_type,
                "privacy_mode": str(source_meta.get("privacy_mode") or meta.get("privacy_mode") or "redacted"),
                "content": str(item.get("content") or ""),
                "locator": meta.get("locator") if isinstance(meta.get("locator"), dict) else None,
                "block_id": meta.get("block_id"),
                "source_revision": meta.get("source_revision"),
                "similarity": float(item.get("similarity") or 0.0),
                "is_media_caption": mime_type.startswith(("image/", "video/")),
            }
        )

    needle = clean_query.casefold()
    authorized_ids = set(sources_by_id)
    facts: list[dict[str, Any]] = []
    for fact in list_panel_knowledge(db_path):
        evidence = fact.get("evidence") or []
        if collection_id is not None and not any(item.get("source_id") in authorized_ids for item in evidence):
            continue
        haystack = " ".join(
            [
                str(fact.get("statement") or ""),
                str(fact.get("category") or ""),
                *(
                    f"{item.get('source_title') or ''} {item.get('locator') or ''} {item.get('excerpt') or ''}"
                    for item in evidence
                ),
            ]
        ).casefold()
        if needle in haystack:
            facts.append(fact)
            if len(facts) >= limit:
                break

    return {"query": clean_query, "chunks": chunks, "facts": facts}


def _touch_revision(conn):
    conn.execute("UPDATE library_metadata SET knowledge_revision = knowledge_revision + 1, updated_at = CURRENT_TIMESTAMP WHERE id = 1")

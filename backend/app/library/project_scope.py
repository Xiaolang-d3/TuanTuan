"""Resolve project references against the live, account-local library."""
from typing import Any

from ..db import connect, json_dump


_ELIGIBLE_FILTER = """
    AND source.enabled = 1 AND source.parse_status = 'ready'
    AND CASE WHEN json_valid(source.metadata_json)
        THEN json_extract(source.metadata_json, '$.organization.trashed_at') IS NULL ELSE 0 END
"""


def _sources(conn, conversation_id):
    return [dict(row) for row in conn.execute(f"""
        SELECT source.id, substr(source.title, 1, 240) AS title
        FROM conversation_project_scopes scope
        JOIN conversation_project_sources selected USING (conversation_id)
        JOIN library_sources source ON source.id = selected.source_id
        JOIN project_items link ON link.project_id = scope.project_id AND link.kind = 'library'
            AND link.source_id = CAST(source.id AS TEXT)
        WHERE scope.conversation_id = ? {_ELIGIBLE_FILTER}
        ORDER BY source.id
    """, (conversation_id,))]


def project_context(conn, conversation_id):
    row = conn.execute("""
        SELECT project.id, project.name FROM conversation_project_scopes scope
        LEFT JOIN projects project ON project.id = scope.project_id
        WHERE scope.conversation_id = ?
    """, (conversation_id,)).fetchone()
    if row is None or row["id"] is None:
        return None
    return {**dict(row), "sources": _sources(conn, conversation_id)}


def project_source_ids(conversation_id, db_path=None) -> set[int] | None:
    """None means ordinary chat; an empty set is a scoped chat with no live grants."""
    if conversation_id is None:
        return None
    with connect(db_path) as conn:
        conn.execute("BEGIN")
        if not conn.execute("SELECT 1 FROM conversation_project_scopes WHERE conversation_id = ?", (conversation_id,)).fetchone():
            return None
        return {source["id"] for source in _sources(conn, conversation_id)}


def project_contexts_for_conversations(conn, conversation_ids: list[int]) -> dict[int, dict[str, Any]]:
    """批量加载会话列表所属的项目上下文与已授权资料，避免 N+1 查询。"""
    if not conversation_ids:
        return {}
    # 用一个 JSON 数组避免超出 SQLite 参数上限。授权条件放在左连接中，保留没有可用资料的项目会话。
    rows = conn.execute(f"""
        SELECT scope.conversation_id, project.id, project.name,
               source.id AS source_id, substr(source.title, 1, 240) AS title
        FROM conversation_project_scopes scope
        JOIN projects project ON project.id = scope.project_id
        LEFT JOIN conversation_project_sources selected USING (conversation_id)
        LEFT JOIN project_items link ON link.project_id = scope.project_id AND link.kind = 'library'
            AND link.source_id = CAST(selected.source_id AS TEXT)
        LEFT JOIN library_sources source ON source.id = selected.source_id AND link.source_id IS NOT NULL
            {_ELIGIBLE_FILTER}
        WHERE scope.conversation_id IN (SELECT value FROM json_each(?))
        ORDER BY scope.conversation_id, selected.source_id
    """, (json_dump(conversation_ids),))
    projects = {}
    for row in rows:
        context = projects.setdefault(row["conversation_id"], {"id": row["id"], "name": row["name"], "sources": []})
        if row["source_id"] is not None:
            context["sources"].append({"id": row["source_id"], "title": row["title"]})
    return projects

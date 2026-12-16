"""Resolve project references against the live, account-local library."""
from typing import Any

from ..db import connect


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
    unique_ids = list(dict.fromkeys(int(cid) for cid in conversation_ids))
    placeholders = ",".join("?" for _ in unique_ids)
    projects = {
        int(row["conversation_id"]): {"id": row["id"], "name": row["name"], "sources": []}
        for row in conn.execute(
            f"""
            SELECT scope.conversation_id, project.id, project.name
            FROM conversation_project_scopes scope
            JOIN projects project ON project.id = scope.project_id
            WHERE scope.conversation_id IN ({placeholders})
            """,
            unique_ids,
        ).fetchall()
    }
    if not projects:
        return {}
    scoped_ids = list(projects.keys())
    source_placeholders = ",".join("?" for _ in scoped_ids)
    for row in conn.execute(
        f"""
        SELECT scope.conversation_id, source.id, substr(source.title, 1, 240) AS title
        FROM conversation_project_scopes scope
        JOIN conversation_project_sources selected USING (conversation_id)
        JOIN library_sources source ON source.id = selected.source_id
        JOIN project_items link ON link.project_id = scope.project_id AND link.kind = 'library'
            AND link.source_id = CAST(source.id AS TEXT)
        WHERE scope.conversation_id IN ({source_placeholders}) {_ELIGIBLE_FILTER}
        ORDER BY scope.conversation_id, source.id
        """,
        scoped_ids,
    ).fetchall():
        projects[int(row["conversation_id"])]["sources"].append({"id": row["id"], "title": row["title"]})
    return projects

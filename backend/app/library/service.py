"""Current library read model and privacy-aware model context."""
from __future__ import annotations

from pathlib import Path
from typing import Any

from .repository import get_metadata
from .knowledge import list_panel_knowledge
from .sources import enabled_source_details, list_sources
from .organization import list_folders
from .collections import list_collections
from ..agent.settings import get_agent_settings
from ..db import connect
from ..privacy import scan_and_redact


def get_library(db_path: str | Path | None = None) -> dict[str, Any]:
    stored = get_metadata(db_path)
    return {
        "profile": {key: stored[key] for key in ("name", "privacy_mode", "knowledge_revision")} if stored else None,
        "facts": list_panel_knowledge(db_path),
        "sources": list_sources(db_path),
        "folders": list_folders(db_path),
        "collections": list_collections(db_path),
    }


def model_context(db_path: str | Path | None = None, *, source_ids: set[int] | None = None) -> dict[str, Any]:
    settings = get_agent_settings(db_path)
    if not settings["library_memory_enabled"] or (source_ids is not None and not settings["knowledge_memory_enabled"]):
        return {"document": "", "confirmed_facts": [], "sources": [], "disabled": True}
    stored = get_metadata(db_path) if source_ids is None else None
    profile = {key: stored[key] for key in ("name", "privacy_mode", "knowledge_revision")} if stored else None
    raw_facts = list_panel_knowledge(db_path) if (source_ids is None and settings["knowledge_memory_enabled"]) else []
    facts = [
        {"id": fact["id"], "statement": fact["statement"]}
        for fact in raw_facts if fact["status"] == "confirmed"
    ]
    facts = [{**fact, "statement": scan_and_redact(fact["statement"])[1]} for fact in facts]
    sources = enabled_source_details(db_path, source_ids=source_ids)
    excerpts: list[str] = []
    evidence: list[dict] = []
    legacy_excerpts: list[str] = []
    remaining = 12_000
    for source in sources:
        if remaining <= 0:
            break
        content = str(
            source.get("content")
            if source.get("privacy_mode") == "original"
            else source.get("redacted_content")
            or ""
        ).strip()
        if not content:
            continue
        excerpt = content[: min(4_000, remaining)]
        excerpts.append(f"## {source.get('title') or '资料'}\n{excerpt}")
        if source.get("source_revision"):
            from ..documents.blocks import DocumentTarget
            from .evidence import target_evidence
            evidence.extend(target_evidence(DocumentTarget(source_kind="library", source_id=source["id"], source_revision=source["source_revision"]), db_path,
                                            max_characters=min(4000, remaining)))
        else:
            legacy_excerpts.extend(excerpt[start:start + 900] for start in range(0, len(excerpt), 900))
        remaining -= len(excerpt)
    return {
        "document": "\n\n".join(excerpts),
        "document_truncated": any(
            len(str(source.get("content") or "")) > 4_000 for source in sources
        ) or remaining <= 0,
        "confirmed_facts": facts[:100],
        "evidence": evidence,
        "legacy_excerpts": legacy_excerpts,
        "sources": [
            {
                "id": source["id"],
                "title": source["title"],
                "privacy_mode": source["privacy_mode"],
                "source_revision": source.get("source_revision"),
            }
            for source in sources
        ],
        "profile": {"name": profile["name"]} if profile else None,
    }


def confirmed_facts_context(db_path: str | Path | None = None) -> list[dict[str, Any]]:
    """仅查询并脱敏已确认的轻量知识条目，避免加载启用资料正文与证据块。"""
    settings = get_agent_settings(db_path)
    if not settings["library_memory_enabled"] or not settings["knowledge_memory_enabled"]:
        return []
    with connect(db_path) as conn:
        rows = conn.execute(
            """
            SELECT id, statement FROM library_knowledge
            WHERE library_id = 1 AND status = 'confirmed'
              AND category NOT IN ('career_goal', 'career_strategy', 'job_preference')
            ORDER BY id DESC LIMIT 100
            """
        ).fetchall()
    return [{"id": int(row["id"]), "statement": scan_and_redact(row["statement"])[1]} for row in rows]

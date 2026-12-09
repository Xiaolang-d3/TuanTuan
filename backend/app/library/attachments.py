"""Explicit transfer of conversation attachments into the local file/knowledge library."""
from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any

from ..attachments.service import get_attachment, get_attachment_download
from ..chat.artifacts import write_archive_snapshot
from ..db import connect
from ..documents.blocks import DocumentBlock, text_document
from ..documents.parser import DocumentParseResult
from .source_versions import get_attachment_version, save_source_version, source_state
from .sources import _clean_title, _guess_mime_type, _index_source, _safe_filename, get_source, update_source


def save_attachment_to_library(
    attachment_id: str,
    *,
    enabled: bool = False,
    folder_id: int | None = None,
    title: str | None = None,
    db_path: str | Path | None = None,
) -> dict[str, Any]:
    """将对话附件显式转存至我的文件，或按准入校验直接加入知识库。"""
    attachment = get_attachment(attachment_id, db_path=db_path)
    if attachment is None:
        raise ValueError("附件不存在")
    parsed_text = str(attachment.get("parsed_text") or "").strip()
    if enabled and not parsed_text:
        if attachment["kind"] == "image":
            raise ValueError("请先提取图片文字或补充文字说明后再加入知识库")
        raise ValueError("该附件没有可检索文字，不能直接加入知识库")

    content, _, _ = get_attachment_download(attachment_id, db_path=db_path)
    data = content if isinstance(content, bytes) else content.read_bytes()

    existing_id: int | None = None
    existing_enabled = False
    source_id = 0
    directory: Path | None = None
    try:
        with connect(db_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            if folder_id is not None and not conn.execute(
                "SELECT 1 FROM library_folders WHERE id = ?", (folder_id,)
            ).fetchone():
                raise ValueError("目标文件夹不存在")
            existing = conn.execute(
                """
                SELECT id, enabled FROM library_sources
                WHERE json_extract(metadata_json, '$.attachment_transfer.attachment_id') = ?
                  AND json_extract(metadata_json, '$.organization.trashed_at') IS NULL
                ORDER BY id DESC LIMIT 1
                """,
                (attachment_id,),
            ).fetchone()
            if existing is not None:
                existing_id = int(existing["id"])
                existing_enabled = bool(existing["enabled"])
            else:
                safe_name = _safe_filename(attachment["original_filename"])
                text_status = (
                    "ready"
                    if parsed_text
                    else "not_required"
                    if attachment["kind"] == "image"
                    else "failed"
                    if attachment["parse_status"] == "failed"
                    else "pending"
                )
                metadata = {
                    "size_bytes": len(data),
                    "file_status": "ready",
                    "text_parse_status": text_status,
                    "organization": {"folder_id": folder_id},
                    "attachment_transfer": {
                        "attachment_id": attachment_id,
                        "conversation_id": attachment["conversation_id"],
                        "kind": attachment["kind"],
                    },
                }
                raw_mime = str(attachment.get("content_type") or "").strip()
                mime_type = (
                    _guess_mime_type(safe_name)
                    if not raw_mime or raw_mime == "application/octet-stream"
                    else raw_mime
                )
                source_id, directory = write_archive_snapshot(
                    conn,
                    filename=safe_name,
                    mime_type=mime_type,
                    source_uri=f"chat:{attachment['conversation_id']}:attachment:{attachment_id}",
                    text=str(attachment.get("parsed_text") or ""),
                    data=data,
                    metadata=metadata,
                    enabled=enabled,
                    db_path=db_path,
                )
                if title is not None:
                    custom_title = _clean_title(title, "")
                    if custom_title:
                        conn.execute(
                            "UPDATE library_sources SET title = ? WHERE id = ?",
                            (custom_title, source_id),
                        )
    except Exception:
        if directory is not None:
            shutil.rmtree(directory, ignore_errors=True)
        raise

    if existing_id is not None:
        if enabled and not existing_enabled:
            return {"source": update_source(existing_id, enabled=True, db_path=db_path), "reused": True}
        return {"source": get_source(existing_id, db_path=db_path), "reused": True}

    source = get_source(source_id, db_path=db_path)
    if parsed_text:
        parsed = text_document(source["content"], parser="attachment_archive")
        state = source_state("attachment", attachment_id, db_path)
        if state.get("source_revision"):
            version = get_attachment_version(
                attachment_id,
                state["source_revision"],
                db_path,
                conversation_id=attachment["conversation_id"],
            )
            if version["text"] == source["content"]:
                parsed = DocumentParseResult(
                    source["content"],
                    "attachment_archive",
                    blocks=[DocumentBlock(**block) for block in version["blocks"]],
                    complete=version["complete"],
                    units=version["units"],
                    unprocessed_ranges=version["unprocessed_ranges"],
                )
        save_source_version(source_id, parsed, db_path)
        source = get_source(source_id, db_path=db_path)
    _index_source(source, db_path)
    return {"source": source, "reused": False}

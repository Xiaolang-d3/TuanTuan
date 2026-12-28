"""编辑历史提问时创建独立附件，分支与原对话各自拥有文件和文档索引。"""
from __future__ import annotations

import json
import uuid
from contextlib import ExitStack
from pathlib import Path
from sqlite3 import Connection

from ..attachments.service import get_attachment_store, index_attachment
from ..db import row_to_dict


def prepare_copies(conn: Connection, source: int, question: int | None, rollback: ExitStack) -> list[dict]:
    """按源提问的附件顺序复制原件，注册失败清理。归属、授权或文件异常时抛出 ValueError。"""
    message = conn.execute(
        "SELECT payload_json FROM chat_messages WHERE conversation_id=? AND id=? AND role='user'",
        (source, question),
    ).fetchone()
    items = json.loads(message["payload_json"]).get("attachments") if message else None
    if not items:
        raise ValueError("原提问或附件不存在，无法恢复")
    store = get_attachment_store()
    copies = []
    for item in items:
        row = conn.execute("""SELECT a.*, s.current_revision FROM attachments a
            LEFT JOIN document_source_state s ON s.source_kind='attachment' AND s.source_key=a.id
            WHERE a.id=? AND a.conversation_id=? AND a.parse_status='parsed'""", (item["id"], source)).fetchone()
        if not row or row["kind"] != item["kind"]:
            raise ValueError("原附件不可用，无法恢复")
        if row["kind"] == "image" and item.get("vision_status") != "consented":
            raise ValueError("原提问未授权模型查看图片，请重新添加图片")
        if row["kind"] == "document" and (not row["current_revision"] or row["current_revision"] != item.get("source_revision")):
            raise ValueError("原附件版本已变化，请重新添加文件")
        new_id = uuid.uuid4().hex
        try:
            stored = store.put(new_id, row["original_filename"], store.get(row["object_key"]))
        except Exception as exc:
            raise ValueError("无法复制原附件，请确认文件仍可读取") from exc
        rollback.callback(store.delete, stored.object_key)
        if stored.sha256 != row["sha256"]:
            raise ValueError("原附件内容已变化，请重新添加文件")
        copies.append({"source": row, "id": new_id, "key": stored.object_key})
    return copies


def publish_copies(conn: Connection, target: int, copies: list[dict], db_path: str | Path | None) -> list[dict]:
    """在分支事务内发布独立副本并返回草稿元数据，文档版本不可用时抛出 ValueError。"""
    drafts = []
    for copy in copies:
        row = copy["source"]
        new_id = copy["id"]
        draft = conn.execute("""INSERT INTO attachments
            (id, conversation_id, object_key, kind, original_filename, content_type, size_bytes, sha256,
             parse_status, parsed_text, redacted_text, metadata_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'parsed', ?, ?, ?)
            RETURNING id, conversation_id, kind, original_filename, content_type, size_bytes, parse_status, metadata_json""",
            (new_id, target, copy["key"], row["kind"], row["original_filename"], row["content_type"],
             row["size_bytes"], row["sha256"], row["parsed_text"], row["redacted_text"], row["metadata_json"])).fetchone()
        attachment = row_to_dict(draft)
        if row["kind"] == "image":
            # 草稿只恢复原提问的选择，实际发送时才记录新附件的授权时间。
            attachment["vision_status"] = "consented"
        if row["kind"] == "document":
            revision = row["current_revision"]
            version = conn.execute("""INSERT INTO document_source_versions
                (source_kind,source_key,revision,text,redacted_text,parser,content_hash,structure_hash,blocks_json,complete,units_json,unprocessed_json)
                SELECT source_kind,?,revision,text,redacted_text,parser,content_hash,structure_hash,blocks_json,complete,units_json,unprocessed_json
                FROM document_source_versions WHERE source_kind='attachment' AND source_key=? AND revision=?
                RETURNING blocks_json""", (new_id, row["id"], revision)).fetchone()
            if not version:
                raise ValueError("原附件版本不可用，请重新添加文件")
            conn.execute("""INSERT INTO document_source_state(source_kind,source_key,current_revision,backfill_status)
                VALUES ('attachment',?,?,'ready')""", (new_id, revision))
            attachment["source_revision"] = revision
            index_attachment(new_id, db_path=db_path, connection=conn, attachment=attachment,
                             version={"revision": revision, "blocks": json.loads(version["blocks_json"])})
        drafts.append(attachment)
    return drafts

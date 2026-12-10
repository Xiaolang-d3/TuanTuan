"""Reassemble document input from immutable versions, including old checkpoints."""
from __future__ import annotations

import json

from ..db import connect
from ..documents.blocks import DocumentTarget
from ..domain import AgentMessage
from ..attachments.service import get_attachment
from .source_versions import source_state
from .project_scope import project_source_ids
from .evidence import _resolve, _resolve_with_index, _evidence_card, bounded_evidence_data, TRUSTED_EVIDENCE_TOOLS

ATTACHMENT_PREFIX = "\n\n以下为用户主动上传附件的本地解析文本，请基于此内容回答：\n"
DOCUMENT_CONTEXT_CHARACTERS = 12000
SHORT_DOCUMENT_CHARACTERS = 4000


def attachment_document_context(conversation_id, refs, *, max_characters=DOCUMENT_CONTEXT_CHARACTERS, db_path=None):
    """Resolve attachment references into a bounded preview and exact evidence cards."""
    parts, cards, targets, ids = [], [], [], []
    remaining = max_characters
    for ref in refs:
        attachment_id = ref.get("attachment_id") or ref.get("id")
        if not isinstance(attachment_id, str) or attachment_id in ids:
            continue
        attachment = get_attachment(attachment_id, db_path=db_path)
        if (not attachment or attachment["conversation_id"] != conversation_id or attachment["kind"] != "document"
                or attachment["parse_status"] != "parsed"):
            continue
        revision = ref.get("source_revision") or source_state("attachment", attachment_id, db_path)["source_revision"]
        header = f"[脱敏资料：{attachment['original_filename']}]\n"
        ids.append(attachment_id)
        if not revision:
            excerpt = attachment["redacted_text"][:min(remaining, SHORT_DOCUMENT_CHARACTERS)]
            parts.append(header + excerpt + "\n旧附件定位版本待回填；此处仅为有限预览，不能视为已读取全文。")
            remaining -= len(excerpt)
            continue
        target = DocumentTarget(source_kind="attachment", attachment_id=attachment_id, source_revision=revision)
        try:
            source, version, original = _resolve(target, db_path, conversation_id=conversation_id)
        except ValueError:
            parts.append(header + "该历史版本已不可用；不能用当前版本冒充原文。")
            continue
        identity = target.model_dump(exclude_none=True)
        targets.append(identity)
        full = version["text"] if original else version["redacted_text"]
        allowance = min(remaining, SHORT_DOCUMENT_CHARACTERS)
        chosen, used = [], 0
        for block in version["blocks"]:
            card = _evidence_card(target, source, block, original=original, automatic=False)
            if used + len(card["excerpt"]) > allowance or len(chosen) >= 20:
                break
            chosen.append(card)
            used += len(card["excerpt"])
        if len(full) <= allowance:
            # Preserve exact short-attachment text, including older history layout.
            body = full
            used = len(full)
        else:
            body = ("本轮仅提供有限片段，不能据此声称读完全文。可用 search_library 定向检索，或 read_library_source 分页读取。\n"
                    + "\n".join(f"{c['excerpt']} [[cite:{c['citation_id']}]]" for c in chosen)
                    + "\n版本句柄：" + json.dumps(identity, ensure_ascii=False))
        parts.append(header + body)
        cards.extend(chosen)
        remaining -= used
    return "\n\n".join(parts), cards, targets, ids


def _legacy_refs(message, conversation_id, db_path):
    request, marker, _ = message.content.partition(ATTACHMENT_PREFIX)
    if not marker or conversation_id is None:
        return []
    # A legacy checkpoint may have no attachment IDs. Use only an unambiguous
    # persisted user request; never guess among different attachment selections.
    with connect(db_path) as conn:
        rows = conn.execute("""SELECT payload_json FROM chat_messages WHERE conversation_id=?
            AND role='user' AND content=? AND payload_json LIKE '%"attachments"%'
            AND id>COALESCE((SELECT context_cutoff_message_id FROM conversations WHERE id=?),0)""",
            (conversation_id, request, conversation_id)).fetchall()
    selections = {}
    for row in rows:
        refs = json.loads(row["payload_json"]).get("attachments", [])
        key = json.dumps([(r.get("id"), r.get("source_revision")) for r in refs], sort_keys=True)
        selections[key] = refs
    return next(iter(selections.values())) if len(selections) == 1 else []


def document_targets_in_messages(messages, conversation_id, *, db_path=None):
    """Collect versioned attachment targets declared by user messages."""
    targets = {}
    for message in messages:
        if message.role != "user":
            continue
        refs = (message.payload.get("document_targets") or message.payload.get("evidence")
                or [{"id": item} for item in message.payload.get("document_attachment_ids", [])]
                or _legacy_refs(message, conversation_id, db_path))
        for ref in refs:
            if not isinstance(ref, dict) or ref.get("source_kind", "attachment") != "attachment":
                continue
            attachment_id = ref.get("attachment_id") or ref.get("id")
            if isinstance(attachment_id, str):
                revision = ref.get("source_revision") or source_state("attachment", attachment_id, db_path)["source_revision"]
                if revision:
                    target = {"source_kind": "attachment", "attachment_id": attachment_id, "source_revision": revision}
                    targets[(attachment_id, revision)] = target
    return list(targets.values())


def bounded_document_messages(
    messages, conversation_id, *, library_read_allowed=True, db_path=None, revalidate_history=False,
    max_characters=DOCUMENT_CONTEXT_CHARACTERS,
):
    """Return authorized document context, optionally bounded across the messages.

    A None budget retains whole authorized tool cards for later projection.
    Attachment previews remain individually bounded in either mode.
    """
    # 普通纯文本与联网对话不含附件或资料证据，直接短路避免无谓查询。
    has_document_context = any(
        ATTACHMENT_PREFIX in message.content
        or (message.role == "user" and (
            message.payload.get("document_targets")
            or message.payload.get("evidence")
            or message.payload.get("document_attachment_ids")
        ))
        or ((message.role == "tool" or message.payload.get("retained_evidence"))
            and (message.payload.get("tool_name") in TRUSTED_EVIDENCE_TOOLS
                 or (message.role == "user" and message.payload.get("retained_evidence"))))
        for message in messages
    )
    if not has_document_context:
        return list(messages)
    remaining, result = max_characters, []
    scope_checked = False
    selected_sources = None
    settings = None
    resolve_cache = {}
    for message in reversed(messages):
        payload = message.payload
        refs = document_targets_in_messages([message], conversation_id, db_path=db_path) if message.role == "user" else []
        request, marker, _ = message.content.partition(ATTACHMENT_PREFIX)
        if refs and not payload.get("retained_evidence"):
            text, cards, targets, ids = attachment_document_context(
                conversation_id, refs, db_path=db_path,
                max_characters=DOCUMENT_CONTEXT_CHARACTERS if remaining is None else remaining,
            )
            if remaining is not None:
                remaining -= sum(len(card["excerpt"]) for card in cards)
            updated = {**payload, "document_targets": targets, "document_attachment_ids": ids, "evidence": cards}
            message = message.model_copy(update={"content": request + (ATTACHMENT_PREFIX + text if text else ""), "payload": updated})
        elif marker and (conversation_id is not None or len(message.content) > SHORT_DOCUMENT_CHARACTERS):
            # No reliable identity: discard the body instead of replaying an
            # unbounded and potentially revoked legacy source string.
            message = message.model_copy(update={"content": request + "\n历史附件缺少可核对版本，请重新选择资料。", "payload": {}})
        elif ((message.role == "tool" or payload.get("retained_evidence"))
              and (payload.get("tool_name") in TRUSTED_EVIDENCE_TOOLS
                   or (message.role == "user" and payload.get("retained_evidence")))):
            from ..agent.settings import get_agent_settings
            if not scope_checked:
                selected_sources = project_source_ids(conversation_id, db_path)
                scope_checked = True
            if settings is None:
                settings = get_agent_settings(db_path)
            library_allowed = library_read_allowed and settings["library_memory_enabled"] and settings["knowledge_memory_enabled"]
            permitted, used = [], 0
            for card in payload.get("evidence", []):
                try:
                    target = DocumentTarget(**{k: card[k] for k in ("source_kind", "source_id", "attachment_id", "source_revision") if k in card})
                    if (target.source_kind == "library" and not library_allowed
                            or target.source_kind == "attachment" and conversation_id is None):
                        continue
                    source, _, original, blocks_by_id = _resolve_with_index(
                        target, db_path, conversation_id=conversation_id,
                        automatic=target.source_kind == "library", resolve_cache=resolve_cache,
                    )
                    block = blocks_by_id[card["block_id"]]
                    current = _evidence_card(target, source, block, original=original, automatic=target.source_kind == "library")
                    if any(card.get(k) != current[k] for k in ("citation_id", "excerpt", "excerpt_hash", "locator")):
                        continue
                    if remaining is not None and used + len(card["excerpt"]) > remaining:
                        break
                    permitted.append(card)
                    used += len(card["excerpt"])
                except (ValueError, KeyError, TypeError, StopIteration):
                    continue
            if remaining is not None:
                remaining -= used
            if not (selected_sources is None and payload.get("tool_name") == "read_library_source"
                    and permitted and len(permitted) == len(payload.get("evidence", []))):
                extras = payload if library_allowed and selected_sources is None and not revalidate_history and permitted == payload.get("evidence", []) else {}
                data = {**bounded_evidence_data(permitted if max_characters is not None else [], extras),
                        "tool_name": payload.get("tool_name"), "status": payload.get("status")}
                if max_characters is None:
                    data["evidence"] = permitted
                if payload.get("task_observation"):
                    data.update({key: payload[key] for key in ("task_observation", "fingerprint", "step_id")})
                    if permitted == payload.get("evidence", []):
                        data["observed_arguments"] = payload.get("observed_arguments", {})
                # 游标指向整页之后，只有整页证据仍在授权范围内时才转交。
                if payload.get("tool_name") == "read_library_source" and permitted and data["evidence"] == payload["evidence"]:
                    data.update({key: payload[key] for key in ("next_cursor", "has_more", "extraction_complete") if key in payload})
                if payload.get("retained_evidence"):
                    data["retained_evidence"] = True
                data["history_reassembled"] = True
                data["notice"] = "历史资料仅保留本轮获准片段；缺少精确版本时请用工具重新读取。"
                message = message.model_copy(update={"content": json.dumps(data, ensure_ascii=False), "payload": data})
        result.append(message)
    return list(reversed(result))

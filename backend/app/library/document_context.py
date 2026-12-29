"""Reassemble document input from immutable versions, including old checkpoints."""
from __future__ import annotations

import json
import re

from ..db import connect
from ..documents.blocks import DocumentTarget, MAX_BLOCK_CHARACTERS
from ..domain import AgentMessage
from ..attachments.service import attachment_alias, get_attachment
from .source_versions import source_state
from .project_scope import project_source_ids
from .evidence import _resolve, _resolve_with_index, _evidence_card, bounded_evidence_data, TRUSTED_EVIDENCE_TOOLS

ATTACHMENT_PREFIX = "\n\n以下为用户主动上传附件的本地解析文本，请基于此内容回答：\n"
DOCUMENT_CONTEXT_CHARACTERS = 12000
SHORT_DOCUMENT_CHARACTERS = 4000


def attachment_document_context(conversation_id, refs, *, max_characters=DOCUMENT_CONTEXT_CHARACTERS, db_path=None, query=''):
    """按会话、附件引用和字符预算返回预览、证据、版本、ID 以及是否含单份完整正文。"""
    parts, cards, targets, ids = [], [], [], []
    complete = False
    remaining = max_characters
    for index, ref in enumerate(refs):
        # 未使用的份额交给后续文件，避免长文档耗尽整批预算。
        allowance = min(remaining // (len(refs) - index), SHORT_DOCUMENT_CHARACTERS)
        attachment_id = ref.get("attachment_id") or ref.get("id")
        if not isinstance(attachment_id, str) or attachment_id in ids:
            continue
        attachment = get_attachment(attachment_id, db_path=db_path)
        if (not attachment or attachment["conversation_id"] != conversation_id or attachment["kind"] != "document"
                or attachment["parse_status"] != "parsed"):
            continue
        revision = ref.get("source_revision") or source_state("attachment", attachment_id, db_path)["source_revision"]
        header = f"[脱敏资料：{attachment_alias(attachment_id)}]\n"
        ids.append(attachment_id)
        if not revision:
            excerpt = attachment["redacted_text"][:allowance]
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
        chosen, used = [], 0
        blocks = version['blocks']
        if query and len(full) > allowance and allowance:
            from ..knowledge.service import _query_terms

            # 仅在有界模型预览中按问题选块，使用模型可见文本，避免原文隐私影响排序。
            terms = _query_terms(query[:240]) - {'合同', '附件', '对比', '比较', '文件', '文档', '两份'}
            if terms:
                def relevance(block):
                    text = block['text' if original else 'model_text'].casefold()
                    return sum(term in text for term in terms)

                blocks = sorted(blocks, key=relevance, reverse=True)
        for block in blocks:
            card = _evidence_card(target, source, block, original=original, automatic=False)
            if used + len(card["excerpt"]) > allowance or len(chosen) >= 20:
                break
            chosen.append(card)
            used += len(card["excerpt"])
        if len(full) <= allowance:
            # Preserve exact short-attachment text, including older history layout.
            body = full if version['complete'] else '本次提取不完整，只能依据已提取的内容回答。\n' + full
            complete = bool(version["complete"] and full.strip() and chosen)
            used = len(full)
        else:
            body = ("本轮仅提供有限片段，不能据此声称读完全文。可用 search_library 定向检索，或 read_library_source 分页读取。\n"
                    + "\n".join(f"{c['excerpt']} [[cite:{c['citation_id']}]]" for c in chosen)
                    + "\n版本句柄：" + json.dumps(identity, ensure_ascii=False))
        parts.append(header + body)
        cards.extend(chosen)
        remaining -= used
    return "\n\n".join(parts), cards, targets, ids, complete and len(refs) == 1


def document_comparison(request: str, count: int) -> bool:
    """只有多个目标或明确要求多份资料时，才需要跨文档核验。"""
    if re.search(r'(?:这|同一|单)份(?:报告|文档|文件|合同|简历)(?:中|内|里)|下文|以下(?:的)?(?:岗位|职位|JD)|(?:岗位要求|JD)\s*[:：]', request, re.I):
        return False
    matching = re.search(r'JD|岗位|职位|招聘要求', request, re.I) and re.search(r'简历|匹配|适配|契合', request)
    multiple = count > 1 or re.search(r'[两二三四五六七八2-8]\s*份|两个(?:附件|文件)|第二份|两版|两份|两者|另一份|两篇', request)
    return bool(multiple and (matching or re.search(r'对比|比较|比对|对照|差异|异同|区别|分别分析|compare|versus', request, re.I)))


def select_documents(request, groups, current, intervening):
    """从按时间排列的历史批次和当前附件中，按文件名、序号或连续追问选择 ID。"""
    if not groups and not current:
        return set()
    if re.search(r'(?:忽略|跳过|不要看|不看|不用|不要用|不参考)(?:之前的|上次的|这些)?(?:附件|文档|文件|简历)', request):
        return {r['id'] for r in current}
    previous = groups[-1] if groups else []
    # 序号优先指最近一次多选，分次上传则沿用会话中的上传顺序。
    refs = [ref for group in groups for ref in group] + current
    recent = current if len(current) > 1 else previous if not current and len(previous) > 1 else refs
    ordinals = re.findall(r"第\s*([一二三四五六七八九十]|\d+)\s*(?:份|个文件|个附件|个文档)|(?:附件|文件|文档)\s*([一二三四五六七八九十]|\d+)", request)
    numbers = [int(n) if n.isdigit() else '一二三四五六七八九十'.index(n) + 1 for pair in ordinals for n in pair if n and len(n) <= 2]
    selected = {recent[n - 1]['id'] for n in numbers if 0 < n <= len(recent)}
    selected.update(r['id'] for r in refs if attachment_alias(r['id']) in request or
                    (r.get('original_filename') and r['original_filename'].casefold() in request.casefold()))
    comparison = document_comparison(request, len(refs))
    if numbers or selected:
        if comparison and len(current) == 1:
            selected.add(current[0]['id'])
        return selected
    if comparison and (current or re.search(r'附件|文件|文档|合同|简历|JD|两份|这几份|它们|上述|以上|^对比一下|^比较一下', request, re.I)):
        count = max(2, len(current) or len(previous))
        return {r['id'] for r in (refs if not current and re.search(r'全部|所有', request) else refs[-count:])}
    if current:
        return {r['id'] for r in current}
    return {r['id'] for r in previous} if selects_previous_document(request, intervening) else set()


# 明确指代可跨话题恢复；省略主语的追问仅承接连续的文档讨论。
_DOCUMENT_REFERENCE = re.compile(r"附件|上传的|简历|合同中|合同里|这份(?:资料|材料|文件|合同|报告)|文档|文件里|原文|上(?:一)?份")
_DOCUMENT_FOLLOWUP = re.compile(
    r"^(?:请|再|那|帮我)*(?:项目经历|工作经历|教育经历|技能栏?|自我评价|第[一二三四五六七八九十百\d]+(?:[段页条章节]|部分)|"
    r"这段|其中|里面|上面|刚才|怎么改|怎么优化|如何优化|润色|精简|详细说|展开说|接着|继续|还有呢)"
)


def selects_previous_document(request: str, intervening: list[str]) -> bool:
    """按本轮请求和最近附件之后的用户消息判断是否续用该附件。"""
    for text in [request, *reversed(intervening)]:
        if re.search(r"(?:忽略|跳过|(?:不用|不要|别|不再|不)(?:再)?(?:看|读|使用|参考|考虑|用)?)\s*(?:之前的|上次的|这个|这份)?(?:附件|文档|简历|文件)", text):
            return False
        if _DOCUMENT_REFERENCE.search(text):
            return True
        if not _DOCUMENT_FOLLOWUP.match(text.strip()):
            return False
    return True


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


def select_document_turn(seed, history, request, conversation_id, db_path):
    """按当前意图裁剪直接传给内核的附件，并在本地替换用户提及的文件名。"""
    messages = [*history, seed]
    groups = {}
    names = {}
    for index, message in enumerate(messages):
        if message.role != 'user' or message.payload.get('retained_evidence'):
            continue
        targets = document_targets_in_messages([message], conversation_id, db_path=db_path)
        if not targets:
            continue
        refs = []
        for target in targets:
            doc = target['attachment_id']
            source = get_attachment(doc, db_path=db_path)
            name = source['original_filename'] if source and source['conversation_id'] == conversation_id else ''
            if name:
                names[name] = attachment_alias(doc)
            refs.append({'id': doc, 'original_filename': name, 'target': target})
        groups[index] = refs
    if not groups:
        return seed, history, request
    prior = [group for i, group in groups.items() if i < len(history)]
    latest = max((i for i in groups if i < len(history)), default=-1)
    intervening = [m.content for m in history[latest + 1:] if m.role == 'user']
    chosen = select_documents(request, prior, groups.get(len(history), []), intervening)
    for index, message in enumerate(messages):
        content = message.content
        payload = message.payload
        if index in groups:
            selected = [r['target'] for r in groups[index] if r['id'] in chosen or payload.get('pinned_history') or payload.get('selected_documents')]
            content = content.partition(ATTACHMENT_PREFIX)[0]
            payload = {**payload, 'document_targets': selected, 'selected_documents': True} if selected else {}
        for name in names:
            content = re.sub(re.escape(name), names[name], content, flags=re.I)
        messages[index] = message.model_copy(update={'content': content, 'payload': payload})
    for name in names:
        request = re.sub(re.escape(name), names[name], request, flags=re.I)
    return messages[-1], messages[:-1], request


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
    refs_by_message = {id(m): document_targets_in_messages([m], conversation_id, db_path=db_path)
                       for m in messages if m.role == 'user' and not m.payload.get('retained_evidence')}
    pending = sum(len(group) for group in refs_by_message.values())
    query = next((m.content.partition(ATTACHMENT_PREFIX)[0] for m in reversed(messages)
                  if m.role == 'user' and not m.payload.get('retained_evidence')), '') if pending and remaining else ''
    for message in reversed(messages):
        payload = message.payload
        refs = refs_by_message.get(id(message), [])
        request, marker, _ = message.content.partition(ATTACHMENT_PREFIX)
        if refs and not payload.get("retained_evidence"):
            text, cards, targets, ids, complete = attachment_document_context(
                conversation_id, refs, db_path=db_path, query=query,
                max_characters=DOCUMENT_CONTEXT_CHARACTERS if remaining is None else remaining * len(refs) // pending,
            )
            pending -= len(refs)
            if remaining is not None:
                remaining -= sum(len(card["excerpt"]) for card in cards)
                # 短文档保留连续原文，另附可定位的引用编号，不重复注入正文。
                markers = [f"{c['title']} [[cite:{c['citation_id']}]]" for c in cards if c['citation_id'] not in text]
                if markers:
                    text += '\n可核对引用（按正文顺序）：' + ' '.join(markers)
            updated = {**payload, "document_targets": targets, "document_attachment_ids": ids,
                       "evidence": cards, "document_complete": complete}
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
                    if remaining is not None and used + len(card["excerpt"]) > max(0, remaining - pending * MAX_BLOCK_CHARACTERS):
                        break
                    # 旧快照的标题可能包含原文件名，使用当前版本重新生成的附件卡片。
                    permitted.append(current if target.source_kind == "attachment" else card)
                    used += len(card["excerpt"])
                except (ValueError, KeyError, TypeError, StopIteration):
                    continue
            if remaining is not None:
                remaining -= used
            if not (selected_sources is None and payload.get("tool_name") == "read_library_source"
                    and permitted and permitted == payload.get("evidence", [])):
                extras = payload if library_allowed and selected_sources is None and not revalidate_history and permitted == payload.get("evidence", []) else {}
                data = {**bounded_evidence_data(permitted if max_characters is not None else [], extras),
                        "tool_name": payload.get("tool_name"), "status": payload.get("status")}
                if max_characters is None:
                    data["evidence"] = permitted
                if payload.get("task_observation"):
                    data.update({key: payload[key] for key in ("task_observation", "fingerprint", "step_id", "disabled") if key in payload})
                    if permitted == payload.get("evidence", []):
                        # 只有完整保留的回执可供同版计划的下游步骤使用。
                        if "revision" in payload:
                            data["revision"] = payload["revision"]
                        data["observed_arguments"] = payload.get("observed_arguments", {})
                # 游标指向整页之后，只有整页证据仍在授权范围内时才转交。
                if (payload.get("tool_name") == "read_library_source" and permitted
                        and len(permitted) == len(payload["evidence"]) and data["evidence"] == permitted):
                    data.update({key: payload[key] for key in ("next_cursor", "has_more", "extraction_complete") if key in payload})
                if payload.get("retained_evidence"):
                    data["retained_evidence"] = True
                data["history_reassembled"] = True
                data["notice"] = "历史资料仅保留本轮获准片段；缺少精确版本时请用工具重新读取。"
                message = message.model_copy(update={"content": json.dumps(data, ensure_ascii=False), "payload": data})
        result.append(message)
    return list(reversed(result))

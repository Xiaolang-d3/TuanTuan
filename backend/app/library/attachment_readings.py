"""以本轮成功发出的模型输入为准统计附件阅读范围。"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field

from ..attachments.service import attachment_alias
from ..documents.blocks import DocumentTarget
from .document_context import ATTACHMENT_PREFIX
from .evidence import TRUSTED_EVIDENCE_TOOLS, _resolve_with_index, validate_evidence


@dataclass
class AttachmentReadings:
    """每次运行独立持有目标版本、正文及去重后的可核对片段。"""

    required: dict[tuple[str, str], None] = field(default_factory=dict)
    bodies: dict[tuple[str, str], set[str]] = field(default_factory=dict)
    cards: dict[str, dict] = field(default_factory=dict)
    comparison: bool = False

    def expect(self, targets):
        """记录选中的版本，包括模型预算淘汰或已失效的版本。"""
        for target in targets:
            self.required[target['attachment_id'], target['source_revision']] = None

    def record(self, messages):
        """只采集模型成功响应对应的用户正文和可信工具片段。"""
        for message in messages:
            payload = message.payload
            if message.role != 'user' and not (
                (message.role == 'tool' or message.role == 'assistant' and payload.get('retained_evidence'))
                and payload.get('tool_name') in TRUSTED_EVIDENCE_TOOLS and payload.get('status') == 'done'
            ):
                continue
            body = message.content.partition(ATTACHMENT_PREFIX)[2]
            if message.role == 'user' and body:
                for target in payload.get('document_targets', []):
                    key = target['attachment_id'], target['source_revision']
                    self.bodies.setdefault(key, set()).add(body)
            for card in payload.get('evidence', []):
                if not isinstance(card, dict) or not isinstance(card.get('citation_id'), str):
                    continue
                if card.get('source_kind') == 'attachment':
                    # 工具 JSON 与用户正文的转义方式不同，不能仅凭 payload 认定模型看到了文本。
                    excerpt = card['excerpt']
                    if card['citation_id'] not in message.content or not excerpt.strip() or (excerpt not in message.content and
                                               json.dumps(excerpt, ensure_ascii=False) not in message.content):
                        continue
                self.cards[card['citation_id']] = card

    def finalize(self, result, conversation_id, db_path):
        """重新核对权限和版本，返回每份已读资料的首个有效定位卡片。"""
        grouped = {key: [] for key in self.required}
        for card in self.cards.values():
            if card.get('source_kind') == 'attachment':
                grouped.setdefault((card['attachment_id'], card['source_revision']), []).append(card)
        locations = []
        for key, cards in grouped.items():
            doc, revision = key
            reading = dict(attachment_id=doc, source_revision=revision, status='unavailable', excerpt_count=0)
            result.attachment_readings.append(reading)
            if not cards or conversation_id is None:
                continue
            cache = {}
            valid = [card for card in cards if validate_evidence(card, db_path, conversation_id=conversation_id, resolve_cache=cache)]
            if not valid:
                continue
            target = DocumentTarget(source_kind='attachment', attachment_id=doc, source_revision=revision)
            _, version, original, blocks = _resolve_with_index(target, db_path, conversation_id=conversation_id, resolve_cache=cache)
            full = version['text' if original else 'redacted_text']
            # 短正文的引用卡片有数量上限。整段正文或分页覆盖全部块均可证明全文已送达。
            entire = any(f'[脱敏资料：{attachment_alias(doc)}]\n{full}' in body for body in self.bodies.get(key, ()))
            covered = set(blocks) if entire else {card['block_id'] for card in valid}
            reading.update(status='full' if version['complete'] and len(covered) == len(blocks) else 'partial',
                           excerpt_count=len(covered))
            pages = {blocks[item]['locator']['page'] for item in covered if 'page' in blocks[item]['locator']}
            if pages:
                reading['page_count'] = len(pages)
            if not version['complete']:
                reading['incomplete'] = True
            locations.append(valid[0])
        if self.comparison and (result.status == 'done' or result.stop_reason == 'partial_result'):
            statuses = [r['status'] for r in result.attachment_readings if (r['attachment_id'], r['source_revision']) in self.required]
            review = next((event for event in reversed(result.events) if event.tool_name == 'task_evidence_check'), None)
            if review and review.data.get('review_issue') == 'attachment_coverage_missing':
                result.content = '比较所需的附件尚未全部取得可核对的证据，无法完成比较。'
                result.output_blocks = []
            elif len(statuses) < 2 or 'unavailable' in statuses:
                result.content = '缺少可核对的附件正文，无法完成比较。请补充缺失的资料或重新上传。'
                result.stop_reason = 'partial_result'
                result.output_blocks = []
            elif 'partial' in statuses:
                claim = re.search(r'完整|全面|全部|全文|逐[页条段]|读完|通读|所有|fully|entire', result.content, re.I)
                result.content = '仅有部分原文，无法完成全文比较。' + ('' if claim else '\n\n' + result.content)
                result.stop_reason = 'partial_result'
                result.output_blocks = []
        return locations

"""多份附件只按实际发出的版本正文和证据计入阅读范围。"""
import asyncio
import json

import pytest

from app import db
from app.attachments.service import AttachmentStore, create_attachment, parse_attachment
from app.chat.conversations import create_conversation
from app.chat.service import agent_history, attachment_context, save_chat_message, save_stream_result
from app.domain import ModelResponse
from app.library.document_context import attachment_document_context
from app.library.evidence import validate_evidence
from test_agent_runtime import ScriptedModel, runtime_for


@pytest.fixture
def documents(tmp_path, monkeypatch):
    monkeypatch.setattr(db, 'DB_PATH', tmp_path / 'chat.db')
    db.init_db(db.DB_PATH)
    cid = create_conversation('多文档')['id']
    store = AttachmentStore(local_root=tmp_path / 'files')

    def upload(name, text):
        doc = create_attachment(cid, 'document', name, text.encode(), store=store)
        parse_attachment(doc['id'], store=store)
        return doc['id']

    return cid, upload


def test_eight_documents_share_preview_budget(documents):
    cid, upload = documents
    ids = [upload(f'{i}.txt', f'contract-{i} ' * 600) for i in range(8)]
    _, summaries, _ = attachment_context(cid, ids, [])
    _, cards, targets, _, complete = attachment_document_context(cid, summaries)
    assert not complete and len(targets) == 8
    for evidence in (cards, [c for s in summaries for c in s['evidence']]):
        assert {c['attachment_id'] for c in evidence} == set(ids)
        assert sum(len(c['excerpt']) for c in evidence) <= 12000


@pytest.mark.parametrize('question, expected', [('第二份怎么改', [1]), ('看看 private-A.txt', [0]),
                                               ('对比两份合同', [0, 1]), ('按 JD 评估简历匹配度', [0, 1])])
def test_selected_followup_across_turns(documents, question, expected):
    cid, upload = documents
    ids = [upload('private-A.txt', 'alpha experience'), upload('private-B.txt', 'beta requirement')]
    for doc in ids:
        _, summaries, _ = attachment_context(cid, [doc], [])
        save_chat_message('user', '看看', {'attachments': summaries}, cid)
    current = save_chat_message('user', question, conversation_id=cid)
    history = agent_history(cid, current['id'])
    assert [d for m in history for d in m.payload.get('document_attachment_ids', [])] == [ids[i] for i in expected]
    model = ScriptedModel([ModelResponse(content='{"kind":"conversation","sources":[]}'), ModelResponse(content='分析完成')])
    result = asyncio.run(runtime_for(model).run(question, history=history, conversation_id=cid))
    assert {r['attachment_id'] for r in result.model_dump()['attachment_readings']} == {ids[i] for i in expected}
    assert 'private-' not in str(model.requests)


def test_short_reading_and_verified_card_persist(documents):
    cid, upload = documents
    doc = upload('private.txt', 'alpha fact')
    _, summaries, _ = attachment_context(cid, [doc], [])
    user = save_chat_message('user', '看看简历', {'attachments': summaries}, cid)
    _, _, targets, _, _ = attachment_document_context(cid, summaries)
    model = ScriptedModel([ModelResponse(content='建议补充细节。')])

    async def stream():
        return [e async for e in runtime_for(model).run_stream('看看简历', conversation_id=cid, document_targets=targets)]

    result = asyncio.run(stream())[-1].result
    assert len(model.requests) == 1 and result.status == 'done'
    expected = [{'attachment_id': doc, 'source_revision': targets[0]['source_revision'], 'status': 'full', 'excerpt_count': 1}]
    assert result.model_dump()['attachment_readings'] == expected
    assert validate_evidence(result.evidence[0], conversation_id=cid)
    assert result.evidence[0]['citation_id'] in '\n'.join(m.content for m in model.requests[0].messages)
    saved = save_stream_result(cid, None, user, result)['assistant_message']
    with db.connect() as conn:
        row = conn.execute('SELECT payload_json FROM chat_messages WHERE id=?', (saved['id'],)).fetchone()
    assert json.loads(row[0])['agent']['attachment_readings'] == expected


def test_missing_contract_cannot_stream_complete_comparison(documents):
    cid, upload = documents
    ids = [upload('a.txt', 'alpha contract ' * 500), upload('b.txt', 'beta contract')]
    _, _, targets, _, _ = attachment_document_context(cid, [{'id': doc} for doc in ids])
    targets[1]['source_revision'] = '0' * 64
    model = ScriptedModel([ModelResponse(content='{"kind":"conversation","sources":[]}'), ModelResponse(content='已完整对比所有合同。')])

    async def stream():
        return [e async for e in runtime_for(model).run_stream('对比两份合同', conversation_id=cid, document_targets=targets)]

    events = asyncio.run(stream())
    result = events[-1].result
    assert '已完整对比' not in result.content + ''.join(e.delta or '' for e in events)
    assert '无法' in result.content
    assert [r['status'] for r in result.model_dump()['attachment_readings']] == ['partial', 'unavailable']


def test_long_comparison_prioritizes_requested_clauses_per_file(documents):
    cid, upload = documents
    ids = [upload(f'{i}.txt', '合同背景。' * 1500 + f'违约责任：赔偿{i}万元。') for i in (1, 2)]
    _, _, targets, _, _ = attachment_document_context(cid, [{'id': doc} for doc in ids])
    model = ScriptedModel([ModelResponse(content='{"kind":"conversation","sources":[]}'), ModelResponse(content='赔偿金额不同。')])
    result = asyncio.run(runtime_for(model).run('对比两份合同的违约责任', conversation_id=cid, document_targets=targets))
    sent = '\n'.join(m.content for m in model.requests[-1].messages)
    assert '赔偿1万元' in sent and '赔偿2万元' in sent
    assert len(result.evidence) == 2 and all('违约责任' in c['excerpt'] for c in result.evidence)
    assert result.stop_reason == 'partial_result'


def test_tool_evidence_counts_only_delivered_blocks_once(documents):
    from app.domain import AgentMessage, AgentRunResult
    from app.library.attachment_readings import AttachmentReadings
    from app.tools.base import ToolContext
    from app.tools.read_library_source import ReadLibrarySourceTool

    cid, upload = documents
    doc = upload('alpha.txt', 'alphabet ' * 190)
    _, _, targets, _, _ = attachment_document_context(cid, [{'id': doc}])
    page = asyncio.run(ReadLibrarySourceTool().execute(targets[0], ToolContext(platform_name='manual', conversation_id=cid)))
    cards = page.data['evidence']
    readings = AttachmentReadings()
    readings.expect(targets)
    payload = {'status': 'done', 'tool_name': 'read_library_source', 'evidence': cards}
    message = AgentMessage(role='tool', content=json.dumps(cards[:1]), payload=payload)
    readings.record([message, message, message.model_copy(update={'content': '已压缩'})])
    result = AgentRunResult(content='说明', provider='test', platform='manual', rounds=1)
    readings.finalize(result, cid, None)
    assert result.attachment_readings[0]['excerpt_count'] == 1
    assert result.attachment_readings[0]['status'] == 'partial'


def test_incomplete_extraction_never_counts_as_full(documents):
    cid, upload = documents
    doc = upload('short.txt', 'short text')
    _, _, targets, _, _ = attachment_document_context(cid, [{'id': doc}])
    with db.connect() as conn:
        conn.execute('UPDATE document_source_versions SET complete=0 WHERE revision=?', (targets[0]['source_revision'],))
    model = ScriptedModel([ModelResponse(content='{"kind":"conversation","sources":[]}'), ModelResponse(content='片段')])
    result = asyncio.run(runtime_for(model).run('看看简历', conversation_id=cid, document_targets=targets))
    assert result.attachment_readings[0]['incomplete'] is True
    assert result.attachment_readings[0]['status'] == 'partial'


def test_review_of_one_contract_cannot_cover_both(documents):
    from app.tools.read_library_source import ReadLibrarySourceTool
    from test_agent_task_react import FIRST, SECOND, ReadAndCheckModel

    cid, upload = documents
    ids = [upload('a.txt', FIRST + '背景资料。' * 185 + SECOND), upload('b.txt', '签收人仍未确认。')]
    _, _, targets, _, _ = attachment_document_context(cid, [{'id': doc} for doc in ids])
    model = ReadAndCheckModel(targets[0], 'continue')
    result = asyncio.run(runtime_for(model, ReadLibrarySourceTool()).run(
        '对比两份合同的签收人和验收期限', conversation_id=cid, document_targets=targets,
    ))
    checks = [event.data for event in result.events if event.tool_name == 'task_evidence_check']
    assert checks[-1]['decision'] == 'partial'
    assert checks[-1]['review_issue'] == 'attachment_coverage_missing'
    assert result.stop_reason == 'partial_result'
    assert {card['attachment_id'] for card in result.evidence} == set(ids)


def test_ordinal_after_multiple_uploads_excludes_other_sources(documents):
    cid, upload = documents
    ids = [upload('first.txt', 'private-alpha'), upload('second.txt', 'selected-beta')]
    _, summaries, _ = attachment_context(cid, ids, [])
    save_chat_message('user', '请看看', {'attachments': summaries}, cid)
    current = save_chat_message('user', '只看第二份，怎么改', conversation_id=cid)
    history = agent_history(cid, current['id'])
    model = ScriptedModel([ModelResponse(content='修改建议')])
    result = asyncio.run(runtime_for(model).run(current['content'], history=history, conversation_id=cid))
    assert len(model.requests) == 1
    assert 'private-alpha' not in str(model.requests) and 'selected-beta' in str(model.requests)
    assert [r['attachment_id'] for r in result.attachment_readings] == [ids[1]]


@pytest.mark.parametrize('question, missing', [
    ('对比这份报告中的两个方案', False),
    ('对照下文岗位要求分析单份简历：至少三年经验', False),
    ('对比两份合同', True),
])
def test_comparison_distinguishes_inline_and_missing_sources(documents, question, missing):
    cid, upload = documents
    doc = upload('a.txt', '两种方案存在差异。')
    _, _, targets, _, _ = attachment_document_context(cid, [{'id': doc}])
    model = ScriptedModel([ModelResponse(content='{"kind":"conversation","sources":[]}'), ModelResponse(content='差异在成本。')])
    result = asyncio.run(runtime_for(model).run(question, conversation_id=cid, document_targets=targets))
    assert ('无法完成比较' in result.content) == missing
    assert result.attachment_readings[0]['status'] == 'full'

"""Exercise the task contract through the built-in runtime and real checkpoint schema."""
from __future__ import annotations

import asyncio
import json

import pytest

from app.agent.completion import verify_attachments, verify_contract
from app.domain import AgentMessage, AgentPlan, AgentPlanStep, AgentRunSnapshot, ModelResponse, ToolCall, ToolEvent
from app.domain.agent import CompletionCriterion, TaskContract
from app.search_options import WebSearchOptions
from app.tools.ask_user import AskUserTool
from test_agent_runtime import CountingTool, ScriptedModel, runtime_for


def test_simple_chat_does_not_add_a_model_call_or_contract_event():
    model = ScriptedModel([ModelResponse(content="你好！")])
    result = asyncio.run(runtime_for(model).run("你好"))
    assert result.status == "done"
    assert len(model.requests) == 1
    assert not any(event.tool_name == "completion_validator" for event in result.events)


def test_original_constraints_survive_model_summary_and_reply():
    async def scenario():
        raw = "仅使用上传的资料，核对 A、B、C 三家公司的产品、商业模式和定价。"
        model = ScriptedModel([
            ModelResponse(content='{"kind":"conversation","goal":"核对 A 公司产品","sources":["public_web"]}'),
            ModelResponse(tool_calls=[ToolCall(id="clarify", name="ask_user", arguments={
                "question": "请确认分析范围？", "options": [{"label": "全部公司"}, {"label": "A 公司"}],
            })]),
            ModelResponse(content='{"kind":"conversation","goal":"检索 A 公司","sources":["public_web"]}'),
            ModelResponse(content="A 公司产品已核对。"),
        ])
        web = CountingTool("search_public_web")
        runtime = runtime_for(model, web, AskUserTool())
        paused = await runtime.run(raw, web_search_options=WebSearchOptions(enabled=True))
        assert paused.status == "waiting_user"
        restored = AgentRunSnapshot.model_validate_json(paused.snapshot.model_dump_json())
        assert restored.contract.objective == raw
        assert restored.contract.offline is True
        assert restored.contract.attachment_scope == ()
        assert restored.execution_budget.tool_calls == 1

        result = await runtime.run("全部公司", resume=restored)
        assert web.calls == 0 and result.status == "failed"
        assert result.stop_reason == "partial_result"
        contract_message = next(message.content for message in model.requests[-1].messages if "工作状态以 JSON" in message.content)
        projected = json.loads(contract_message[contract_message.index("{"):])
        assert projected["contract"]["version"] == 2
        assert projected["contract"]["objective"] == raw
        assert projected["contract"]["clarifications"] == ["全部公司"]
        assert any("剩余工具调用最多 15 次" in message.content for message in model.requests[-1].messages)
        result_map = {item["criterion_id"]: item["status"] for event in result.events
                      if event.tool_name == "completion_validator" for item in event.data["verification"]}
        assert result_map == {"offline": "satisfied", "attachments": "unverifiable"}

    asyncio.run(scenario())


def test_claimed_file_needs_an_actual_publication_receipt():
    model = ScriptedModel([
        ModelResponse(content='{"kind":"conversation","sources":[],"expects_draft":false}'),
        ModelResponse(content="文件已生成：[下载 PDF](https://example.com/fake.pdf)"),
    ])
    result = asyncio.run(runtime_for(model).run("请生成 PDF 文件。"))
    assert result.status == "failed" and result.stop_reason == "partial_result"
    assert "example.com" not in result.content


def test_help_request_for_pdf_conversion_keeps_its_answer():
    model = ScriptedModel([
        ModelResponse(content='{"kind":"conversation","sources":[],"expects_draft":false}'),
        ModelResponse(content="在编辑器里打开文档，然后选择导出为 PDF。"),
    ])
    result = asyncio.run(runtime_for(model).run("请提供如何把文档转换为 PDF 的步骤。"))
    assert result.status == "done" and "编辑器" in result.content


@pytest.mark.parametrize('request_text, required', [
    ('不要生成 PDF，只给正文', False),
    ('请生成 PDF 并说明操作步骤', True),
    ('不要联网直接生成 PDF', True),
    ('请输出 Word 文件', True),
    ('如何生成 PDF？', False),
])
def test_effective_file_delivery(request_text, required):
    model = ScriptedModel([
        ModelResponse(content='{"kind":"conversation","sources":[],"expects_draft":false}'),
        ModelResponse(content='正文内容'),
    ])
    result = asyncio.run(runtime_for(model).run(request_text))
    checks = [item for event in result.events for item in event.data.get('verification', ())]
    assert any(item['criterion_id'].startswith('file') for item in checks) is required
    assert result.status == ('failed' if required else 'done')


@pytest.mark.parametrize('text', ['暂不生成 PDF', '先别生成两张图', '不要生成两张图片', '先别画'])
def test_deferred_delivery_overrides_classifier_and_previous_quantity(text):
    from app.agent.orchestration import TaskUnderstanding
    from app.agent.task_intent import resolve_delivery

    previous = TaskContract(objective='另配两张图', criteria=(
        CompletionCriterion(id='image', kind='image', requirement='配图', quantity=2),
    ))
    classified = TaskUnderstanding(kind='conversation', image_request='generate', image_count=2, file_formats=['pdf'])
    result = resolve_delivery(text, previous, classified, draft=True, presentation=False)
    assert not result.formats and result.images == (2 if 'PDF' in text else 0)


def test_delivery_correction_preserves_unrelated_requirements():
    from app.agent.task_intent import resolve_delivery

    contract = TaskContract(objective='输出 Word 文件，另配两张图', criteria=(
        CompletionCriterion(id='file:docx', kind='file', requirement='Word'),
        CompletionCriterion(id='image', kind='image', requirement='图片', quantity=2),
    ))
    changed = resolve_delivery('两张改成一张', contract, None, draft=False, presentation=False)
    assert changed.images == 1 and changed.formats == ('docx',)
    text = resolve_delivery('改成正文', contract, None, draft=False, presentation=False)
    assert text.images == 0 and not text.formats


def test_presentation_correction_and_explicit_scope():
    from app.agent.task_intent import resolve_delivery

    request = '读这两份附件，只用本地资料写一份摘要，再做成 PPT，另配两张图'
    initial = resolve_delivery(request, None, None, draft=False, presentation=True)
    assert initial.images == initial.attachments == 2 and initial.summary and not initial.formats
    previous = TaskContract(objective=request, criteria=(
        CompletionCriterion(id='ppt-summary', kind='draft', requirement='摘要'),
        CompletionCriterion(id='pptx', kind='presentation', requirement='演示文稿'),
        CompletionCriterion(id='image', kind='image', requirement='配图', quantity=2),
    ))
    changed = resolve_delivery('先不要图，保留摘要和 PPT', previous, None, draft=False, presentation=True)
    assert changed.images == 0 and changed.summary and changed.presentation
    unbound = resolve_delivery(request, None, None, draft=True, presentation=False)
    assert unbound.formats == ('pptx',) and not unbound.presentation


def test_partial_delivery_preserves_summary_and_distinct_missing_items():
    from app.agent.answer_delivery import partial_delivery
    from app.domain.agent import VerificationResult

    body = '上季度已完成主版本发布。'
    gaps = (VerificationResult(criterion_id='pptx', method='receipt', status='unsatisfied', reason='演示文稿制作失败。'),
            VerificationResult(criterion_id='image', method='image_receipt', status='unsatisfied', reason='图片生成尚待授权。'))
    assert partial_delivery(body, gaps) == body + '\n\n演示文稿制作失败。\n\n图片生成尚待授权。'


def test_missing_file_preserves_factual_progress_and_strips_unverified_delivery():
    from app.agent.answer_delivery import partial_delivery
    from app.domain.agent import VerificationResult

    gap = VerificationResult(criterion_id='file:pdf', method='receipt', status='unsatisfied', reason='无回执')
    body = '上季度已完成主版本发布。[发布说明](https://example.org/release)。'
    text = partial_delivery(body + '已生成 PDF。[下载](https://example.org/fake.pdf)', (gap,),
                            source_urls=('https://example.org/release',))
    assert text.startswith(body) and '已生成' not in text and 'fake.pdf' not in text


def test_stale_summary_and_missing_attachment_cannot_satisfy_presentation_inputs():
    contract = TaskContract(objective='读两份附件，写摘要再做成 PPT', version=2, attachment_scope=(('one', 'v1'),), criteria=(
        CompletionCriterion(id='ppt-summary', kind='draft', requirement='摘要'),
        CompletionCriterion(id='attachments', kind='attachments', requirement='两份附件', quantity=2),
    ))
    messages = [AgentMessage(role='assistant', content='上个任务', payload={'summary_version': 2}),
                AgentMessage(role='user', content='本轮', payload={'task_user_turn': True, 'evidence': [
                    {'attachment_id': 'one', 'source_revision': 'v1', 'citation_id': 'a', 'excerpt': '资料'}]}),
                AgentMessage(role='assistant', content='旧摘要', payload={'summary_version': 1})]
    events = [ToolEvent(round=1, tool_call_id='review', tool_name='delivery_validator', status='done', message='通过')]
    assert [item.status for item in verify_contract(contract, events, messages, set(), {})] == ['unverifiable'] * 2


@pytest.mark.parametrize('revision,receipt,expected', [
    ('v2', 'done', 'satisfied'), ('v1', 'done', 'unverifiable'), ('v2', 'failed', 'unverifiable'),
])
def test_attachment_preflight_matches_final_verification(revision, receipt, expected):
    criterion = CompletionCriterion(id='source-check', kind='attachments', requirement='指定版本')
    contract = TaskContract(objective='根据附件写摘要', attachment_scope=(('one', 'v2'),), criteria=(criterion,))
    messages = [AgentMessage(role='tool', payload={'status': receipt, 'evidence': [
        {'attachment_id': 'one', 'source_revision': revision, 'citation_id': 'A1', 'excerpt': '资料'}]})]
    result = verify_attachments(contract, criterion, messages)
    assert result.status == expected
    assert result.references == (('A1',) if expected == 'satisfied' else ())
    assert verify_contract(contract, [], messages, set(), {}) == (result,)


def test_versioned_attachment_restore_keeps_the_task_marker():
    from app.chat.service import restore_snapshot_attachment_text

    original = AgentMessage(role="user", content="仅用附件\n[脱敏资料：合同]", payload={
        "task_user_turn": True,
        "document_targets": [{"source_kind": "attachment", "attachment_id": "contract", "source_revision": "rev"}],
    })
    snapshot = AgentRunSnapshot(route_kind="conversation", needs_plan=False, messages=[original], resume_mode="waiting_user")
    assert restore_snapshot_attachment_text(1, snapshot).messages == [original]


def test_presentation_pending_is_tied_to_the_submitted_job():
    contract = TaskContract(objective="制作演示文稿", criteria=(
        CompletionCriterion(id="pptx", kind="presentation", requirement="可访问的 PPTX 文件"),
    ))
    messages = [
        AgentMessage(role="tool", payload={"tool_name": "create_presentation", "status": "done",
                                          "job": {"id": "this-job", "status": "queued"}}),
        AgentMessage(role="tool", payload={"tool_name": "get_presentation", "status": "done",
                                          "job": {"id": "other-job", "status": "succeeded"}}),
    ]
    result = verify_contract(contract, [], messages, set(), {})[0]
    assert result.status == "pending" and result.references == ("this-job",)
    messages[-1].payload["job"]["id"] = "this-job"
    assert verify_contract(contract, [], messages, set(), {})[0].status == "unsatisfied"


@pytest.fixture
def adaptive_review():
    criteria = ["Alpha 能离线编辑", "Beta 能离线编辑"]
    contract = TaskContract(objective="分别核对两款产品", version=2, criteria=tuple(
        CompletionCriterion(id=f"evidence:{index}", kind="evidence", requirement=text)
        for index, text in enumerate(criteria, 1)
    ))
    plan = AgentPlan(goal=contract.objective, route="conversation", strategy="adaptive", revision=1,
                     review_task_evidence=True, success_criteria=criteria, steps=[
        AgentPlanStep(id=name, title=name, tool_name="search_library", risk="read_only", status="done",
                      criterion_id=f"evidence:{index}", search_query=name)
        for index, name in enumerate(("Alpha", "Beta"), 1)
    ])
    plan.steps.append(AgentPlanStep(id="extra", title="备选", tool_name="search_library", risk="read_only"))
    messages = [AgentMessage(role="tool", tool_call_id=f"call-{name}", payload={
        "task_observation": True, "tool_name": "search_library", "status": "done", "step_id": name,
        "observed_arguments": {"query": name},
        "evidence": [{"citation_id": name, "excerpt": f"{name} 支持离线编辑",
                      "attachment_id": "manual", "source_revision": "v1"}],
    }) for name in ("Alpha", "Beta")]
    binding = {"contract_version": 2, "revision": 1, "observation_id": "call-Beta"}
    events = [
        ToolEvent(round=3, tool_call_id="task-check-call-Beta", tool_name="task_evidence_check", status="done",
                  message="已核对", data={**binding, "decision": "deliver", "support": {"1": ["Alpha"], "2": ["Beta"]}}),
        ToolEvent(round=3, tool_call_id="delivery-review-3", tool_name="agent_delivery_review", status="done",
                  message="已核对", data=binding),
    ]
    return contract, plan, messages, events


@pytest.mark.parametrize("event_index", [0, 1])
@pytest.mark.parametrize("field, stale", [("contract_version", 1), ("revision", 0), ("observation_id", "call-Alpha")])
def test_adaptive_requires_both_reviews_of_latest_observation(adaptive_review, event_index, field, stale):
    contract, plan, messages, events = adaptive_review
    events[event_index].data[field] = stale
    results = verify_contract(contract, events, messages, set(), {}, plan=plan)
    assert all(item.status == "unverifiable" and not item.references for item in results)


@pytest.mark.parametrize("strategy", ["adaptive", "standard"])
def test_shared_source_can_support_two_queries_with_distinct_receipts(adaptive_review, strategy):
    contract, plan, messages, events = adaptive_review
    plan.strategy = strategy
    messages[1].payload["evidence"][0]["excerpt"] = "Alpha 和 Beta 都能离线编辑"
    events[0].data["support"] = {1: ["Beta"], 2: ["Beta"]}
    results = verify_contract(contract, events, messages, set(), {}, plan=plan)
    assert all(item.status == "satisfied" and item.references == ("Beta",) for item in results)


@pytest.mark.parametrize("missing", ["no_receipt", "wrong_query", "same_call", "failed", "prior_task", "dependency"])
def test_adaptive_shared_source_cannot_replace_mandatory_steps(adaptive_review, missing):
    contract, plan, messages, events = adaptive_review
    # 一个出处可以支持两项结论，但不能代替两个必需操作的回执。
    events[0].data["support"] = {1: ["Beta"], 2: ["Beta"]}
    if missing == "no_receipt":
        messages.pop(0)
    if missing == "wrong_query":
        messages[0].payload["observed_arguments"] = {"query": "Beta"}
    if missing == "same_call":
        messages[0].tool_call_id = "call-Beta"
    if missing == "failed":
        messages[0].payload["status"] = "failed"
    if missing == "prior_task":
        messages.insert(1, AgentMessage(role="user", payload={"task_user_turn": True}))
    if missing == "dependency":
        plan.steps[-1].depends_on = ["Beta"]
    results = verify_contract(contract, events, messages, {"search_library"}, {}, plan=plan)
    assert any(item.status != "satisfied" for item in results)


@pytest.mark.parametrize("strategy, status", [("", "satisfied"), ("standard", "unverifiable"), ("adaptive", "unverifiable")])
def test_only_legacy_reviews_accept_unversioned_checkpoints(adaptive_review, strategy, status):
    contract, plan, _, events = adaptive_review
    plan.strategy = strategy
    events[0].data = {"support": {"1": ["Alpha"], "2": ["Beta"]}}
    events[1].data = {}
    results = verify_contract(contract, events, [], set(), {}, plan=plan)
    assert all(item.status == status for item in results)


def test_adaptive_rejects_cards_outside_review_window(adaptive_review):
    contract, plan, messages, events = adaptive_review
    cards = messages[1].payload["evidence"]
    cards[:0] = [{"citation_id": f"other-{i}", "excerpt": "其他资料"} for i in range(8)]
    first, second = verify_contract(contract, events, messages, set(), {}, plan=plan)
    assert first.status == "satisfied" and first.references == ("Alpha",)
    assert second.status == "unverifiable" and not second.references


def test_adaptive_rechecks_attachment_scope_and_keeps_valid_criteria(adaptive_review):
    contract, plan, messages, events = adaptive_review
    contract = contract.model_copy(update={"attachment_scope": (("manual", "v1"),)})
    messages[1].payload["evidence"][0]["source_revision"] = "v2"
    first, second = verify_contract(contract, events, messages, set(), {}, plan=plan)
    assert first.status == "satisfied" and first.references == ("Alpha",)
    assert second.status == "unverifiable" and not second.references


def test_adaptive_web_review_uses_real_source_numbers_and_visible_excerpts(adaptive_review):
    contract, plan, messages, events = adaptive_review
    plan.review_web_evidence = True
    events[0].tool_name = "web_evidence_check"
    events[0].data.update(decision="answer", support={1: ["W1"], 2: ["W2"]})
    for step, message in zip(plan.steps[:2], messages, strict=True):
        step.tool_name = "search_public_web"
        step.risk = "external_read"
        message.payload.update(tool_name=step.tool_name, evidence=[], sources=[{
            "url": f"https://example.com/{step.id}", "excerpt": f"{step.id} 支持离线编辑",
        }])
    assert all(item.status == "satisfied" for item in verify_contract(contract, events, messages, set(), {}, plan=plan))
    messages[1].payload["sources"][0]["excerpt"] = ""
    events[0].data["support"][1] = ["W9"]
    results = verify_contract(contract, events, messages, set(), {}, plan=plan)
    assert all(item.status == "unverifiable" and not item.references for item in results)

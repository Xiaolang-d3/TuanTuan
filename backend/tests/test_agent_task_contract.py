"""Exercise the task contract through the built-in runtime and real checkpoint schema."""
from __future__ import annotations

import asyncio
import json

from app.agent.completion import verify_contract
from app.domain import AgentMessage, AgentRunSnapshot, ModelResponse, ToolCall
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

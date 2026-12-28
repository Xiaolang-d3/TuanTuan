import json

import pytest

from app.agent import settings
from app.agent.citations import repair_messages
from app.agent.context_manager import ContextBudget, compact_optional_messages, request_text_breakdown
from app.agent.model_router import ModelRouter
from app.domain import AgentMessage, ModelRequest, ToolDefinition
from app.models import ModelProviderError
from app.models.openai_compatible import SYSTEM_PROMPT


def optional(role, content, **payload):
    return AgentMessage(role=role, content=content, payload={"optional_history": True, **payload})


def test_request_text_breakdown_counts_each_visible_part_once():
    from app.library.document_context import ATTACHMENT_PREFIX

    attachment = ATTACHMENT_PREFIX + "附件正文"
    web = {"tool_name": "search_public_web", "sources": [{"excerpt": "网页内容"}]}
    local = {"tool_name": "search_library", "evidence": [{"excerpt": "文档片段"}]}
    call = {"id": "call-1", "name": "read", "arguments": {"id": 1}}
    request = ModelRequest(messages=[
        AgentMessage(role="user", content="旧问题" + attachment, payload={"pinned_history": True}),
        AgentMessage(role="assistant", content="旧回答", payload={"pinned_history": True}),
        AgentMessage(role="user", content="旧来源", payload={**web, "retained_evidence": True}),
        AgentMessage(role="user", content="新问题" + attachment, payload={"image_urls": ["data:image/png;base64,AA"]}),
        AgentMessage(role="assistant", content="中间文本", payload={"tool_calls": [call]}),
        AgentMessage(role="tool", content="不计入的状态", payload=web),
        AgentMessage(role="tool", content="不计入的状态", payload=local),
        AgentMessage(role="system", content=""),
    ], tools=[ToolDefinition(name="read", description="查询", input_schema={"type": "object"})])

    assert request_text_breakdown(request) == {
        "question": 3, "history": 6, "other": 4,
        "documents": 2 * len(attachment) + len(json.dumps(local, ensure_ascii=False)),
        "web": 3 + len(json.dumps(web, ensure_ascii=False)),
        "tools": len('read查询{"type": "object"}') + len('read{"id": 1}'),
    }


def test_citation_repair_draft_is_not_the_user_question():
    messages = repair_messages("查询公开资料", "继续", "包含来源的回答草稿", [])
    assert request_text_breakdown(ModelRequest(messages=messages)) == {
        "system": len(messages[0].content), "other": len(messages[1].content),
    }


def test_compaction_removes_oldest_whole_turn_only_as_needed():
    oldest = [optional("user", '旧问题\n"quoted"'), optional("assistant", "旧回答"), optional("assistant", "追记")]
    newer = [optional("user", "次新问题"), optional("assistant", "次新回答")]
    system = AgentMessage(role="system", content="当前计划")
    current = optional("user", "当前要求")
    messages = [*oldest, *newer, system, current]
    original = [message.model_dump() for message in messages]
    oldest_bytes = sum(len(message.model_dump_json().encode("utf-8")) + 1 for message in oldest)

    assert compact_optional_messages(messages, 0) is messages
    assert compact_optional_messages(messages, oldest_bytes) == [*newer, system, current]
    projected = compact_optional_messages(messages, oldest_bytes + 1)
    assert projected == [system, current]
    assert projected[0] is system and projected[1] is current
    assert [message.model_dump() for message in messages] == original


def test_compaction_keeps_incomplete_and_nonplain_turns():
    messages = [
        optional("assistant", "孤立回答"),
        optional("user", "未回答的问题"),
        AgentMessage(role="user", content="历史约束"),
        optional("assistant", "已知悉"),
        optional("user", "有附件的问题", evidence=[{"reference": "R1"}]),
        optional("assistant", "附件答案"),
        optional("user", "有工具的问题"),
        optional("assistant", "", tool_calls=[{"id": "call-1"}], reasoning_details=[{"signature": "signed"}]),
        AgentMessage(role="tool", tool_call_id="call-1", payload={"content": "tool result"}),
        optional("assistant", "工具结论"),
        AgentMessage(role="user", content="当前问题"),
    ]

    assert compact_optional_messages(messages, 1_000_000) is messages


def test_web_compaction_preserves_call_pairings_and_latest_evidence():
    older_call = optional("assistant", "", tool_calls=[{"id": "old"}], reasoning_details=[{"signature": "signed"}])
    latest_call = optional("assistant", "", tool_calls=[{"id": "latest"}])
    older_source = {"source_id": "W1", "url": "https://example.com/old", "excerpt": "旧摘录" * 100}
    older = AgentMessage(role="tool", tool_call_id="old", payload={
        "tool_name": "search_public_web", "context_compacted": True, "sources": [older_source],
    })
    latest = AgentMessage(role="tool", tool_call_id="latest", payload={
        "tool_name": "search_public_web", "context_compacted": True,
        "sources": [{"source_id": "W2", "url": "https://example.com/latest", "excerpt": "最新摘录"}],
    })
    current = AgentMessage(role="user", content="查公开资料")
    messages = [current, older_call, older, latest_call, latest]

    projected = compact_optional_messages(messages, 1)

    assert projected[0] is current and projected[1] is older_call
    assert projected[2].tool_call_id == older.tool_call_id
    assert projected[2].payload["sources"] == [{**older_source, "excerpt": "", "excerpt_omitted": True}]
    assert projected[3] is latest_call and projected[4] is latest
    assert older.payload["sources"] == [older_source]
    assert compact_optional_messages(projected, 1) is projected


def test_router_projects_only_on_dispatch_with_a_known_overflow(monkeypatch):
    monkeypatch.setattr(settings, "get_agent_settings", lambda: {})
    historical = [optional("user", "旧问题" * 50), optional("assistant", "旧答案" * 50)]
    current = AgentMessage(role="user", content="当前请求" * 50)
    tools = [ToolDefinition(name="read", description="read a record", input_schema={"type": "object"})]
    request = ModelRequest(messages=[*historical, current], tools=tools, parameters={"max_output_tokens": 40})
    system_bound = len((SYSTEM_PROMPT + settings.persona_prompt({})).encode("utf-8"))
    input_bound = len(request.model_dump_json(exclude={"parameters"}).encode("utf-8")) + system_bound
    exact_limit = input_bound + 40
    connection = {"parameters": {"max_output_tokens": 50}}
    provider = object()

    budget = ContextBudget.for_request(request, context_limit=exact_limit, system_bound=system_bound, output_limit=40)
    assert (budget.input_bound, budget.output_limit, budget.excess_bytes) == (input_bound, 40, 0)
    exact_router = ModelRouter({"execute": {**connection, "context_limit": exact_limit}}, {"execute": provider})
    unknown_router = ModelRouter({"execute": connection}, {"execute": provider})
    limited_router = ModelRouter({"execute": {**connection, "context_limit": exact_limit - 1}}, {"execute": provider})
    tight_router = ModelRouter({"execute": {**connection, "context_limit": system_bound}}, {"execute": provider})

    assert exact_router.select_for_call("execute", request)[2] is request
    assert unknown_router.select_for_call("execute", request)[2] is request
    with pytest.raises(ModelProviderError, match="超过"):
        limited_router.select("execute", request)
    resolved, _, projected = limited_router.select_for_call("execute", request)
    assert resolved is provider
    assert projected.messages == [current] and projected.messages[0] is current
    assert projected.tools == tools and projected.parameters == request.parameters
    assert "history" not in request_text_breakdown(projected)
    assert request.messages == [*historical, current]
    with pytest.raises(ModelProviderError, match="超过"):
        tight_router.select_for_call("execute", request)

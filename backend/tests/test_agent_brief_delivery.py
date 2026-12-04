"""Replay the brief delivery flow through the real runtime without network calls."""
from __future__ import annotations

import asyncio
import json

import pytest

from app.agent.egress_policy import APPROVE_OPTION_LABEL
from app.domain import AgentMessage, AgentRunSnapshot, ModelResponse, ToolCall, ToolResult
from app.search_options import WebSearchOptions
from test_agent_runtime import CountingTool, ScriptedModel, runtime_for

REQUEST = "查一下最新进展，写一页简报，列出已知限制"
SOURCE = "https://example.com/source"
QUOTE = "示例信息仅用于验证公开来源的引用流程。"
CLAIM = "本次资料用于验证引用流程。"
DRAFT = f"## 最新进展\n\n{CLAIM}[[web:W1]]\n\n限制：当前仅有一份示例来源。"
CLASSIFY = ModelResponse(content='{"kind":"content_creation","sources":["public_web"],"expects_draft":true}')


def web_call(number=1):
    return ModelResponse(tool_calls=[ToolCall(
        id=f"search-{number}", name="search_public_web", arguments={"query": f"系统公告 {number}"},
    )])


def review(issue="", *, quote=QUOTE):
    return ModelResponse(content=json.dumps({
        "complete": not issue, "issue": issue, "reason": "缺少已知限制" if issue else "",
        "claims": [] if issue else [{"text": CLAIM, "source_id": "C1", "quote": quote}],
    }, ensure_ascii=False))


@pytest.mark.parametrize("candidate,verdict,revised,final_verdict,expected,review_count", [
    (DRAFT, review(), None, None, "done", 1),
    ("", None, DRAFT, review(), "done", 1),
    (DRAFT, review("requirements"), DRAFT, review("requirements"), "failed", 2),
    (DRAFT.replace("[[web:W1]]", "[历史来源](https://old.example/report)"), None,
     DRAFT, review(), "done", 1),
    (DRAFT, review(quote="不在任何来源中出现的看似可信段落"), DRAFT, review(), "done", 2),
    (DRAFT, ModelResponse(content="格式错误"), None, None, "failed", 1),
    (DRAFT, TimeoutError(), None, None, "failed", 1),
], ids=["good", "empty", "requirements", "old-link", "unsupported", "invalid-review", "timeout"])
def test_brief_delivery_replay(candidate, verdict, revised, final_verdict, expected, review_count):
    async def scenario():
        responses = [CLASSIFY, web_call(), ModelResponse(content=candidate)]
        if verdict is not None:
            responses.append(verdict)
        if revised is not None:
            responses.append(ModelResponse(content=revised))
        if final_verdict is not None:
            responses.append(final_verdict)
        model = ScriptedModel(responses)
        tool = CountingTool("search_public_web")
        stream = []

        async def events(event):
            stream.append(event)

        result = await runtime_for(model, tool).run(REQUEST, event_callback=events,
                                                     web_search_options=WebSearchOptions(enabled=True))
        reviews = [request for request in model.requests if "验收联网简报" in request.messages[0].content]
        print(f"brief_replay status={result.status} calls={len(model.requests)} reviews={len(reviews)}")
        assert result.status == expected
        assert tool.calls == 1 and len(reviews) == review_count
        assert all(not request.tools for request in reviews)
        assert not any(event.tool_name == "citation_validator" for event in result.events)
        assert sum(event.data.get("repair_started", False) for event in result.events) == int(revised is not None)
        assert [item.delta for item in stream if item.type == "text_delta"] == [result.content]
        assert SOURCE in result.content and "old.example" not in result.content
        if expected == "failed":
            assert result.stop_reason == "partial_result" and "尚未通过完整核验" in result.content
    asyncio.run(scenario())


@pytest.mark.parametrize("verb", ["整理成", "汇总成", "提炼成"])
def test_brief_delivery_applies_to_equivalent_requests(verb):
    async def scenario():
        prompt = REQUEST.replace("写一页", f"{verb}一页")
        model = ScriptedModel([CLASSIFY, web_call(), ModelResponse(content=DRAFT), review()])
        result = await runtime_for(model, CountingTool("search_public_web")).run(
            prompt, web_search_options=WebSearchOptions(enabled=True),
        )
        assert result.status == "done"
        assert "验收联网简报" in model.requests[-1].messages[0].content
    asyncio.run(scenario())


@pytest.mark.parametrize("revision,verdict", [
    ("我会稍后补上限制。", None),
    ("我会稍后补上限制。[[web:W1]]", review("body")),
])
def test_failed_brief_rewrite_keeps_existing_body(revision, verdict):
    async def scenario():
        initial = DRAFT.replace("\n\n限制：当前仅有一份示例来源。", "")
        responses = [CLASSIFY, web_call(), ModelResponse(content=initial), review("requirements"),
                     ModelResponse(content=revision)]
        if verdict is not None:
            responses.append(verdict)
        model = ScriptedModel(responses)
        result = await runtime_for(model, CountingTool("search_public_web")).run(
            REQUEST, web_search_options=WebSearchOptions(enabled=True),
        )
        assert result.stop_reason == "partial_result"
        assert CLAIM in result.content and SOURCE in result.content and "缺少已知限制" in result.content
        assert "稍后补上" not in result.content
    asyncio.run(scenario())


@pytest.mark.parametrize("near_claim", [True, False])
def test_reference_style_citation_must_support_the_claim_in_its_own_block(near_claim):
    async def scenario():
        reference = "[通告][report]"
        separator = "" if near_claim else "\n\n另见"
        draft = DRAFT.replace("[[web:W1]]", separator + reference) + f"\n\n[report]: {SOURCE}"
        model = ScriptedModel([CLASSIFY, web_call(), ModelResponse(content=draft), review(),
                               ModelResponse(content=draft), review()])
        result = await runtime_for(model, CountingTool("search_public_web")).run(
            REQUEST, web_search_options=WebSearchOptions(enabled=True),
        )
        assert result.status == ("done" if near_claim else "failed")
        if not near_claim:
            assert result.stop_reason == "partial_result" and "关键论断" in result.content
    asyncio.run(scenario())


def test_evidence_repair_fills_gap_through_normal_search_and_checks_final_draft():
    async def scenario():
        model = ScriptedModel([CLASSIFY, web_call(), ModelResponse(content=DRAFT), review("evidence"),
                               web_call(2), ModelResponse(content=DRAFT), review()])
        tool = CountingTool("search_public_web")
        result = await runtime_for(model, tool).run(REQUEST, web_search_options=WebSearchOptions(enabled=True))
        assert result.status == "done" and tool.calls == 2
        assert [tool.name for tool in model.requests[4].tools] == ["search_public_web"]
        assert model.requests[5].tool_choice == "none" and not model.requests[5].tools
    asyncio.run(scenario())


def test_brief_disabled_search_is_partial_even_with_historical_evidence():
    async def scenario():
        model = ScriptedModel([CLASSIFY, ModelResponse(content=f"可先核对。[历史来源]({SOURCE})")])
        tool = CountingTool("search_public_web")
        history = [AgentMessage(role="assistant", content="旧报告", payload={
            "retained_evidence": True, "tool_name": "search_public_web", "status": "done",
            "sources": [{"url": SOURCE, "excerpt": QUOTE}],
        })]
        result = await runtime_for(model, tool).run(REQUEST, history=history,
                                                     web_search_options=WebSearchOptions(enabled=False))
        assert tool.calls == 0 and result.status == "failed" and result.stop_reason == "partial_result"
        assert "未能联网取材" in result.content and SOURCE not in result.content
        assert len(model.requests) == 2
    asyncio.run(scenario())


def test_brief_failed_search_cannot_supply_citation_evidence():
    class FailedSearch(CountingTool):
        async def execute(self, arguments, context):
            result = await super().execute(arguments, context)
            return ToolResult(ok=False, status="failed", data=result.data, message="搜索失败")

    async def scenario():
        model = ScriptedModel([CLASSIFY, web_call(), ModelResponse(content=DRAFT),
                               web_call(2), ModelResponse(content=DRAFT)])
        tool = FailedSearch("search_public_web")
        result = await runtime_for(model, tool).run(REQUEST, web_search_options=WebSearchOptions(enabled=True))
        assert tool.calls == 2 and result.status == "failed" and result.stop_reason == "partial_result"
        assert SOURCE not in result.content
        assert len(model.requests) == 5
    asyncio.run(scenario())


def test_brief_budget_exit_uses_existing_material_without_extra_search():
    async def scenario():
        model = ScriptedModel([CLASSIFY, web_call(), ModelResponse(content=DRAFT), review("evidence")])
        tool = CountingTool("search_public_web")
        result = await runtime_for(model, tool, max_rounds=1).run(REQUEST, web_search_options=WebSearchOptions(enabled=True))
        assert tool.calls == 1 and result.stop_reason == "partial_result"
        assert len(model.requests) == 4 and not model.requests[2].tools
    asyncio.run(scenario())


def test_checkpoint_keeps_repair_budget_and_original_request(monkeypatch):
    async def scenario():
        model = ScriptedModel([CLASSIFY, web_call(), ModelResponse(content=DRAFT), review("requirements")])
        tool = CountingTool("search_public_web")
        runtime = runtime_for(model, tool)
        checkpoints = []
        def capture(ctx, *, rounds_used):
            checkpoints.append(runtime._build_snapshot(ctx, rounds_used=rounds_used).model_dump_json())

        monkeypatch.setattr(runtime, "_checkpoint_run", capture)
        await runtime.run(REQUEST, web_search_options=WebSearchOptions(enabled=True))
        snapshot = AgentRunSnapshot.model_validate_json(checkpoints[-1])
        assert snapshot.brief_delivery.repair == "requirements"
        resumed = ScriptedModel([ModelResponse(content=DRAFT), review("requirements")])
        result = await runtime_for(resumed, tool).run("继续", resume=snapshot)
        assert result.status == "failed" and result.stop_reason == "partial_result" and tool.calls == 1
        assert not resumed.requests[0].tools
        assert REQUEST in resumed.requests[1].messages[1].content
        assert not any(item.data.get("repair_started") for item in result.events)
    asyncio.run(scenario())


def test_checkpoint_replays_the_same_pending_repair_query(monkeypatch):
    async def scenario():
        model = ScriptedModel([CLASSIFY, web_call(), ModelResponse(content=DRAFT), review("evidence"), web_call(2)])
        runtime = runtime_for(model, CountingTool("search_public_web"))
        pending = []

        def capture(ctx, *, rounds_used):
            snapshot = runtime._build_snapshot(ctx, rounds_used=rounds_used)
            if snapshot.brief_delivery and snapshot.brief_delivery.pending_search:
                pending.append(snapshot.model_dump_json())

        monkeypatch.setattr(runtime, "_checkpoint_run", capture)
        await runtime.run(REQUEST, web_search_options=WebSearchOptions(enabled=True))
        snapshot = AgentRunSnapshot.model_validate_json(pending[0])
        assert snapshot.brief_delivery.pending_search == web_call(2).tool_calls[0]
        search = CountingTool("search_public_web")
        resumed = ScriptedModel([ModelResponse(content=DRAFT), review()])
        result = await runtime_for(resumed, search).run(REQUEST, resume=snapshot)
        assert result.status == "done" and search.calls == 1 and len(resumed.requests) == 2
        assert not resumed.requests[0].tools
    asyncio.run(scenario())


def test_brief_search_repair_waits_for_query_approval_then_resumes_once():
    async def scenario():
        request = f"根据我的笔记，{REQUEST}"
        classify = ModelResponse(content='{"kind":"content_creation","sources":["private_library","public_web"],"expects_draft":true}')
        plan = ModelResponse(content='{"goal":"写简报","steps":[{"tool_name":"get_library_context"},{"tool_name":"search_public_web"}]}')
        library_call = ModelResponse(tool_calls=[ToolCall(id="read", name="get_library_context", arguments={})])
        local = CountingTool("get_library_context")
        search = CountingTool("search_public_web")
        model = ScriptedModel([classify, plan, library_call, ModelResponse(content="暂无公开证据。"), web_call()])
        paused = await runtime_for(model, local, search).run(request, web_search_options=WebSearchOptions(enabled=True))
        assert paused.status == "waiting_user" and search.calls == 0
        assert paused.snapshot.brief_delivery.repair == "tools"
        snapshot = AgentRunSnapshot.model_validate_json(paused.snapshot.model_dump_json())
        resumed = ScriptedModel([web_call(), ModelResponse(content=DRAFT), review()])
        result = await runtime_for(resumed, local, search).run(APPROVE_OPTION_LABEL, resume=snapshot)
        assert result.status == "done" and search.calls == 1 and local.calls == 1
        assert not resumed.requests[1].tools
    asyncio.run(scenario())


def test_brief_cancellation_discards_candidate(monkeypatch):
    async def scenario():
        model = ScriptedModel([CLASSIFY, web_call(), ModelResponse(content=DRAFT), review()])
        runtime = runtime_for(model, CountingTool("search_public_web"))
        cancelled = False
        updates = []

        async def events(item):
            nonlocal cancelled
            updates.append(item)
            if item.event and item.event.tool_name == "delivery_validator":
                cancelled = True

        monkeypatch.setattr(runtime, "_cancel_requested", lambda _: cancelled)
        result = await runtime.run(REQUEST, event_callback=events, web_search_options=WebSearchOptions(enabled=True))
        assert result.status == "cancelled"
        assert not any(item.type == "text_delta" for item in updates)
    asyncio.run(scenario())


def test_brief_invalid_link_is_removed_from_partial_delivery():
    async def scenario():
        invalid = DRAFT.replace("[[web:W1]]", "[未知][old]\n\n[old]: https://old.example/report")
        model = ScriptedModel([CLASSIFY, web_call(), ModelResponse(content=invalid), ModelResponse(content=invalid)])
        result = await runtime_for(model, CountingTool("search_public_web")).run(
            REQUEST, web_search_options=WebSearchOptions(enabled=True),
        )
        assert result.status == "failed" and result.stop_reason == "partial_result"
        assert CLAIM in result.content and "old.example" not in result.content
    asyncio.run(scenario())

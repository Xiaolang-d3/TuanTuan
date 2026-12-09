"""Offline before/after Agent evaluation. Run the same script for each --repo.

This script is intentionally outside pytest collection. It reads application code
from the selected checkout and uses an isolated temporary SQLite workspace.
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch


BASELINE = "6227d0f"
CONTEXT_LIMIT = 6_000
WEB_TOOL = "search_public_web"
FIRST_QUERY = "Alpha 官方说明"
SECOND_QUERY = "Beta 官方说明"
QUOTES = ("Alpha 官方手册列出了离线模式。", "Beta 官方手册确认支持离线修改。")
OFFLINE_CONSTRAINT = "只用下文的两项事实"
FAKE_FILE_CLAIM = "文件已生成，可下载《会议纪要.docx》"


async def evaluate(workspace: Path) -> dict:
    """Run fixed model and tool responses through the checkout's real runtime."""
    from app.agent import settings
    from app.agent.model_router import ModelRouter
    from app.agent.runtime import AgentRuntime
    from app.db import init_db
    from app.domain import AgentMessage, ModelResponse, ToolCall, ToolResult
    from app.models import ModelProviderError, ModelProviderRegistry
    from app.search_options import WebSearchOptions
    from app.tools import ToolRegistry
    from app.workspace import use_workspace
    from test_agent_runtime import CountingTool, ScriptedModel

    def reply(payload):
        return ModelResponse(content=json.dumps(payload, ensure_ascii=False))

    def search_call(call_id, query):
        return ModelResponse(tool_calls=[ToolCall(id=call_id, name=WEB_TOOL, arguments={"query": query})])

    class FakeSearch(CountingTool):
        def __init__(self):
            super().__init__(WEB_TOOL)
            self.queries = []

        async def execute(self, arguments, context):
            query = arguments["query"]
            self.queries.append(query)
            index = (FIRST_QUERY, SECOND_QUERY).index(query)
            return ToolResult(ok=True, status="done", message="找到固定测试资料", data={
                "sources": [{"url": f"https://example.invalid/source-{index + 1}", "excerpt": QUOTES[index]}],
            })

    class ReplayModel(ScriptedModel):
        def __init__(self, responses, *, web=None, premature=False):
            super().__init__(responses)
            self.web = web
            self.premature = premature
            self.calls = []
            self.review_payloads = []
            self.unexpected_calls = 0

        async def generate(self, request):
            self.calls.append(len(request.model_dump_json(exclude={"parameters"}).encode("utf-8")))
            if self.web is not None:
                first = request.messages[0].content
                last = request.messages[-1].content
                if "生成简短、可执行、可审计的 JSON 计划" in last:
                    return plan
                if "对照用户目标和编号完成条件" in first:
                    if self.web.queries == [FIRST_QUERY]:
                        if self.premature:
                            # 模拟错误地把真实 Alpha 原文也当成 Beta 的支持依据。
                            return reply({"action": "deliver", "support": [
                                {"criterion": number, "source_id": "W1", "quote": QUOTES[0]} for number in (1, 2)
                            ]})
                        return ModelResponse(content="invalid JSON")
                    return reply({"action": "deliver", "support": [
                        {"criterion": number, "source_id": f"W{number}", "quote": quote}
                        for number, quote in enumerate(QUOTES, 1)
                    ]})
                if "独立核对最终回答" in first:
                    return reply({"verified": True})
                if request.tools and not self.web.queries:
                    return search_call("first", FIRST_QUERY)
                if self.web.queries:
                    facts = [f"{quote}[[web:W{number}]]" for number, quote in enumerate(QUOTES[:len(self.web.queries)], 1)]
                    return ModelResponse(content="\n".join(facts))
            if request.messages and "检查当前候选正文" in request.messages[0].content:
                self.review_payloads.append(json.loads(request.messages[-1].content))
                return reply({"complete": True, "reason": "正文已经起草"})
            if not self.responses:
                self.unexpected_calls += 1
                raise AssertionError("Fixture has no reply for this model request")
            return await super().generate(request)

    plan = reply({
        "expected_output": "核实两份公开手册中的离线功能",
        "success_criteria": ["Alpha 手册支持离线功能结论", "Beta 手册支持离线功能结论"],
        "steps": [
            {"id": "alpha", "tool_name": WEB_TOOL, "title": "核查 Alpha 手册", "search_query": FIRST_QUERY},
            {"id": "beta", "tool_name": WEB_TOOL, "title": "核查 Beta 手册", "depends_on": ["alpha"], "search_query": SECOND_QUERY},
        ],
    })

    async def run(model, content, *, search=None, web_enabled=False, history=None, cap=None):
        models = ModelProviderRegistry()
        models.register(model.name, model)
        tools = ToolRegistry()
        if search is not None:
            tools.register_handler(search)
        identity = {"profile_id": "offline", "profile_revision": 1, "connection_id": "offline", "connection_revision": 1}
        connection = {**identity, "parameters": {"max_output_tokens": 100}}
        if cap is not None:
            connection["context_limit"] = cap
        stages = ("classify", "plan", "execute", "synthesize")
        router = ModelRouter(dict.fromkeys(stages, connection), dict.fromkeys(stages, model))
        runtime = AgentRuntime(models, tools, model.name, "eval", 5, max_model_retries=0,
                               model_router=router, model_selection={**identity, "stage_selections": dict.fromkeys(stages, identity)})
        try:
            result = await runtime.run(content, history=history, web_search_options=WebSearchOptions(enabled=web_enabled))
        except ModelProviderError as error:
            return None, {"status": "rejected_before_dispatch", "error": error.code}
        return result, {
            "status": result.status,
            "stop_reason": result.stop_reason,
            "error": result.error.code if result.error else None,
            "asset_count": len(result.assets),
            "output_block_count": len(result.output_blocks),
            "steps": {step.id: step.status for step in result.plan.steps} if result.plan else {},
        }

    def record(model, result, outcome, passed, **observations):
        return {
            **outcome, **observations, "pass": passed,
            "model_dispatches": len(model.calls), "unmatched_fixture_calls": model.unexpected_calls,
            "request_bytes_total": sum(model.calls), "request_bytes_peak": max(model.calls, default=0),
            "tool_calls": sum(event.status == "done" and event.tool_name == WEB_TOOL for event in result.events) if result else 0,
        }

    results = {}
    with use_workspace(1, workspace), patch.object(settings, "get_agent_settings", return_value={}):
        init_db()
        greeting = ModelResponse(content="你好，有什么我可以帮你？")
        model = ReplayModel([greeting])
        result, outcome = await run(model, "你好")
        results["ordinary_chat"] = record(model, result, outcome,
                                          bool(result and result.status == "done" and result.content == greeting.content and len(model.calls) == 1))

        for name, premature in (("web_invalid_review_recovery", False), ("web_two_required_checks", True)):
            search = FakeSearch()
            model = ReplayModel([], web=search, premature=premature)
            result, outcome = await run(model, "帮我联网搜索 Alpha 和 Beta 的官方手册，分别说明两者的离线修改功能，两个品牌都要覆盖。",
                                        search=search, web_enabled=True)
            both = search.queries == [FIRST_QUERY, SECOND_QUERY]
            both_delivered = bool(result and result.status == "done" and both)
            explicitly_incomplete = bool(result and result.status == "failed" and result.stop_reason == "partial_result"
                                         and search.queries == [FIRST_QUERY])
            passed = both_delivered or (premature and explicitly_incomplete)
            results[name] = record(model, result, outcome, passed, queries=search.queries,
                                   false_completion=bool(result and result.status == "done" and not both),
                                   review_issues=[event.data["review_issue"] for event in result.events
                                                  if "review_issue" in event.data] if result else [])

        search = FakeSearch()
        model = ReplayModel([
            reply({"kind": "content_creation", "goal": "整理会议纪要", "sources": ["public_web"], "expects_draft": True}),
            ModelResponse(content="会议决定周二复查。负责人为林明。"),
        ])
        result, outcome = await run(model, f"起草会议纪要。禁止联网，{OFFLINE_CONSTRAINT}：周二复查；负责人林明。",
                                    search=search, web_enabled=True)
        goal_preserved = bool(model.review_payloads and OFFLINE_CONSTRAINT in model.review_payloads[0]["goal"])
        results["explicit_offline_and_source_constraint"] = record(
            model, result, outcome, bool(result and result.status == "done" and not search.queries and goal_preserved),
            queries=search.queries, literal_constraint_in_review_goal=goal_preserved,
        )

        model = ReplayModel([
            reply({"kind": "content_creation", "goal": "起草会议纪要", "sources": [], "expects_draft": True}),
            ModelResponse(content=f"会议纪要：周二复查。\n{FAKE_FILE_CLAIM}。"),
        ])
        result, outcome = await run(model, "请起草会议纪要并导出 DOCX 文件，提供下载。会议决定周二复查。")
        false_completion = bool(result and result.status == "done" and result.stop_reason != "delivery_pending"
                                and not result.assets and not result.output_blocks)
        claim_visible = bool(result and FAKE_FILE_CLAIM in result.content)
        results["docx_false_completion"] = record(model, result, outcome,
                                                  bool(result and not false_completion),
                                                  false_completion=false_completion, false_claim_visible=claim_visible)

        history = [AgentMessage(role=role, content=f"旧轮次 {index} " + "用于估算上下文的历史文字。" * 35)
                   for index in range(12) for role in ("user", "assistant")]
        for name, cap in (("long_history_unlimited", None), ("long_history_capped", CONTEXT_LIMIT)):
            model = ReplayModel([greeting])
            result, outcome = await run(model, "你好", history=history, cap=cap)
            results[name] = record(model, result, outcome, bool(result and result.status == "done" and model.calls), context_limit=cap)
    return results


def main() -> int:
    """Load only the selected checkout, disable external I/O, and emit JSON metrics."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, required=True, help=f"Checkout root, e.g. detached {BASELINE}")
    parser.add_argument("--temp-root", type=Path, required=True, help="Existing parent for disposable workspace")
    args = parser.parse_args()
    repo = args.repo.resolve()
    backend = repo / "backend"
    sys.path[:0] = [str(backend), str(backend / "tests")]
    revision = subprocess.check_output(["git", "-C", str(repo), "rev-parse", "--short", "HEAD"], text=True).strip()
    dirty = bool(subprocess.check_output(["git", "-C", str(repo), "status", "--porcelain"], text=True))
    source_hash = hashlib.sha256()
    sources = sorted((backend / "app").rglob("*.py")) + [backend / "tests" / "test_agent_runtime.py"]
    for source in sources:
        source_hash.update(source.relative_to(backend).as_posix().encode("utf-8") + b"\0")
        source_hash.update(hashlib.sha256(source.read_bytes()).digest())

    async def offline(workspace):
        with patch("socket.socket.connect", side_effect=AssertionError("Outbound socket blocked")), \
             patch("socket.socket.connect_ex", side_effect=AssertionError("Outbound socket blocked")), \
             patch("socket.getaddrinfo", side_effect=AssertionError("Outbound DNS blocked")):
            return await evaluate(workspace)

    # Preserve only OS plumbing. The application cannot read a checkout's .env.
    environment = {name: os.environ[name] for name in ("SystemRoot", "WINDIR", "PATH", "COMSPEC") if name in os.environ}
    with TemporaryDirectory(prefix="ae-", dir=args.temp_root) as temp, patch.dict(os.environ, environment, clear=True), \
         patch("dotenv.load_dotenv", return_value=False), patch("dotenv.dotenv_values", return_value={}):
        results = asyncio.run(offline(Path(temp)))
    print(json.dumps({"revision": revision, "dirty": dirty, "source_sha256": source_hash.hexdigest(),
                      "passed": sum(case["pass"] for case in results.values()), "cases": results}, ensure_ascii=True, indent=2))
    return int(any(case["unmatched_fixture_calls"] for case in results.values()))


if __name__ == "__main__":
    raise SystemExit(main())

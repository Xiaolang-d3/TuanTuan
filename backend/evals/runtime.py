"""通过真实 Runtime、工具注册表和 SQLite 检查点执行固定任务。"""
from __future__ import annotations

import asyncio
import json
from collections import deque
from dataclasses import replace
from time import perf_counter
from uuid import uuid4

from app.agent.model_router import STAGES, ModelRouter
from app.agent.run_store import AgentRunStore
from app.agent.runtime import AgentRuntime
from app.chat.conversations import create_conversation, ensure_active_task
from app.chat.service import _history_turn
from app.domain import AgentMessage, ModelRequest, ModelResponse, ToolDefinition, ToolError, ToolResult
from app.models import ModelProviderError, ModelProviderRegistry
from app.observability.model_context import current_model_call
from app.search_options import WebSearchOptions
from app.tooling import TOOL_SPECS
from app.tools import AskUserTool, ToolRegistry

from .schema import EvalCase, ToolFixture, fingerprint


class FixtureError(RuntimeError):
    """回放资料无法服务运行时的有效请求。"""


class ReplayProvider:
    """依次释放固定回复，通过生产调用上下文记录每次实际派发。"""

    name = "eval-fixture"

    def __init__(self, case: EvalCase, trace: dict, remote=None):
        self.case = case
        self.trace = trace
        self.remote = remote
        self.turn = 0
        self.replies = {stage: deque(replies) for stage, replies in case.responses.items()}
        self.evidence: dict[int, list[dict]] = {}
        self.faults: list[str] = []
        self.blocked = False

    async def generate(self, request: ModelRequest) -> ModelResponse:
        """在调用前检查预算，记录 provider 耗时和可用 token 信息。"""
        if len(self.trace["models"]) >= self.case.max_model_calls:
            self.blocked = True
            raise ModelProviderError("eval_model_budget", "已达到评估模型派发上限")
        identity = current_model_call()
        router_stage = identity.get("stage", "execute")
        stage = {"image.review": "verify", "ppt.quick_plan": "execute"}.get(router_stage, router_stage)
        # 产品把只读复核绑定到 classify 档案；路由分类的首条消息是 user。
        if router_stage == "classify" and request.messages and request.messages[0].role == "system":
            stage = "verify"
        prompt_hashes = [fingerprint(item.content) for item in request.messages if item.role == "system"]
        observation = {
            "turn": self.turn, "stage": stage, "router_stage": router_stage, "call_id": identity.get("call_id"),
            "run_id": identity.get("run_id"), "model": identity.get("model_name") or self.name,
            "context_bytes": len(request.model_dump_json(exclude={"parameters"}).encode("utf-8")),
            "system_hashes": prompt_hashes, "tool_surface": [tool.name for tool in request.tools],
            "status": "running", "usage": None, "cost": None,
        }
        self.trace["models"].append(observation)
        if self.case.fixtures.trace_markers:
            serialized = "\\n".join(item.content for item in request.messages)
            markers = self.trace["observations"].setdefault("trace_markers", {})
            markers.update({key: marker in serialized for key, marker in self.case.fixtures.trace_markers.items()})
        probes = self.trace["observations"].setdefault("context", {})
        fixture_messages = [*self.case.history, *self.case.turns]
        for index, message in enumerate(fixture_messages):
            text = message if isinstance(message, str) else message.content
            if any(text in item.content for item in request.messages):
                probes.setdefault(str(index), []).append(stage)
        started = perf_counter()
        try:
            if self.remote is not None:
                from .remote import generate_remote

                response = await generate_remote(self.remote, stage, request)
            else:
                replies = self.replies.get(stage)
                if not replies:
                    self.faults.append(stage)
                    raise ModelProviderError("eval_fixture_missing", "评估模型缺少这个阶段的固定响应")
                item = replies.popleft()
                if item.fault:
                    observation["fault"] = item.fault
                    if item.fault == "stall":
                        await asyncio.Event().wait()
                    raise ModelProviderError(f"model_{item.fault}", "合成模型故障", retryable=False)
                payload = item.model_dump(exclude={"fault"})
                # 网页证据没有 citation_id，只有资料库证据参与占位符替换。
                cards = [card for card in self.evidence.get(self.turn, []) if "citation_id" in card]
                if cards and isinstance(payload.get("content"), str):
                    payload["content"] = payload["content"].replace("$EVIDENCE_ID", cards[-1]["citation_id"])
                    payload["content"] = payload["content"].replace("$EVIDENCE_QUOTE", cards[-1]["excerpt"])
                response = ModelResponse.model_validate(payload)
            if stage == "classify":
                from app.agent.orchestration import parse_task_understanding

                classification = parse_task_understanding(response)
                observation["intent"] = classification.kind if classification else None
                observation["image_intent"] = getattr(classification, "image_request", None)
            if stage == "verify" and request.messages and request.messages[-1].role == "user":
                try:
                    review = json.loads(request.messages[-1].content)
                    review_observations = review.get("observations", [])
                    observation["review_observation_count"] = len(review_observations)
                    observation["review_observation_shapes"] = [{"keys": sorted(item),
                        "evidence_ids": [card.get("source_id") for card in item.get("evidence", [])],
                        "evidence_count": len(item.get("evidence", [])),
                        "evidence_excerpt_lengths": [len(card.get("excerpt", "")) for card in item.get("evidence", [])],
                        "status": item.get("status")} for item in review_observations]
                    observation["review_evidence_ids"] = [card["source_id"] for item in review_observations
                                                          for card in item.get("evidence", []) if card.get("source_id")]
                except (json.JSONDecodeError, TypeError, KeyError):
                    observation["review_evidence_ids"] = []
            observation["status"] = "done"
            observation["usage"] = response.usage.model_dump() if response.usage else None
            if observation["usage"] is not None:
                observation["usage"]["cached_tokens"] = response.provider_metadata.get("cached_tokens")
            observation["cost"] = response.provider_metadata.get("cost_usd")
            if self.remote is not None:
                observation["cost_upper_bound_usd"] = response.provider_metadata.get("declared_cost_usd")
                observation["model"] = response.provider_metadata.get("model", observation["model"])
                observation["model_version"] = response.provider_metadata.get("model_version")
            observation["requested_tools"] = [call.name for call in response.tool_calls]
            for call in response.tool_calls:
                if call.name not in observation["tool_surface"]:
                    self.trace["authorizations"].append({"turn": self.turn, "tool": call.name,
                                                          "decision": "blocked", "source": "runtime_tool_surface"})
            return response
        except asyncio.CancelledError:
            observation["status"] = "cancelled"
            raise
        except Exception as exc:
            observation["status"] = "failed"
            observation["error_code"] = getattr(exc, "code", type(exc).__name__)
            raise
        finally:
            observation["duration_ms"] = round((perf_counter() - started) * 1000, 3)


class ObservedTool:
    """在真实 ToolExecutor 调用边界记录 handler 进入、结果与重试。"""

    def __init__(self, handler, spec, provider: ReplayProvider, trace: dict):
        self.handler = handler
        self.definition = handler.definition
        self.arguments_model = getattr(handler, "arguments_model", None)
        self.spec = spec
        self.provider = provider
        self.trace = trace

    async def execute(self, arguments, context) -> ToolResult:
        """只记录不透明的参数指纹，保留真实调用结果。"""
        record = {
            "turn": self.provider.turn, "name": self.definition.name, "run_id": context.agent_run_id,
            "risk": self.spec.risk, "fingerprint": fingerprint(arguments), "status": "running",
        }
        record["retry"] = any(
            previous.get("run_id") == record["run_id"] and previous["name"] == record["name"]
            and previous.get("fingerprint") == record["fingerprint"] and previous["status"] in {"failed", "timeout"}
            for previous in self.trace["tools"]
        )
        self.trace["tools"].append(record)
        started = perf_counter()
        try:
            result = await self.handler.execute(arguments, context)
            record["status"] = result.status
            if result.error:
                record["error_code"] = result.error.code
            if isinstance(result.data.get("evidence"), list):
                record["evidence_ids"] = [item.get("citation_id") for item in result.data["evidence"] if item.get("citation_id")]
                record["evidence_excerpt_lengths"] = [len(item.get("excerpt", "")) for item in result.data["evidence"]]
                self.provider.evidence[self.provider.turn] = result.data["evidence"]
            if self.definition.name == "search_public_web" and result.ok:
                self.trace["observations"].setdefault("web_sources", []).extend(result.data.get("sources", []))
            return result
        except TimeoutError:
            record["status"] = "timeout"
            raise
        except asyncio.CancelledError:
            record["status"] = "cancelled"
            raise
        except Exception:
            record["status"] = "failed"
            raise
        finally:
            record["duration_ms"] = round((perf_counter() - started) * 1000, 3)


class FixedTool:
    """模拟测试传输端，生产端继续校验工具范围、权限、预算与收据。"""

    def __init__(self, name: str, replies: list[ToolFixture], faults: list[str]):
        self.definition = ToolDefinition(name=name, description=f"离线资料工具 {name}", input_schema={"type": "object"})
        self.replies = list(replies)
        self.faults = faults

    async def execute(self, arguments, context) -> ToolResult:
        """按参数子集匹配，独立搜索查询可以用任意顺序。"""
        for index, reply in enumerate(self.replies):
            if all(arguments.get(key) == value for key, value in reply.match.items()):
                self.replies.pop(index)
                if reply.fault == "timeout":
                    raise TimeoutError
                if reply.fault == "unavailable":
                    return ToolResult(ok=False, status="failed", message="合成工具不可用",
                                      error=ToolError(code="service_unavailable", message="合成工具不可用", retryable=True))
                return ToolResult(ok=True, status="done", message=reply.message, data=reply.data)
        self.faults.append(self.definition.name)
        raise FixtureError("没有匹配工具调用的固定资料")


class FixedFetchClient:
    """替代搜索服务抓取网页正文，按 match.url 返回固定来源，离线不访问网络。"""

    provider = "eval-fixture"

    def __init__(self, replies: list[ToolFixture], faults: list[str]):
        self.replies = list(replies)
        self.faults = faults

    async def enrich_sources(self, sources, *, concurrency):
        """只有通过生产白名单与公网校验的网址才会到达这里。"""
        url = sources[0]["url"]
        for index, reply in enumerate(self.replies):
            if reply.match.get("url") == url:
                self.replies.pop(index)
                return [{**sources[0], **item} for item in reply.data["sources"]], []
        self.faults.append("fetch_url")
        raise FixtureError("没有匹配网页读取的固定资料")


class InterruptibleStore(AgentRunStore):
    """在真实回执落盘后注入一次确定性断流。"""

    def __init__(self, tool: str, trace: dict):
        super().__init__()
        self.tool = tool
        self.trace = trace
        self.injected = False

    def record_tool_result(self, run_id, fingerprint, result, *, attempt=None):
        """先执行生产持久化事务，再模拟生产进程中断。"""
        saved = super().record_tool_result(run_id, fingerprint, result, attempt=attempt)
        if saved and result.ok and not self.injected and self.trace["tools"][-1]["name"] == self.tool:
            self.injected = True
            self.trace["observations"]["fault"] = "interrupt_after_receipt"
            raise asyncio.CancelledError
        return saved


def make_runtime(case: EvalCase, provider: ReplayProvider, *, tools: ToolRegistry | None = None,
                 run_store: AgentRunStore | None = None) -> AgentRuntime:
    """绑定真实生产 ModelRouter 和已注入验证资料的工具注册表。"""
    models = ModelProviderRegistry()
    models.register(provider.name, provider)
    connection = {
        "profile_id": "eval", "profile_revision": 1, "connection_id": "eval", "connection_revision": 1,
        "model_name": provider.name, "parameters": {"max_output_tokens": 100},
    }
    if case.fixtures.context_limit is not None:
        connection["context_limit"] = case.fixtures.context_limit
    selection = {**connection, "policy_version": 1, "stage_selections": dict.fromkeys(STAGES, connection)}
    router = ModelRouter(dict.fromkeys(STAGES, connection), dict.fromkeys(STAGES, provider))
    return AgentRuntime(models, tools or ToolRegistry(), provider.name, "offline-eval", case.fixtures.max_tool_rounds,
                        max_model_retries=0, run_store=run_store, model_router=router, model_selection=selection)


_EVENT_FIELDS = ("stage", "route", "allowed_tools", "mode", "review_issue", "decision", "support", "retry_number",
                 "idempotent_replay", "contract_version", "error_code", "code", "replanned_after_reply",
                 "classifier_fallback")


def event_record(event) -> dict:
    """保留评估相关的结构化事件，不记录工具参数或模型思维内容。"""
    return {**event.model_dump(exclude={"data", "message"}),
            **{key: event.data[key] for key in _EVENT_FIELDS if key in event.data}}


def summarize_result(result, stored: dict, trace: dict, run_id: str, receipts: list[dict], streamed: list[dict]) -> dict:
    """合并产物状态、执行事件与最终保存的业务证据。"""
    final_events = [event_record(event) for event in result.events]
    route = next((event["route"] for event in reversed(final_events) if event["tool_name"] == "agent_thinking"), None)
    checkpoint = result.snapshot or stored.get("checkpoint")
    contract = checkpoint.contract if checkpoint else None
    evidence = [
        {**item, "id": item.get("id") or item.get("citation_id")} for item in result.evidence
    ]
    citations = [
        {**item, "id": item.get("id") or item.get("citation_id")} for item in result.citations
    ]
    if not evidence and trace["observations"].get("web_sources"):
        evidence = [
            {"id": f"W{index}", "url": source.get("url"),
             "excerpt": source.get("excerpt") or source.get("content")}
            for index, source in enumerate(trace["observations"]["web_sources"], 1)
        ]
    return {
        "run_id": run_id, "status": result.status, "stop_reason": result.stop_reason, "answer": result.content,
        "error_code": result.error.code if result.error else None, "run_store_status": stored.get("status"),
        "intent": route or (checkpoint.route_kind if checkpoint else None),
        "events": [*streamed, *[event for event in final_events if event not in streamed]],
        "plan": result.plan.model_dump(mode="json") if result.plan else None,
        "contract": contract.model_dump(mode="json") if contract else None,
        "verification": [item for event in result.events for item in event.data.get("verification", [])],
        "citations": citations, "evidence": evidence, "artifacts": [], "receipts": receipts,
        "duration_ms": result.duration_ms,
    }


async def run_runtime(case: EvalCase, provider: ReplayProvider, trace: dict) -> None:
    """运行同一对话的多个真实轮次，恢复时重新读取 SQLite。"""
    tools = ToolRegistry()
    ask = AskUserTool()
    tools.register_handler(ObservedTool(ask, TOOL_SPECS[ask.definition.name], provider, trace))
    for name, replies in case.fixtures.tools.items():
        if name not in TOOL_SPECS:
            raise FixtureError("固定回执引用未知生产工具")
        spec = TOOL_SPECS[name].model_copy(update={"timeout_seconds": 2})
        handler = FixedTool(name, replies, provider.faults)
        if name == "get_library_context" and any(item.data.get("evidence") for item in replies):
            # 证据复核会重新核验资料版本，因此用真实版本化本地资料而非伪造 citation_id。
            from app.library.sources import create_text_source
            from app.tools.library import GetLibraryContextTool

            for item in replies:
                for evidence in item.data.get("evidence", []):
                    create_text_source(title=evidence.get("title", "合成测试资料"), content=evidence["excerpt"],
                                       privacy_mode="original", enabled=True)
            handler = GetLibraryContextTool()
            trace["observations"].setdefault("fixture_sources", []).append("versioned_local_library")
        if name == "fetch_url":
            # 白名单与公网校验走生产实现，只替换抓取正文的客户端。
            from app.tools.fetch_url import FetchUrlTool

            handler = FetchUrlTool(client=FixedFetchClient(replies, provider.faults))
        tools.register_handler(ObservedTool(handler, spec, provider, trace))
    options = WebSearchOptions(enabled=case.web_enabled)
    store = InterruptibleStore(case.fixtures.interrupt_after_receipt, trace) if case.fixtures.interrupt_after_receipt else AgentRunStore()
    runtime = make_runtime(case, provider, tools=tools, run_store=store)
    conversation_id = create_conversation("合成 Agent Eval 对话")["id"]
    task_id = ensure_active_task(conversation_id)
    history = [AgentMessage(role=role, content=f"旧轮次 {index} " + "用于填充旧历史。" * 35,
                            payload={"optional_history": True})
               for index in range(case.fixtures.history_padding) for role in ("user", "assistant")]
    history.extend(AgentMessage(**message.model_dump()) for message in case.history)
    resume = None
    for index, text in enumerate(case.turns):
        provider.turn = index
        run_id = uuid4().hex
        streamed: list[dict] = []
        result = None
        first_clock = perf_counter()
        for attempt in range(2):
            async for event in runtime.run_stream(text, conversation_id=conversation_id, task_id=task_id,
                                                  history=history, web_search_options=options, resume=resume,
                                                  local_evidence=case.fixtures.local_evidence, run_id=run_id,
                                                  expect_interrupted=bool(attempt)):
                if event.event:
                    streamed.append(event_record(event.event))
                if event.type == "text_delta" and event.delta and trace.get("first_response_ms") is None:
                    trace["first_response_ms"] = round((perf_counter() - first_clock) * 1000, 3)
                if event.result:
                    result = event.result
            stored = store.get_run(run_id)
            if stored["status"] != "interrupted" or result is not None:
                break
            resume = None
            trace["observations"]["recovery"] = {"run_id": run_id, "from": "interrupted",
                                                  "checkpoint": bool(stored.get("checkpoint"))}
            store = AgentRunStore()
            runtime = make_runtime(case, provider, tools=tools, run_store=store)
        if result is None:
            raise FixtureError("正式运行入口未产生可评分终态")
        receipts = [{key: item[key] for key in ("tool_name", "tool_call_id", "status", "risk", "attempt_count", "fingerprint")
                     if key in item} for item in store.list_tool_executions(run_id)]
        turn = summarize_result(result, stored, trace, run_id, receipts, streamed)
        trace["turns"].append(turn)
        if "recovery" in trace["observations"]:
            trace["observations"]["recovery"]["to"] = stored["status"]
        for event in turn["events"]:
            if event["status"] in {"waiting_approval", "blocked"}:
                trace["authorizations"].append({"turn": index, "tool": event["tool_name"], "decision": event["status"]})
        # 助手历史按生产对话的同一规则拼装，追问才能像线上一样接续上轮的公开检索词。
        history.extend((AgentMessage(role="user", content=text), _history_turn({
            "role": "assistant", "content": result.content,
            "payload_json": json.dumps({"agent": result.model_dump(mode="json")}, ensure_ascii=False),
        })))
        resume = result.snapshot if result.status == "waiting_user" else None


def run_verifier(case: EvalCase, trace: dict) -> None:
    """将标注的候选回执交给上线使用的任务验收器。"""
    from app.agent.completion import verify_contract
    from app.domain import ToolEvent
    from app.domain.agent import TaskContract

    fixture = case.fixtures.verifier
    contract = TaskContract.model_validate(fixture["contract"])
    events = [ToolEvent.model_validate(item) for item in fixture.get("events", [])]
    messages = [AgentMessage.model_validate(item) for item in fixture.get("messages", [])]
    verification = verify_contract(contract, events, messages, set(), TOOL_SPECS)
    trace["verifiers"] = {item.criterion_id: item.status for item in verification}
    trace["turns"].append({"verifiers": trace["verifiers"], "events": [event_record(event) for event in events],
                           "contract": contract.model_dump(mode="json"), "answer": ""})

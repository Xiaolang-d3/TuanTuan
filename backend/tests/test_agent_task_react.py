"""Exercise the read-only loop with versioned sources and deterministic model replies."""
from __future__ import annotations

import asyncio
import json

import pytest

from app.agent.memory.service import add_memory_rule
from app.attachments.service import create_attachment, parse_attachment
from app.db import init_db
from app.domain import AgentRunSnapshot, ModelResponse, ToolCall
from app.library.source_versions import source_state
from app.tools.read_library_source import ReadLibrarySourceTool
from app.workspace import use_workspace
from test_agent_runtime import FINAL_EVIDENCE_VERIFIED, CountingTool, ScriptedModel, runtime_for
from test_long_documents import identity, versioned_fixture


FIRST = "验收期限为周五下午四点。"
SECOND = "签收人是项目负责人。"
GAP = "还需找到签收人的说明"
GOAL = "根据材料核对验收期限和签收人，不用联网。"


def planned(tool_name="read_library_source", *, second=True):
    steps = [{"id": "deadline", "tool_name": tool_name, "title": "核对验收期限", "expected_result": "找到期限原文"}]
    if second:
        steps.append({"id": "owner", "tool_name": tool_name, "title": "核对签收人", "depends_on": ["deadline"]})
    return ModelResponse(content=json.dumps({"steps": steps, "success_criteria": ["找到验收期限", "确认签收人"]}, ensure_ascii=False))


def supported(review_payload, phrase, criterion):
    observations = review_payload["observations"]
    observation = observations[0] if criterion == 1 else observations[-1]
    card = next(card for card in observation["evidence"] if phrase in card["excerpt"])
    return {"criterion": criterion, "source_id": card["source_id"], "quote": phrase}


class ReadAndCheckModel(ScriptedModel):
    def __init__(self, target, mode):
        super().__init__([])
        self.target = target
        self.mode = mode
        self.first_read = {**target, "max_blocks": 1}
        self.citations = []
        self.checks = 0

    async def generate(self, request):
        self.requests.append(request)
        if request.tools:
            return ModelResponse(tool_calls=[
                ToolCall(id="deadline-call", name="read_library_source", arguments=self.first_read),
                ToolCall(id="premature", name="read_library_source", arguments=self.target),
            ])
        if request.messages[0].content.startswith("独立核对最终回答"):
            return FINAL_EVIDENCE_VERIFIED
        if request.messages[-1].content.startswith("为下面的工作任务"):
            return planned(second=self.mode != "replan")
        if len(request.messages) == 1 and request.tool_choice == "none" and len(self.requests) == 1:
            return ModelResponse(content='{"kind":"library_search","sources":["private_library"]}'
                                 if self.target["source_kind"] == "library" else '{"kind":"conversation","sources":[]}')
        if request.messages[0].content.startswith("对照用户目标和编号完成条件"):
            self.checks += 1
            payload = json.loads(request.messages[-1].content)
            first = supported(payload, FIRST, 1)
            last = payload["observations"][-1]
            self.citations = [first["source_id"]]
            if len(payload["observations"]) > 1:
                second = supported(payload, SECOND, 2)
                self.citations.append(second["source_id"])
                return ModelResponse(content=json.dumps({"action": "deliver", "support": [first, second]}))
            if self.mode == "conflict":
                decision = {"action": "partial", "gap": "材料对签收人的说法冲突", "support": [first]}
            elif self.mode == "incomplete":
                decision = {"action": "deliver", "support": [first]}
            elif self.mode == "unauthorized":
                decision = {"action": "replan", "tool": "search_public_web", "arguments": {"query": SECOND},
                            "gap": GAP, "support": [first]}
            else:
                decision = {"action": "replan" if self.mode == "replan" else "continue", "step_id": "owner",
                            "title": "继续读签收条款", "tool": "read_library_source", "gap": GAP,
                            "arguments": self.first_read if self.mode == "duplicate" else {**self.first_read, "cursor": last["next_cursor"]},
                            "support": [first]}
            return ModelResponse(content=json.dumps(decision, ensure_ascii=False))
        content = "期限为周五下午四点。" + f"[[cite:{self.citations[0]}]]"
        if len(self.citations) == 2 and self.mode != "omit_citation":
            content += "签收人为项目负责人。" + f"[[cite:{self.citations[1]}]]"
        return ModelResponse(content=content)


@pytest.mark.parametrize("mode", ["continue", "replan", "conflict", "incomplete", "duplicate", "omit_citation", "unauthorized"])
def test_attachment_result_drives_pagination_and_delivery(tmp_path, mode):
    with use_workspace(1, tmp_path):
        init_db()
        text = f"{FIRST}\n\n{'背景资料。' * 185}\n\n{SECOND}"
        attachment = create_attachment(1, "document", "验收.txt", text.encode())
        parse_attachment(attachment["id"])
        target = {"source_kind": "attachment", "attachment_id": attachment["id"],
                  "source_revision": source_state("attachment", attachment["id"])["source_revision"]}
        model = ReadAndCheckModel(target, mode)
        web = CountingTool("search_public_web")
        result = asyncio.run(runtime_for(model, ReadLibrarySourceTool(), web).run(
            GOAL, conversation_id=1, document_targets=[target],
        ))
        assert web.calls == 0
    events = [event for event in result.events if event.tool_name == "task_evidence_check"]
    calls = [event for event in result.events if event.tool_name == "read_library_source"]
    assert all(event.tool_call_id != "premature" for event in calls)
    assert calls[0].data["step_id"] == "deadline"
    assert result.content and "周五下午四点" in result.content
    if mode in {"continue", "replan", "omit_citation"}:
        assert [event.data["decision"] for event in events] == ["replan" if mode == "replan" else "continue", "deliver"]
        assert len(calls) == 2 and calls[1].data["step_id"] == events[0].data["step_id"]
        assert len(model.citations) == 2 and all(citation in result.content for citation in model.citations)
    else:
        assert [event.data["decision"] for event in events] == ["partial"] and len(calls) == 1
    assert result.status == ("done" if mode in {"continue", "replan"} else "failed")
    if result.status == "failed":
        assert result.stop_reason == "partial_result" and "仍待核实" in result.content


def test_project_library_task_uses_the_authorized_page_cursor(tmp_path):
    from app.api.projects import ItemCreate, ProjectConversationCreate, ProjectCreate, create_project, create_project_conversation, link_item
    from app.workspace import resolve_db_path

    with use_workspace(1, tmp_path):
        init_db()
        text = f"{FIRST}\n\n{'背景资料。' * 185}\n\n{SECOND}"
        source = versioned_fixture(resolve_db_path(None), text)
        target = identity(source)
        project = create_project(ProjectCreate(name="验收项目"))
        link_item(project.id, ItemCreate(kind="library", source_id=str(source["id"])))
        conversation = create_project_conversation(project.id, ProjectConversationCreate(source_ids=[source["id"]]))
        model = ReadAndCheckModel(target, "continue")
        result = asyncio.run(runtime_for(model, ReadLibrarySourceTool()).run(
            f"根据我的知识库回答。{GOAL}", conversation_id=conversation["id"],
        ))
    assert result.status == "done"
    assert "周五下午四点" in result.content and "项目负责人" in result.content
    checks = [json.loads(request.messages[-1].content)["observations"] for request in model.requests
              if request.messages[0].content.startswith("对照用户目标和编号完成条件")]
    first, second = checks[-1]
    assert first["has_more"] is True and first["extraction_complete"] is True
    assert first["next_cursor"] and first["next_cursor"] == second["arguments"]["cursor"]
    assert model.citations[0] != model.citations[1]
    assert second["has_more"] is False and second["next_cursor"] is None


@pytest.mark.parametrize("interruption", ["observation", "decision"])
def test_library_checkpoint_carries_evidence_and_avoids_repeating_completed_reads(tmp_path, monkeypatch, interruption):
    with use_workspace(1, tmp_path):
        init_db()
        from app.workspace import resolve_db_path
        text = f"{FIRST}\n\n{'背景资料。' * 185}\n\n{SECOND}"
        source = versioned_fixture(resolve_db_path(None), text)
        target = identity(source)
        model = ReadAndCheckModel(target, "continue")
        reader = ReadLibrarySourceTool()
        runtime = runtime_for(model, reader)
        snapshots = []

        class Interrupted(Exception):
            pass

        def capture(ctx, *, rounds_used):
            if not ctx.events:
                return
            event = ctx.events[-1]
            should_stop = (event.tool_name == "read_library_source" and event.status == "done"
                           if interruption == "observation" else event.data.get("decision") == "continue")
            if should_stop:
                snapshots.append(runtime._build_snapshot(ctx, rounds_used=rounds_used).model_dump_json())
                raise Interrupted

        monkeypatch.setattr(runtime, "_checkpoint_run", capture)
        goal = f"根据我的知识库回答。{GOAL}"
        if interruption == "observation":
            with pytest.raises(Interrupted):
                asyncio.run(runtime.run(goal))
        else:
            asyncio.run(runtime.run(goal))
        snapshot = AgentRunSnapshot.model_validate_json(snapshots[0])
        resumed = ReadAndCheckModel(target, "continue")
        result = asyncio.run(runtime_for(resumed, reader).run(goal, resume=snapshot))
    assert result.status == "done" and resumed.checks == (2 if interruption == "observation" else 1)
    assert [event.data["step_id"] for event in result.events if event.tool_name == "read_library_source"] == ["deadline", "owner"]


@pytest.mark.parametrize("old_decision", ["continue", "deliver"])
def test_checkpoint_rechecks_revoked_source_and_delivers_remaining_evidence(tmp_path, old_decision):
    from app.domain import AgentMessage, AgentPlan, AgentPlanStep, ExecutionBudgetState, ToolEvent
    from app.library.evidence import target_evidence
    from app.library.sources import update_source
    from app.documents.blocks import DocumentTarget
    from app.workspace import resolve_db_path

    with use_workspace(1, tmp_path):
        init_db()
        retained = versioned_fixture(resolve_db_path(None), FIRST)
        revoked = versioned_fixture(resolve_db_path(None), SECOND)
        targets = [identity(source) for source in (retained, revoked)]
        cards = [target_evidence(DocumentTarget(**target))[0] for target in targets]
        keep_id, revoked_id = [card["citation_id"] for card in cards]
        step = AgentPlanStep(id="read", tool_name="read_library_source", title="核对资料", status="done", risk="read_only")
        plan = AgentPlan(goal=GOAL, route="library_search", steps=[step], review_task_evidence=True,
                         success_criteria=["找到验收期限", "确认签收人"])
        messages = [AgentMessage(role="user", content=GOAL)]
        events = []
        for index, card in enumerate(cards):
            payload = {"tool_name": step.tool_name, "status": "done", "task_observation": True,
                       "step_id": step.id, "fingerprint": f"fingerprint-{index}", "evidence": [card],
                       "observed_arguments": {"source_id": card["source_id"]}}
            messages.append(AgentMessage(role="tool", tool_call_id=f"read-{index}", content=card["excerpt"], payload=payload))
            events.append(ToolEvent(round=index + 1, tool_call_id=f"read-{index}", tool_name=step.tool_name,
                                    status="done", message=card["excerpt"], data=payload))
        gap = f"旧核对信息：{SECOND}"
        events.append(ToolEvent(round=3, tool_call_id="task-check-read-1", tool_name="task_evidence_check",
                                status="done", message=gap, data={"decision": old_decision, "gap": gap,
                                    "has_evidence": True, "support": {1: [keep_id], 2: [revoked_id]},
                                    "next_call": {"id": "old-follow-up", "name": step.tool_name,
                                                  "arguments": targets[1]} if old_decision == "continue" else None}))
        if old_decision == "deliver":
            messages.append(AgentMessage(role="system", content=f"按以下核对结果整理交付。{gap}"))
        snapshot = AgentRunSnapshot(resume_mode="checkpoint", route_kind="library_search", needs_plan=True,
            allowed_tools=[step.tool_name], completed_tools=[step.tool_name], required_tools=[step.tool_name],
            plan=plan, messages=messages, task_review_events=events, rounds_used=2,
            execution_budget=ExecutionBudgetState(finalization_reason="task_evidence_ready" if old_decision == "deliver" else ""))
        update_source(revoked["id"], enabled=False)
        model = ScriptedModel([
            ModelResponse(content=json.dumps({"action": "partial", "gap": "签收人没有可核对资料",
                "support": [{"criterion": 1, "source_id": keep_id, "quote": FIRST}]})),
            ModelResponse(content=f"{FIRST} [[cite:{keep_id}]]"), FINAL_EVIDENCE_VERIFIED,
        ])
        result = asyncio.run(runtime_for(model, ReadLibrarySourceTool()).run(GOAL, resume=snapshot))
    assert result.status == "failed" and result.stop_reason == "partial_result"
    assert FIRST in result.content and "仍待核实" in result.content
    assert result.evidence == [cards[0]]
    assert len(model.requests) == 3
    review = json.loads(model.requests[0].messages[-1].content)
    assert review["previously_supported"] == {}
    assert [event.data["decision"] for event in result.events if event.tool_name == "task_evidence_check"] == ["partial"]
    assert [event.tool_call_id for event in result.events if event.tool_name == step.tool_name] == ["read-0", "read-1"]
    for output in [result.model_dump_json(), *(request.model_dump_json() for request in model.requests)]:
        assert SECOND not in output and revoked_id not in output


def test_saved_preference_reaches_planning_and_explicit_request_has_priority(tmp_path):
    with use_workspace(1, tmp_path):
        init_db()
        add_memory_rule("验收核对默认按部门汇总。")
        model = ScriptedModel([ModelResponse(content='{"kind":"library_search","sources":["private_library"]}'),
                               planned(), ModelResponse(content="没有工具调用"), ModelResponse(content="没有工具调用")])
        request = "这次按负责人汇总，根据我的知识库核对验收，不用联网。"
        asyncio.run(runtime_for(model, ReadLibrarySourceTool()).run(request))
    messages = next(request.messages for request in model.requests if request.messages[-1].content.startswith("为下面的工作任务"))
    assert messages[0].role == "system" and "默认按部门汇总" in messages[0].content
    assert request in messages[-1].content


def test_planned_library_search_query_skips_first_round_model_dispatch(tmp_path):
    class LibrarySearchStubTool(CountingTool):
        def __init__(self, card):
            super().__init__("search_library")
            self.queries = []
            self.card = card

        async def execute(self, arguments, context):
            from app.domain import ToolResult
            self.calls += 1
            self.queries.append(arguments["query"])
            return ToolResult(ok=True, status="done", message="检索成功", data={
                "evidence": [self.card],
                "excerpts": [{"id": 1, "source_id": self.card["source_id"], "title": "验收文档", "content": self.card["excerpt"]}],
                "facts": [],
            })

    with use_workspace(1, tmp_path):
        init_db()
        source = versioned_fixture(None, FIRST)
        target = identity(source)
        with __import__("app.db", fromlist=["connect"]).connect() as conn:
            row = conn.execute(
                "SELECT blocks_json FROM document_source_versions WHERE source_kind='library' AND source_key=? AND revision=?",
                (str(source["id"]), source["source_revision"]),
            ).fetchone()
        block_id = json.loads(row["blocks_json"])[0]["block_id"]
        from app.documents.blocks import DocumentTarget
        from app.library.evidence import evidence_for_target
        card = evidence_for_target(
            DocumentTarget(source_kind="library", source_id=source["id"], source_revision=target["source_revision"]),
            block_id,
        )
        plan = ModelResponse(content=json.dumps({
            "expected_output": "说明验收期限",
            "success_criteria": ["找到验收期限原文"],
            "steps": [{"tool_name": "search_library", "title": "检索验收期限", "search_query": "验收期限"}],
        }, ensure_ascii=False))
        review = ModelResponse(content=json.dumps({
            "action": "deliver",
            "support": [{"criterion": 1, "source_id": card["citation_id"], "quote": FIRST}],
        }, ensure_ascii=False))
        model = ScriptedModel([
            plan,
            review,
            ModelResponse(content=f"验收期限为周五下午四点。[[cite:{card['citation_id']}]]"),
            FINAL_EVIDENCE_VERIFIED,
        ])
        lib_tool = LibrarySearchStubTool(card)
        result = asyncio.run(runtime_for(model, lib_tool).run("根据我的知识库查找验收期限"))
    assert result.status == "done"
    assert lib_tool.queries == ["验收期限"]
    assert len(model.requests) == 4

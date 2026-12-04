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

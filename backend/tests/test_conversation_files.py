"""对话文件工作区：工具读写编辑、路径边界、运行时可见性及下载接口。"""
from __future__ import annotations

import asyncio

import pytest

from app import db
from app.agent.orchestration import WORKSPACE_TOOLS
from app.domain import ModelResponse, ToolCall
from app.tools import ToolContext, ToolRegistry
from app.tools.files import conversation_root, file_tools
from app.tools.limits import govern_tool_result
from test_agent_runtime import ScriptedModel, runtime_for


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "chat.db")
    db.init_db(db.DB_PATH)
    registry = ToolRegistry()
    for handler in file_tools():
        registry.register_handler(handler)

    def call(name, conversation_id=7, **arguments):
        context = ToolContext(platform_name="test", conversation_id=conversation_id)
        return asyncio.run(registry.get(name).execute(registry.validate_arguments(name, arguments), context))

    return call


def test_write_read_and_edit_round_trip(workspace):
    created = workspace("write_file", path="notes/plan.md", content="第一行\n第二行\n第三行\n")
    assert created.data == {"path": "notes/plan.md", "bytes": 30, "lines": 3, "overwritten": False}

    read = workspace("read_file", path="notes/plan.md", offset=2, limit=1)
    assert read.data["content"] == ["2\t第二行\n"]
    assert (read.data["total_lines"], read.data["next_offset"]) == (3, 3)

    edited = workspace("edit_file", path="notes/plan.md", old_text="第二行", new_text="第二行（已改）")
    assert edited.data["line"] == 2
    expected = "第一行\n第二行（已改）\n第三行\n"
    assert (conversation_root(7) / "notes/plan.md").read_text(encoding="utf-8") == expected
    assert workspace("list_files").data == {"files": [{"path": "notes/plan.md", "size": len(expected.encode())}], "total": 1}


def test_edit_requires_one_exact_match(workspace):
    workspace("write_file", path="a.txt", content="同一句\n同一句\n")
    with pytest.raises(ValueError, match="出现 2 次"):
        workspace("edit_file", path="a.txt", old_text="同一句", new_text="x")
    with pytest.raises(ValueError, match="没有找到"):
        workspace("edit_file", path="a.txt", old_text="不存在", new_text="x")


@pytest.mark.parametrize("path", ["../escape.txt", "/etc/passwd", "a\\b.txt", "C:/x.txt", "a/./b.txt"])
def test_paths_cannot_leave_the_conversation_workspace(workspace, path):
    with pytest.raises(ValueError):
        workspace("write_file", path=path, content="x")


def test_conversations_do_not_share_files(workspace):
    workspace("write_file", conversation_id=1, path="secret.txt", content="仅属于对话 1")
    with pytest.raises(ValueError, match="文件不存在"):
        workspace("read_file", conversation_id=2, path="secret.txt")


def test_missing_file_error_does_not_leak_host_path(workspace):
    with pytest.raises(ValueError) as error:
        workspace("read_file", path="none.txt")
    assert str(conversation_root(7)) not in str(error.value)


def test_long_files_page_by_size_and_survive_result_limits(workspace):
    workspace("write_file", path="big.txt", content="".join(f"第{i}行内容" * 20 + "\n" for i in range(1, 400)))
    first = workspace("read_file", path="big.txt", limit=2000)
    assert first.data["next_offset"] is not None
    # 分块内容必须在统一结果治理后保持完整，模型才能按 next_offset 续读。
    assert govern_tool_result(first) == first
    second = workspace("read_file", path="big.txt", offset=first.data["next_offset"], limit=2000)
    assert second.data["start_line"] == first.data["end_line"] + 1


def test_runtime_exposes_file_tools_outside_planned_lanes(workspace):
    model = ScriptedModel([
        ModelResponse(content='{"kind":"conversation","sources":[]}'),
        ModelResponse(tool_calls=[ToolCall(id="w1", name="write_file", arguments={"path": "out.md", "content": "v1"})]),
        ModelResponse(tool_calls=[ToolCall(id="w2", name="write_file", arguments={"path": "out.md", "content": "v1"})]),
        ModelResponse(tool_calls=[ToolCall(id="r1", name="read_file", arguments={"path": "out.md"})]),
        ModelResponse(content="已写入 out.md。"),
    ])
    runtime = runtime_for(model, *file_tools())

    result = asyncio.run(runtime.run("整理一份会议纪要并保存成文件", conversation_id=7))

    assert result.status == "done"
    assert WORKSPACE_TOOLS <= {tool.name for tool in model.requests[1].tools}
    # 相同参数的第二次写入仍要执行：文件状态可能已被其他调用改变，不能当作重复调用复用回执。
    writes = [event for event in result.events if event.tool_name == "write_file" and event.status == "done"]
    assert [event.data["overwritten"] for event in writes] == [False, True]
    assert (conversation_root(7) / "out.md").read_text(encoding="utf-8") == "v1"


@pytest.mark.parametrize(("message", "conversation_id"), [("整理会议纪要", None), ("你好", 7), ("谢谢！", 7)])
def test_runtime_hides_file_tools_without_a_conversation_or_for_small_talk(workspace, message, conversation_id):
    model = ScriptedModel([ModelResponse(content='{"kind":"conversation","sources":[]}'), ModelResponse(content="好的")])
    asyncio.run(runtime_for(model, *file_tools()).run(message, conversation_id=conversation_id))
    assert not WORKSPACE_TOOLS & {tool.name for request in model.requests for tool in request.tools}


def test_files_api_lists_downloads_and_cleans_up(tmp_path, monkeypatch):
    from app.main import app
    from app.tools import files
    from api_client import create_authenticated_client

    monkeypatch.setattr(db, "DB_PATH", tmp_path / "api.db")
    db.init_db()
    # 让请求与测试写入同一个工作区根目录。
    monkeypatch.setattr(files, "resolve_document_dir", lambda: tmp_path / "workspace")
    client = create_authenticated_client(app)
    cid = client.post("/conversations", json={"title": "文件"}).json()["id"]
    body = "# 总结\n".encode()
    files.conversation_files(cid).write("报告/总结.md", body)

    assert client.get(f"/conversations/{cid}/files").json() == [{"path": "报告/总结.md", "size": len(body)}]
    download = client.get(f"/conversations/{cid}/files/报告/总结.md")
    assert download.status_code == 200 and download.content == body
    assert "filename*=UTF-8''%E6%80%BB%E7%BB%93.md" in download.headers["content-disposition"]
    assert client.get(f"/conversations/{cid}/files/none.md").status_code == 404
    assert client.get(f"/conversations/{cid}/files/a%5Cb.md").status_code == 404

    assert client.delete(f"/conversations/{cid}").status_code == 200
    assert not files.conversation_root(cid).exists()

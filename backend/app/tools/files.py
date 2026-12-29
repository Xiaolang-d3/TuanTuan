"""对话文件工作区：每个对话一个隔离目录，智能体可在其中列出、读取、写入和精确编辑文本文件。"""
from __future__ import annotations

from pathlib import Path

from pydantic import BaseModel, Field

from ..domain import ToolDefinition, ToolResult
from ..execution.workspace_files import WorkspaceFiles
from ..tooling import ToolSpec
from ..workspace import resolve_document_dir
from .base import ToolContext

FILE_TOOLS = frozenset({"list_files", "read_file", "write_file", "edit_file"})
READ_PAGE_CHARS = 20_000
# 工具结果中单个字符串上限为 3000 字，正文按块返回，避免被统一截断。
READ_CHUNK_CHARS = 2_800
MAX_LISTED_FILES = 50


def conversation_root(conversation_id: int) -> Path:
    """返回对话工作区目录，目录位于当前用户工作区内。"""
    return resolve_document_dir() / "chat-workspaces" / str(conversation_id)


def conversation_files(conversation_id: int) -> WorkspaceFiles:
    """返回限定在对话工作区内、拒绝越界路径和链接的文件访问器。"""
    root = conversation_root(conversation_id)
    return WorkspaceFiles(root, boundary=root)


def list_conversation_files(conversation_id: int) -> list[dict]:
    """按路径顺序返回对话工作区中的文件及字节数，忽略以点开头的临时文件。"""
    root = conversation_root(conversation_id)
    if not root.is_dir():
        return []
    return sorted(
        ({"path": path.relative_to(root).as_posix(), "size": path.stat().st_size}
         for path in root.rglob("*") if path.is_file() and not path.name.startswith(".")),
        key=lambda item: item["path"],
    )


def _files(context: ToolContext) -> WorkspaceFiles:
    if context.conversation_id is None:
        raise ValueError("当前任务没有对话文件工作区")
    return conversation_files(context.conversation_id)


def _read_text(files: WorkspaceFiles, path: str) -> str:
    # 先按相对路径判断存在性，避免把宿主机绝对路径写进返回给模型的错误。
    if not files.path(path).is_file():
        raise ValueError(f"文件不存在：{path}")
    try:
        return files.read(path).decode("utf-8")
    except UnicodeDecodeError:
        raise ValueError(f"{path} 不是 UTF-8 文本文件") from None


class PathArguments(BaseModel):
    path: str = Field(min_length=1, max_length=500, description="工作区内的相对路径，例如 notes/plan.md")


class ReadFileArguments(PathArguments):
    offset: int = Field(default=1, ge=1, description="起始行号，从 1 开始")
    limit: int = Field(default=400, ge=1, le=2000, description="最多读取的行数")


class WriteFileArguments(PathArguments):
    content: str = Field(max_length=200_000, description="完整文件内容")


class EditFileArguments(PathArguments):
    old_text: str = Field(min_length=1, max_length=50_000, description="要替换的原文，必须与文件内容逐字一致且只出现一次")
    new_text: str = Field(max_length=50_000, description="替换后的文本")


class ListFilesArguments(BaseModel):
    pass


def _definition(name: str, description: str, model: type[BaseModel]) -> ToolDefinition:
    return ToolDefinition(name=name, description=description, input_schema=model.model_json_schema())


class ListFilesTool:
    arguments_model = ListFilesArguments
    spec = ToolSpec(name="list_files", title="查看文件列表", risk="read_only", capabilities=frozenset({"workspace.read"}))
    definition = _definition("list_files", "列出本对话文件工作区中的文件及大小。", ListFilesArguments)

    async def execute(self, arguments: dict, context: ToolContext) -> ToolResult:
        if context.conversation_id is None:
            raise ValueError("当前任务没有对话文件工作区")
        files = list_conversation_files(context.conversation_id)
        message = f"工作区共有 {len(files)} 个文件" if files else "工作区还没有文件"
        return ToolResult(ok=True, status="done", message=message,
                          data={"files": files[:MAX_LISTED_FILES], "total": len(files)})


class ReadFileTool:
    arguments_model = ReadFileArguments
    spec = ToolSpec(name="read_file", title="读取文件", risk="read_only", capabilities=frozenset({"workspace.read"}))
    definition = _definition(
        "read_file",
        "读取本对话文件工作区中的 UTF-8 文本文件，返回带行号的内容；content 是分块文本，按顺序拼接即为原文。"
        "长文件用 offset 和 limit 分页，next_offset 为下一页起始行。",
        ReadFileArguments,
    )

    async def execute(self, arguments: dict, context: ToolContext) -> ToolResult:
        path = arguments["path"]
        lines = _read_text(_files(context), path).splitlines()
        if not lines:
            return ToolResult(ok=True, status="done", message=f"{path} 是空文件",
                              data={"path": path, "total_lines": 0, "content": []})
        start = arguments["offset"] - 1
        if start >= len(lines):
            raise ValueError(f"起始行超过文件行数（共 {len(lines)} 行）")
        page: list[str] = []
        size = 0
        for number, line in enumerate(lines[start:start + arguments["limit"]], start + 1):
            row = f"{number}\t{line}\n"
            if len(row) > READ_PAGE_CHARS:
                row = row[:READ_PAGE_CHARS] + "…（该行过长，已截断）\n"
            if page and size + len(row) > READ_PAGE_CHARS:
                break
            page.append(row)
            size += len(row)
        end = start + len(page)
        text = "".join(page)
        return ToolResult(ok=True, status="done", message=f"已读取 {path} 第 {start + 1}–{end} 行（共 {len(lines)} 行）", data={
            "path": path, "total_lines": len(lines), "start_line": start + 1, "end_line": end,
            "next_offset": end + 1 if end < len(lines) else None,
            "content": [text[index:index + READ_CHUNK_CHARS] for index in range(0, len(text), READ_CHUNK_CHARS)],
        })


class WriteFileTool:
    arguments_model = WriteFileArguments
    spec = ToolSpec(name="write_file", title="写入文件", risk="derived_analysis", capabilities=frozenset({"workspace.write"}))
    definition = _definition(
        "write_file",
        "在本对话文件工作区中创建文本文件或整体覆盖已有文件，适合 .md、.txt、.csv、.json 等。小范围修改请用 edit_file。",
        WriteFileArguments,
    )

    async def execute(self, arguments: dict, context: ToolContext) -> ToolResult:
        files = _files(context)
        path, content = arguments["path"], arguments["content"]
        existed = files.path(path).is_file()
        data = content.encode("utf-8")
        files.write(path, data)
        return ToolResult(ok=True, status="done", message=f"已{'覆盖' if existed else '创建'}文件 {path}",
                          data={"path": path, "bytes": len(data), "lines": len(content.splitlines()), "overwritten": existed})


class EditFileTool:
    arguments_model = EditFileArguments
    spec = ToolSpec(name="edit_file", title="修改文件", risk="derived_analysis", capabilities=frozenset({"workspace.write"}))
    definition = _definition(
        "edit_file",
        "把文件中的一段原文精确替换为新文本。old_text 必须与文件内容逐字一致且只出现一次；不确定时先用 read_file 查看。",
        EditFileArguments,
    )

    async def execute(self, arguments: dict, context: ToolContext) -> ToolResult:
        files = _files(context)
        path, old = arguments["path"], arguments["old_text"]
        text = _read_text(files, path)
        count = text.count(old)
        if count != 1:
            raise ValueError("没有找到要替换的原文，请先用 read_file 核对内容" if not count
                             else f"原文在文件中出现 {count} 次，请扩大 old_text 的范围使其唯一")
        index = text.index(old)
        files.write(path, (text[:index] + arguments["new_text"] + text[index + len(old):]).encode("utf-8"))
        return ToolResult(ok=True, status="done", message=f"已修改 {path}",
                          data={"path": path, "line": text.count("\n", 0, index) + 1})


def file_tools() -> list:
    """返回对话文件工具的处理器实例。"""
    return [ListFilesTool(), ReadFileTool(), WriteFileTool(), EditFileTool()]

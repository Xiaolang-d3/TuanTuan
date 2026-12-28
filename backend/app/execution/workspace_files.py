from __future__ import annotations

import os
import stat
import uuid
from pathlib import Path

from ..extensions.manifest import safe_resource_path


def _logical_path(path: Path) -> Path:
    """规范化路径并剥离 Windows 长路径前缀，便于安全边界对比与调用方复用。"""
    raw = str(path)
    if os.name == "nt":
        if raw.startswith("\\\\?\\UNC\\"):
            raw = "\\\\" + raw[8:]
        elif raw.startswith("\\\\?\\"):
            raw = raw[4:]
    return Path(os.path.abspath(raw))


def _fs_path(path: Path) -> Path:
    """在 Windows 下对接近 MAX_PATH 的路径自动启用长路径前缀。"""
    logical = _logical_path(path)
    if os.name != "nt":
        return logical
    raw = str(logical)
    if len(raw) < 230:
        return logical
    if raw.startswith("\\\\"):
        return Path("\\\\?\\UNC\\" + raw.lstrip("\\"))
    return Path("\\\\?\\" + raw)


def regular_file_stat(path: Path):
    result = _fs_path(path).stat()
    if not stat.S_ISREG(result.st_mode):
        raise ValueError("成果必须是普通文件，不能是管道、设备或目录")
    return result


def open_regular_file(path: Path):
    fs_path = _fs_path(path)
    regular_file_stat(fs_path)
    descriptor = os.open(fs_path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0))
    try:
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise ValueError("成果必须是普通文件")
        return os.fdopen(descriptor, "rb")
    except BaseException:
        os.close(descriptor)
        raise


def reject_links(path: Path, boundary: Path) -> None:
    logical_path = _logical_path(path)
    logical_boundary = _logical_path(boundary)
    if not logical_path.is_relative_to(logical_boundary):
        raise ValueError("文件路径越过任务目录")
    for current in (logical_path, *logical_path.parents):
        fs_current = _fs_path(current)
        if fs_current.is_symlink() or (hasattr(fs_current, "is_junction") and fs_current.is_junction()):
            raise ValueError("任务文件不能经过链接或 junction")
        if current == logical_boundary:
            break


class WorkspaceFiles:
    """Host-side staging only; callers must stop the container before reading outputs."""

    def __init__(self, root: Path, *, boundary: Path | None = None):
        self.root = _logical_path(root)
        self.boundary = _logical_path(boundary or root)
        reject_links(self.root, self.boundary)
        _fs_path(self.root).mkdir(parents=True, exist_ok=True, mode=0o700)

    def path(self, name: str) -> Path:
        path = self.root / safe_resource_path(name)
        reject_links(path, self.boundary)
        if not _logical_path(_fs_path(path).resolve()).is_relative_to(_logical_path(_fs_path(self.root).resolve())):
            raise ValueError("任务文件越界")
        return path

    def read(self, name: str, *, limit: int = 1_000_000) -> bytes:
        path = self.path(name)
        with open_regular_file(path) as file:
            content = file.read(limit + 1)
        if len(content) > limit:
            raise ValueError("文件超过允许读取的大小")
        return content

    def write(self, name: str, content: bytes, *, limit: int = 1_000_000) -> None:
        if len(content) > limit:
            raise ValueError("单次写入超过允许的大小")
        path = self.path(name)
        fs_parent = _fs_path(path.parent)
        fs_parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        temporary = _fs_path(path.parent / f".{uuid.uuid4().hex}.part")
        try:
            with temporary.open("xb") as file:
                file.write(content); file.flush(); os.fsync(file.fileno())
            reject_links(path, self.boundary)
            temporary.replace(_fs_path(path))
        finally:
            temporary.unlink(missing_ok=True)

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HomeWorkspaceBar } from "./HomeWorkspaceBar";
import type { HomeWorkspaceResponse } from "./types";

const now = new Date(2026, 9, 8, 12, 0, 0);

function fixtureWorkspace(): HomeWorkspaceResponse {
  return {
    generated_at: "2026-10-08T02:00:00Z",
    conversations: { items: [], error: null },
    jobs: { running: [], pending_confirmations: [] },
    weixin: { connected: false, unread_count: 0 },
    changelog: { items: [], error: null },
    skills: { items: [], error: null },
    library_recent: { items: [], error: null }
  };
}

const noop = () => {};

function view(props: Partial<Parameters<typeof HomeWorkspaceBar>[0]> = {}) {
  return render(<HomeWorkspaceBar workspace={null} loading={false} error={null} now={now} onRefresh={noop} onOpenTask={noop} onOpenTaskCenter={noop} onOpenLibrarySource={noop} {...props} />);
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("HomeWorkspaceBar", () => {
  it("keeps a new conversation and library reachable with an empty compact workspace", () => {
    const onOpenTaskCenter = vi.fn();
    view({ condensed: true, workspace: fixtureWorkspace(), onOpenTaskCenter });
    expect(screen.getByRole("link", { name: "开始一个新会话" })).toHaveAttribute("href", "#/chat");
    expect(screen.getByRole("link", { name: /资料库/ })).toHaveAttribute("href", "#/files");
    fireEvent.click(screen.getByRole("button", { name: /任务中心/ }));
    expect(onOpenTaskCenter).toHaveBeenCalledOnce();
  });
  it("shows the latest two chats, pending count and exact file in the compact view", () => {
    const workspace = fixtureWorkspace();
    workspace.conversations.items = [1, 2, 3].map(id => ({ id, title: `会话 ${id}`, last_message_at: null, task_status: "" }));
    workspace.jobs.pending_confirmations = [{ id: "j1", kind: "review", display_title: "审核", status: "waiting_user", created_at: null }];
    workspace.library_recent.items = [{ id: 7, title: "架构笔记", kind: "note", created_at: null }];
    const onOpenLibrarySource = vi.fn();
    view({ condensed: true, workspace, onOpenLibrarySource });
    expect(screen.getByText("会话 2").closest("a")).toHaveAttribute("href", "#/chat/2");
    expect(screen.queryByText("会话 3")).toBeNull();
    expect(screen.getByText("1 项待确认")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /架构笔记/ }));
    expect(onOpenLibrarySource).toHaveBeenCalledWith(7);
  });

  it("shows skeletons while the first workspace response is loading", () => {
    view({ loading: true });
    expect(screen.getByRole("status", { name: "工作区加载中" })).toBeInTheDocument();
    expect(screen.queryByRole("heading")).not.toBeInTheDocument();
  });

  it("reports a failed first load and retries on demand", () => {
    const onRefresh = vi.fn();
    view({ error: "工作区连接失败", onRefresh });
    expect(screen.getByRole("alert")).toHaveTextContent("工作区连接失败");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("opens the exact task and library row the user picked instead of a generic page", () => {
    const workspace = fixtureWorkspace();
    workspace.conversations.items = [
      { id: 1, title: "周报整理", last_message_at: "2026-10-08T01:00:00Z", task_status: "active" },
      { id: 2, title: "方案讨论", last_message_at: null, task_status: "" }
    ];
    workspace.jobs.running = [
      { id: "j1", kind: "task", display_title: "整理资料", status: "running", created_at: "2026-10-08T00:30:00Z" },
      { id: "j2", kind: "task", display_title: "生成周报", status: "running", created_at: "2026-10-08T00:10:00Z" }
    ];
    workspace.jobs.pending_confirmations = [{ id: "j3", kind: "task", display_title: "确认执行方案", status: "pending", created_at: "2026-10-08T00:20:00Z" }];
    workspace.weixin = { connected: true, unread_count: 3 };
    workspace.library_recent.items = [{ id: 7, title: "架构笔记", kind: "note", created_at: "2026-10-07T02:00:00Z" }];
    const onOpenTask = vi.fn();
    const onOpenLibrarySource = vi.fn();
    view({ workspace, onOpenTask, onOpenLibrarySource });
    expect(screen.getByRole("link", { name: /周报整理/ })).toHaveAttribute("href", "#/chat/1");
    fireEvent.click(screen.getByRole("button", { name: /整理资料/ }));
    expect(onOpenTask).toHaveBeenCalledWith("j1");
    expect(screen.getByText("待确认")).toBeInTheDocument();
    expect(screen.getByText("2 个进行中")).toBeInTheDocument();
    const weixinCard = screen.getByRole("heading", { name: "微信" }).closest("section")!;
    expect(weixinCard).toHaveTextContent("有 3 条未读消息");
    expect(within(weixinCard).getByRole("link", { name: "去查看" })).toHaveAttribute("href", "#/settings/channels");
    fireEvent.click(screen.getByRole("button", { name: /架构笔记/ }));
    expect(onOpenLibrarySource).toHaveBeenCalledWith(7);
    expect(screen.queryByRole("link", { name: /架构笔记/ })).not.toBeInTheDocument();
  });

  it("caps conversations at three and jobs at five", () => {
    const workspace = fixtureWorkspace();
    workspace.conversations.items = Array.from({ length: 4 }, (_, index) => ({ id: index, title: `会话 ${index}`, last_message_at: null, task_status: "" }));
    workspace.jobs.running = Array.from({ length: 6 }, (_, index) => ({ id: `j${index}`, kind: "task", display_title: `任务 ${index}`, status: "running", created_at: null }));
    view({ workspace });
    expect(screen.getAllByRole("link", { name: /^会话 / })).toHaveLength(3);
    expect(screen.getAllByRole("button", { name: /^任务 / })).toHaveLength(5);
  });

  it("shows block errors instead of broken lists", () => {
    const workspace = fixtureWorkspace();
    workspace.conversations.items = [{ id: 0, title: "会话 0", last_message_at: null, task_status: "" }];
    workspace.conversations.error = "会话加载失败";
    workspace.library_recent.error = "资料库加载失败";
    view({ workspace });
    expect(screen.getByText("会话加载失败")).toBeInTheDocument();
    expect(screen.getByText("资料库加载失败")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /^会话 / })).not.toBeInTheDocument();
  });

  it("guides empty states to the matching entry points", () => {
    const onOpenTaskCenter = vi.fn();
    view({ workspace: fixtureWorkspace(), onOpenTaskCenter });
    expect(screen.getByRole("heading", { name: "最近会话" }).querySelector(".lucide-message-circle")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "开始一个新会话" })).toHaveAttribute("href", "#/chat");
    fireEvent.click(screen.getByRole("button", { name: "打开任务中心" }));
    expect(onOpenTaskCenter).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("link", { name: "绑定微信" })).toHaveAttribute("href", "#/settings/channels");
    expect(screen.getByRole("link", { name: "打开资料库" })).toHaveAttribute("href", "#/files");
  });

  it("does not promise always-on task syncing when the card only polls running jobs", () => {
    view({ workspace: fixtureWorkspace() });
    expect(screen.queryByText(/实时同步/)).not.toBeInTheDocument();
    expect(screen.getByText(/新任务运行时会显示在这里/)).toBeInTheDocument();
  });

  it("shows a quiet weixin state without unread messages", () => {
    const workspace = fixtureWorkspace();
    workspace.weixin = { connected: true, unread_count: 0 };
    view({ workspace });
    expect(screen.getByText("暂无未读消息。")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "微信设置" })).toHaveAttribute("href", "#/settings/channels");
  });

  it("prefers the live SSE weixin status over the workspace snapshot", () => {
    const workspace = fixtureWorkspace();
    workspace.weixin = { connected: true, unread_count: 3 };
    view({ workspace, weixinLive: { connected: true, unread_count: 7 } });
    const weixinCard = screen.getByRole("heading", { name: "微信" }).closest("section")!;
    expect(weixinCard).toHaveTextContent("有 7 条未读消息");
  });

  it("keeps cards visible during a background refresh", () => {
    const workspace = fixtureWorkspace();
    workspace.conversations.items = [{ id: 1, title: "周报整理", last_message_at: null, task_status: "" }];
    view({ workspace, loading: true });
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /周报整理/ })).toBeInTheDocument();
  });

  it("localizes status chips, exposes view-all links, and renders a compact banner when weixin is disconnected", () => {
    const workspace = fixtureWorkspace();
    workspace.conversations.items = [{ id: 1, title: "周报整理", last_message_at: null, task_status: "active" }];
    workspace.jobs.running = [{ id: "j1", kind: "task", display_title: "整理资料", status: "running", created_at: null }];
    workspace.library_recent.items = [{ id: 9, title: "需求文档", kind: "upload", created_at: null }];
    const onOpenTaskCenter = vi.fn();
    const { container } = view({ workspace, onOpenTaskCenter });
    expect(screen.queryByText("active")).not.toBeInTheDocument();
    expect(screen.queryByText("running")).not.toBeInTheDocument();
    expect(screen.queryByText("upload")).not.toBeInTheDocument();
    expect(screen.getAllByText("进行中")).toHaveLength(2);
    expect(screen.getByText("上传文件")).toBeInTheDocument();

    const conversationsCard = screen.getByRole("heading", { name: "最近会话" }).closest("section")!;
    expect(within(conversationsCard).getByRole("link", { name: "查看全部" })).toHaveAttribute("href", "#/chat");
    const libraryCard = screen.getByRole("heading", { name: "资料库最近" }).closest("section")!;
    expect(within(libraryCard).getByRole("link", { name: "查看全部" })).toHaveAttribute("href", "#/files");
    fireEvent.click(screen.getByRole("button", { name: "任务中心" }));
    expect(onOpenTaskCenter).toHaveBeenCalledOnce();
    expect(container.querySelector(".home-weixin-inline")).toBeInTheDocument();
  });

  it("displays message count badges and summary tooltips on recent conversations", () => {
    const workspace = fixtureWorkspace();
    workspace.conversations.items = [
      { id: 1, title: "代码性能优化", last_message_at: null, task_status: "active", message_count: 6, summary: "首屏加载与并发优化" },
    ];
    view({ workspace });
    const link = screen.getByRole("link", { name: /代码性能优化/ });
    expect(link).toHaveAttribute("title", "代码性能优化 — 首屏加载与并发优化");
    expect(within(link).getByText("6 条")).toBeInTheDocument();
  });

  it("parses timezone-less SQLite UTC timestamps as UTC", () => {
    const workspace = fixtureWorkspace();
    workspace.conversations.items = [
      { id: 2, title: "UTC 时间解析", last_message_at: "2026-10-08 03:55:00", task_status: "active", message_count: 1, summary: "" },
    ];
    view({ workspace, now: new Date("2026-10-08T04:00:00Z") });
    expect(screen.getByText("5 分钟前")).toBeInTheDocument();
  });
});

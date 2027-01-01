import { StrictMode, createRef, type ComponentProps } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatWorkspace } from "./ChatWorkspace";
import { createAssistantStream } from "../features/chat/assistantStream";
import type { AgentRunResult, ChatMessage, ChatRetryDraft, ChatAttachment, ChatComposerDraft, ChatWorkspaceProps } from "../features/chat/types";
import type { DocumentReviewService } from "../features/chat/document-review-service";
import { ExtensionPreviewProvider } from "../features/extensions/ExtensionPreviewContext";
import { ApiError, type createApiClient } from "../api/client";
import { createImageStudioApi, type StudioPreview, type StudioTask } from "../features/product/imageStudioApi";

afterEach(cleanup);

it("does not offer document editing on text answers", () => {
  const reply = assistantMessage("整体回答");
  renderChat([message, reply], { onLoadResults: vi.fn() });
  expect(screen.getByRole("button", { name: "复制回答" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "编辑文档" })).not.toBeInTheDocument();
});

const voiceCaptureMocks = vi.hoisted(() => ({
  supported: false,
  onLevel: null as ((level: number) => void) | null,
  emit: null as ((audio: Blob) => void) | null,
  close: vi.fn()
}));
vi.mock("../features/chat/voiceCapture", () => ({
  voiceCaptureSupported: () => voiceCaptureMocks.supported,
  VOICE_CHUNK_MS: 400,
  createVoiceCapture: (emit: (audio: Blob) => void, _onError: unknown, onLevel: (level: number) => void) => {
    voiceCaptureMocks.onLevel = onLevel;
    voiceCaptureMocks.emit = emit;
    return { start: async () => undefined, close: voiceCaptureMocks.close };
  }
}));

const mermaidMocks = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn()
}));

vi.mock("mermaid", () => ({
  default: mermaidMocks
}));

const perfStats = vi.hoisted(() => ({
  resizeObserverConstructions: 0,
  chatThreadRenders: 0,
  markdownCalls: [] as string[]
}));

vi.mock("./chat-workspace/ChatThread", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat-workspace/ChatThread")>();
  const ActualThread = actual.ChatThread;
  return {
    ...actual,
    ChatThread: (props: ComponentProps<typeof ActualThread>) => {
      perfStats.chatThreadRenders += 1;
      return <ActualThread {...props} />;
    }
  };
});

vi.mock("../features/chat/ChatMarkdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../features/chat/ChatMarkdown")>();
  const ActualMarkdown = actual.MarkdownContent;
  return {
    ...actual,
    MarkdownContent: (props: ComponentProps<typeof ActualMarkdown>) => {
      perfStats.markdownCalls.push(props.children);
      return <ActualMarkdown {...props} />;
    }
  };
});

class ResizeObserverMock {
  constructor() {
    perfStats.resizeObserverConstructions += 1;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

vi.stubGlobal("ResizeObserver", ResizeObserverMock);
Object.defineProperty(HTMLElement.prototype, "scrollTo", {
  configurable: true,
  value: vi.fn()
});

const conversation = {
  id: 1,
  title: "围绕一个项目追问我",
  status: "active" as const,
  summary: "",
  message_count: 1,
  task_status: "completed" as const,
  updated_at: "2026-08-11T00:00:00Z"
};

const message: ChatMessage = {
  id: 11,
  role: "user",
  content: "围绕一个项目追问我",
  created_at: "2026-08-11T00:00:00Z"
};

function assistantMessage(content: string, id = 12): ChatMessage {
  return {
    id,
    role: "assistant",
    content,
    created_at: "2026-08-11T00:01:00Z"
  };
}


it("长对话仅挂载窗口内消息，查找和目录能跳到未挂载的轮次", async () => {
  const messages = Array.from({ length: 50 }, (_, i) => [
    { ...message, id: i * 2 + 1, content: `提问-${i}` },
    assistantMessage(`## 章节-${i}\n\n正文-${i}`, i * 2 + 2)
  ]).flat();
  const { view } = renderChat(messages, { density: "page" });
  const log = screen.getByRole("log");
  const mounted = () => log.querySelectorAll("[data-message-id]").length;
  expect(mounted()).toBeLessThan(30);
  expect(within(log).getByText("正文-49")).toBeInTheDocument();
  expect(within(log).queryByText("正文-0")).toBeNull();
  fireEvent.keyDown(window, { key: "f", ctrlKey: true });
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "正文-" } });
  expect(screen.getByText("1 / 50")).toBeInTheDocument();
  await waitFor(() => expect(within(log).getByText("正文-0").closest("p")).toHaveClass("is-search-match-active"));
  expect(mounted()).toBeLessThan(30);
  fireEvent.keyDown(search, { key: "Escape" });
  fireEvent.click(view.container.querySelector<HTMLButtonElement>('.chat-outline-item[title="提问-25"]')!);
  await waitFor(() => expect(within(log).getByText("提问-25").closest(".message")).toHaveFocus());
  expect(mounted()).toBeLessThan(30);
});

it("长对话拖到顶部后加载更早消息时使用新窗口的锚点", () => {
  const messages = Array.from({ length: 80 }, (_, i) => assistantMessage(`段落-${i}`, i + 2));
  const { view, ...props } = renderChat(messages, { density: "page" });
  const log = screen.getByRole("log");
  Object.defineProperty(log, "scrollHeight", { value: 15000 });
  Object.defineProperty(log, "clientHeight", { value: 300 });
  fireEvent.scroll(log);
  const anchor = within(log).getByText("段落-0").closest(".message")!;
  vi.spyOn(anchor, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 120, 400, 90));
  view.rerender(<ChatWorkspace {...props} messages={[assistantMessage("更早", 1), ...messages]} />);
  expect(log.scrollTop).toBe(120);
});

it("长对话跨消息选择时保留选中内容，清除选区后卸载旧窗口", () => {
  const messages = Array.from({ length: 5000 }, (_, i) => assistantMessage(`段落-${i}`, i + 1));
  renderChat(messages, { density: "page" });
  const log = screen.getByRole("log");
  fireEvent.keyDown(window, { key: "f", ctrlKey: true });
  const search = screen.getByRole("searchbox");
  const range = document.createRange();
  range.setStartBefore(within(log).getByText("段落-4991"));
  range.setEndAfter(within(log).getByText("段落-4993"));
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  fireEvent(document, new Event("selectionchange"));
  fireEvent.change(search, { target: { value: "段落-0" } });
  expect(within(log).getByText("段落-0")).toBeInTheDocument();
  expect(selection.toString()).toContain("段落-4992");
  expect(log.querySelectorAll("[data-message-id]").length).toBeLessThan(30);
  selection.removeAllRanges();
  fireEvent(document, new Event("selectionchange"));
  expect(within(log).queryByText("段落-4992")).toBeNull();
});

it("长对话在滚动卸载后保留代码展开和复制能力", async () => {
  const code = "示例代码\n".repeat(30);
  const messages = Array.from({ length: 80 }, (_, i) => assistantMessage(i === 0 ? `~~~txt\n${code}~~~` : `文本-${i}`, i + 1));
  renderChat(messages, { density: "page" });
  fireEvent.keyDown(window, { key: "f", ctrlKey: true });
  const search = screen.getByRole("searchbox");
  const find = (value: string) => fireEvent.change(search, { target: { value } });
  find("示例代码");
  fireEvent.click(screen.getByRole("button", { name: /展开完整代码/ }));
  find("文本-45");
  expect(document.querySelector(".chat-code-scroll")).toBeNull();
  find("示例代码");
  expect(screen.getByRole("button", { name: "收起代码" })).toHaveAttribute("aria-expanded", "true");
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  fireEvent.click(within(document.querySelector<HTMLElement>(".chat-code-block")!).getByRole("button", { name: "复制" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(code));
});

function fencedMermaid(source: string): string {
  return ["```mermaid", source, "```"].join("\n");
}

function renderChat(messages: ChatMessage[] = [message], extras: {
  creationComposer?: boolean;
  revisions?: ChatWorkspaceProps["revisions"];
  documentReviewService?: DocumentReviewService;
  voiceInput?: ChatWorkspaceProps["voiceInput"];
  onLoadResults?: ChatWorkspaceProps["onLoadResults"];
  onSaveResult?: ChatWorkspaceProps["onSaveResult"];
  onLoadAttachment?: ChatWorkspaceProps["onLoadAttachment"];
  onLoadAttachmentThumbnail?: ChatWorkspaceProps["onLoadAttachmentThumbnail"];
  density?: "page" | "dock";
  chatBusy?: boolean;
  latestAgent?: AgentRunResult;
  retryDraft?: ChatRetryDraft | null;
  modelSelectionFeedback?: ChatWorkspaceProps["modelSelectionFeedback"];
  onDismissModelSelectionFeedback?: () => void;
  imageProposals?: ChatWorkspaceProps["imageProposals"];
  modelChecking?: boolean;
  modelUnavailable?: string;
  sendError?: string;
  modelConfigured?: boolean;
  currentModelName?: string;
  visionInputUnavailable?: boolean;
  visionModelName?: string | null;
  taskCancelBusy?: boolean;
  libraryAttachments?: { conversationId: number; attachments: ChatAttachment[] };
  onLibraryAttachmentsConsumed?: () => void;
  composerDraft?: ChatComposerDraft;
  onComposerDraftConsumed?: () => void;
  composerDrafts?: Map<number, string>;
  onPersistComposerDrafts?: () => void;
  onDeleteTurn?: ChatWorkspaceProps["onDeleteTurn"];
  onExportConversation?: () => void;
  revealMessageId?: number | null;
  onRevealedMessage?: () => void;
  quickPpt?: boolean;
  conversations?: ChatWorkspaceProps["conversations"];
} = {}) {
  const props = {
    creationComposer: extras.creationComposer,
    revisions: extras.revisions,
    documentReviewService: extras.documentReviewService,
    imageProposals: extras.imageProposals,
    voiceInput: extras.voiceInput,
    onLoadResults: extras.onLoadResults,
    onSaveResult: extras.onSaveResult,
    onLoadAttachment: extras.onLoadAttachment,
    onLoadAttachmentThumbnail: extras.onLoadAttachmentThumbnail,
    libraryAttachments: extras.libraryAttachments,
    onLibraryAttachmentsConsumed: extras.onLibraryAttachmentsConsumed,
    composerDraft: extras.composerDraft,
    onComposerDraftConsumed: extras.onComposerDraftConsumed,
    density: extras.density,
    modelSelectionFeedback: extras.modelSelectionFeedback,
    onDismissModelSelectionFeedback: extras.onDismissModelSelectionFeedback,
    modelChecking: extras.modelChecking,
    modelUnavailable: extras.modelUnavailable,
    sendError: extras.sendError,
    modelConfigured: extras.modelConfigured,
    currentModelName: extras.currentModelName,
    visionInputUnavailable: extras.visionInputUnavailable,
    visionModelName: extras.visionModelName,
    onOpenModelSettings: vi.fn(),
    conversationTitle: conversation.title,
    messages,
    hiddenMessageCount: 0,
    chatBusy: extras.chatBusy ?? false,
    currentConversationId: conversation.id,
    onWebSearchChange: vi.fn(),
    conversations: extras.conversations ?? [conversation],
    conversationBusy: false,
    waitingForUser: false,
    latestAgent: extras.latestAgent ?? [...messages].reverse().find((item) => item.role === "assistant")?.payload?.agent,
    taskCancelBusy: extras.taskCancelBusy ?? false,
    retryDraft: extras.retryDraft ?? null,
    chatEndRef: createRef<HTMLDivElement>(),
    chatInputRef: createRef<HTMLTextAreaElement>(),
    onLoadMore: vi.fn(),
    onSelectConversation: vi.fn(),
    onCreateConversation: vi.fn(),
    onRenameConversation: vi.fn(),
    onArchiveConversation: vi.fn(),
    onRemoveConversation: vi.fn(),
    attachmentBusy: false,
    attachmentConfig: null,
    onUploadAttachment: vi.fn(),
    onRemoveAttachment: vi.fn(),
    onAttachmentInvalid: vi.fn(),
    onSuggestedAction: vi.fn(),
    onCancelTask: vi.fn(),
    onSend: vi.fn(),
    onRetry: vi.fn(),
    onStop: vi.fn(),
    onEdit: vi.fn(),
    onRegenerate: vi.fn(),
    onOpenLibrary: vi.fn(),
    composerDrafts: extras.composerDrafts,
    onPersistComposerDrafts: extras.onPersistComposerDrafts,
    onDeleteTurn: extras.onDeleteTurn,
    onExportConversation: extras.onExportConversation,
    revealMessageId: extras.revealMessageId,
    onRevealedMessage: extras.onRevealedMessage,
  };
  const view = render(extras.quickPpt ? <ExtensionPreviewProvider apiBase="/api" accessToken="ppt-test-session"><ChatWorkspace {...props} selectedSkillId="ppt-master" /></ExtensionPreviewProvider> : <ChatWorkspace {...props} />);
  return { ...props, view };
}

describe("ChatWorkspace image proposals", () => {
  const requestId = "32fe22a6-d99b-4cc0-b8fd-ee16800dece7";
  const prompt = "  小猫与星空\n<img src=x> **不解析**\n";
  const answer: ChatMessage = {
    ...assistantMessage("保留这一段普通回答"),
    payload: {
      image_proposal: { request_id: requestId, prompt },
      agent: { provider: "local", platform: "local", rounds: 0, status: "done", events: [], duration_ms: 100 },
    },
  };
  const generatedAsset: ChatAttachment = { id: "generated", origin: "generated", kind: "image", original_filename: "生成图片.png", parse_status: "parsed" };
  const receipt: StudioTask = {
    id: requestId, prompt, size: "auto", profile_id: null, model_name: "Images",
    status: "done", created_at: "2026-11-29T10:00:00Z", conversation_id: 42, assets: [generatedAsset],
  };
  const taskPath = `/image-studio/tasks/${requestId}`;

  afterEach(cleanup);

  function renderProposal(fetchJson: (path: string, init?: RequestInit) => Promise<unknown>, onOpenHistory = vi.fn()) {
    return renderChat([message, answer], {
      onLoadAttachment: vi.fn(),
      imageProposals: { api: createImageStudioApi("/api", "test-token", fetchJson as ReturnType<typeof createApiClient>), onOpenHistory },
    });
  }

  it("shows the generated image directly without a confirmation card", async () => {
    const fetchJson = vi.fn(async (path: string) => {
      if (path !== taskPath) throw new ApiError("无此任务", 404);
      return receipt;
    });
    renderProposal(fetchJson);
    expect(await screen.findByRole("figure", { name: "模型生成图片" })).toBeVisible();
    expect(screen.getByText("保留这一段普通回答").closest(".message-dialog")).toBeVisible();
    expect(screen.queryByRole("button", { name: "确认生成图片" })).not.toBeInTheDocument();
    expect(screen.queryByText("图片模型")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("生成画幅")).not.toBeInTheDocument();
    expect(fetchJson.mock.calls.map(([path]) => path)).toEqual([taskPath]);
  });

  it("polls the original task if its completion connection drops", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const running: StudioTask = { ...receipt, status: "running", assets: [] };
      let reads = 0;
      const fetchJson = vi.fn(async (path: string) => {
        if (path === `${taskPath}/completion`) throw new TypeError("连接断开");
        reads += 1;
        return reads === 1 ? running : receipt;
      });
      renderProposal(fetchJson);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(screen.getByRole("status", { name: "正在生成图片" })).toBeVisible();
      expect(screen.queryByText("已完成", { exact: true })).not.toBeInTheDocument();
      expect(screen.queryByText("· 用时 0.1 秒")).not.toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(await screen.findByRole("figure", { name: "模型生成图片" })).toBeVisible();
      expect(fetchJson.mock.calls.map(([path]) => path)).toEqual([taskPath, `${taskPath}/completion`, taskPath]);
    } finally { vi.useRealTimers(); }
  });

  it("shows a failed task status with no image and no re-check button", async () => {
    const failed: StudioTask = { ...receipt, status: "failed", assets: [], error: "模型服务不可用" };
    const fetchJson = vi.fn(async (_path: string) => failed);
    renderProposal(fetchJson);
    expect(await screen.findByText("图片生成失败：模型服务不可用")).toBeVisible();
    expect(screen.queryByText("已完成", { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText(/用时/)).not.toBeInTheDocument();
    expect(screen.queryByRole("figure", { name: "模型生成图片" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查询原任务" })).not.toBeInTheDocument();
    expect(fetchJson.mock.calls.map(([path]) => path)).toEqual([taskPath]);
  });

  it("reports a missing task after auto submission did not leave one", async () => {
    const onOpenHistory = vi.fn();
    const fetchJson = vi.fn(async (_path: string) => { throw new ApiError("无此任务", 404); });
    renderProposal(fetchJson, onOpenHistory);
    expect(await screen.findByText("暂未查到原任务，无法确认是否已受理。")).toBeVisible();
    expect(screen.queryByRole("button", { name: "确认生成图片" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看图片创作历史" }));
    expect(onOpenHistory).toHaveBeenCalledTimes(1);
    expect(fetchJson.mock.calls.map(([path]) => path)).toEqual([taskPath]);
  });

  it("re-reads the same task after a transient read error without resubmitting", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const fetchJson = vi.fn(async (_path: string): Promise<StudioTask> => { throw new ApiError("网络错误", 503); });
      renderProposal(fetchJson);
      await vi.advanceTimersByTimeAsync(0);
      fetchJson.mockResolvedValue(receipt);
      await vi.advanceTimersByTimeAsync(2000);
      expect(await screen.findByRole("figure", { name: "模型生成图片" })).toBeVisible();
      expect(fetchJson.mock.calls.map(([path]) => path)).toEqual([taskPath, taskPath]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports persistent read errors with a manual re-check", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const fetchJson = vi.fn(async (_path: string): Promise<StudioTask> => { throw new ApiError("网络错误", 503); });
      renderProposal(fetchJson);
      await vi.advanceTimersByTimeAsync(2000 + 4000 + 6000);
      expect(await screen.findByText("无法查询图片任务，请稍后查询原任务。")).toBeVisible();
      expect(fetchJson).toHaveBeenCalledTimes(4);
      fetchJson.mockResolvedValue(receipt);
      fireEvent.click(screen.getByRole("button", { name: "查询原任务" }));
      expect(await screen.findByRole("figure", { name: "模型生成图片" })).toBeVisible();
      expect(fetchJson.mock.calls.every(([path]) => path === taskPath)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers no regenerate for an image request and exposes image actions once it is done", async () => {
    const fetchJson = vi.fn(async (_path: string) => receipt);
    renderProposal(fetchJson);
    expect(await screen.findByRole("figure", { name: "模型生成图片" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "重新生成回答" })).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "复制图片" })).toBeVisible();
  });
});

describe("ChatWorkspace", () => {
  it.each([true, false])("uses the workbench input layout and supports follow-up sending and resources (from workbench: %s)", async fromWorkbench => {
    cleanup();
    const { view, ...props } = renderChat(fromWorkbench ? [] : [message], { creationComposer: fromWorkbench, currentModelName: "所选模型" });
    const input = screen.getByRole("textbox", { name: "输入消息" });
    expect(input.closest("form")).toHaveClass("creation-prompt-surface");
    expect(screen.queryByText("今天，想完成什么？")).not.toBeInTheDocument();
    expect(view.container.querySelector(".chat-workspace")).toHaveClass("has-history");
    const form = input.closest("form")!;
    expect(form).toContainElement(screen.getByRole("button", { name: "切换模型，当前 所选模型" }));
    expect(screen.getByRole("button", { name: "添加资料" }).textContent).toBe("");
    expect(form.querySelector(".creation-entry-tools")).toContainElement(screen.getByRole("button", { name: "添加资料" }));
    expect(form.querySelector(".creation-entry-actions")).toContainElement(screen.getByRole("button", { name: "语音输入" }));
    fireEvent.change(input, { target: { value: "接着完善这个方案" } });
    fireEvent.click(screen.getByRole("button", { name: "添加资料" }));
    expect(screen.getByRole("menu", { name: "资料选项" })).toBeInTheDocument();
    expect(input).toHaveValue("接着完善这个方案");
    fireEvent.click(screen.getByRole("menuitem", { name: "打开文件库" }));
    expect(props.onOpenLibrary).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(props.onSend).toHaveBeenCalledWith("接着完善这个方案", [], [], false));
  });

  it("can stop a reply from the home input layout", async () => {
    const props = renderChat([message], { creationComposer: true, chatBusy: true });
    fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
    await waitFor(() => expect(props.onStop).toHaveBeenCalled());
  });

  it("shows the saved project and selected sources only for the active conversation", () => {
    const scoped = { ...conversation, project_context: { id: "project-1", name: "调研项目", sources: [{ id: 3, title: "调研文档" }] } };
    const other = { ...conversation, id: conversation.id + 1, project_context: { id: "project-2", name: "未选资料的项目", sources: [] } };
    const ordinary = { ...conversation, id: conversation.id + 2 };
    const conversations = [scoped, other, ordinary];
    const { view, ...props } = renderChat([], { conversations });
    const header = within(within(view.container).getByLabelText("对话操作栏"));
    expect(header.getByText("1 项资料")).toBeVisible();
    expect(header.getByText("项目：调研项目", { selector: "summary span" })).toBeVisible();
    const disclosure = header.getByText("1 项资料").closest("summary")!;
    expect(header.getByText("调研文档")).not.toBeVisible();
    fireEvent.click(disclosure);
    expect(header.getByRole("listitem")).toHaveTextContent("调研文档");
    view.rerender(<ChatWorkspace {...props} currentConversationId={other.id} />);
    expect(header.queryByText("调研文档")).not.toBeInTheDocument();
    fireEvent.click(header.getByText("0 项资料").closest("summary")!);
    expect(header.getByText("未选择项目资料")).toBeVisible();
    view.rerender(<ChatWorkspace {...props} currentConversationId={ordinary.id} />);
    expect(header.queryByText("0 项资料")).not.toBeInTheDocument();
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it.each(["主题", "仅上传资料"])("sends a quick PPT from the normal composer: %s", async mode => {
    const topic = mode === "主题" ? "智能体架构设计" : "";
    const attachment: ChatAttachment = { id: "ppt-source", original_filename: "讲稿.docx", kind: "document", parse_status: "parsed" };
    const calls: Array<{ topic: string; attachment_ids: string[]; conversation_id: number; idempotency_key: string }> = [];
    const job = { id: "quick-ppt-result", kind: "ppt.quick_generate", topic, source_count: topic ? 0 : 1, status: "queued", stage: "queued", revision: 1, conversation_id: 1, confirmation_required: false };
    const fetchPpt = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
      const path = String(url);
      if (path.includes("/quick/capabilities")) return Response.json({ composer: true, available: true, code: "ready", reason: "" });
      if (path.endsWith("/presentations/quick")) {
        calls.push(JSON.parse(String(options?.body)));
        if (calls.length === 1) return Response.json({ detail: "服务暂未响应" }, { status: 503 });
        return Response.json(job, { status: 201 });
      }
      if (path.includes("/presentations?")) return Response.json({ jobs: calls.length > 1 ? [job] : [], next_cursor: null });
      return Response.json({ extensions: [], connections: [], execution: { available: true, reason: "" } });
    });
    try {
      const chat = renderChat([], { quickPpt: true, libraryAttachments: topic ? undefined : { conversationId: 1, attachments: [attachment] } });
      const workspace = within(chat.view.container);
      const input = workspace.getByRole("textbox", { name: "输入消息" });
      if (topic) fireEvent.change(input, { target: { value: topic } });
      expect(workspace.queryByRole("form", { name: "PPT 制作要求" })).not.toBeInTheDocument();
      const send = workspace.getByRole("button", { name: "生成 PPT" });
      await waitFor(() => expect(send).toBeEnabled());
      fireEvent.click(send);
      expect(await workspace.findByRole("alert")).toHaveTextContent("服务暂未响应");
      expect(input).toHaveValue(topic);
      if (!topic) expect(workspace.getByRole("button", { name: "移除 讲稿.docx" })).toBeInTheDocument();
      if (topic) fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      else fireEvent.click(send);
      expect(await workspace.findByRole("article", { name: `PPT：${topic || "从资料制作 PPT"}` })).toBeInTheDocument();
      expect(calls).toHaveLength(2);
      expect(calls[0]).toEqual(calls[1]);
      expect(calls[0]).toMatchObject({ topic, attachment_ids: topic ? [] : [attachment.id], conversation_id: 1 });
      expect(input).toHaveValue("");
      expect(workspace.queryByRole("button", { name: "移除 讲稿.docx" })).not.toBeInTheDocument();
      expect(chat.onSend).not.toHaveBeenCalled();
    } finally { fetchPpt.mockRestore(); }
  });

  it("keeps whole-document review out of the thread and starts it from the selected preview", async () => {
    const target = { source_kind: "attachment" as const, attachment_id: "document-one", source_revision: "a".repeat(64) };
    const service = { list: vi.fn().mockResolvedValue({ jobs: [] }), prepareAttachment: vi.fn().mockResolvedValue(target),
      create: vi.fn().mockResolvedValue({ id: "review", kind: "document.review", status: "queued", revision: 1, request: { target, conversation_id: 1 }, checkpoint: {}, cancel_requested: false }) } as unknown as DocumentReviewService;
    const p = renderChat([{ ...message, payload: { attachments: [{ id: "document-one", kind: "document", original_filename: "资料.txt", parse_status: "parsed" }] } }], {
      documentReviewService: service,
      onLoadAttachment: vi.fn().mockResolvedValue({ file: new Blob(["说明"]) }),
    });
    expect(screen.queryByText("全文审阅")).not.toBeInTheDocument();
    expect(service.list).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "预览 资料.txt" }));
    const preview = screen.getByRole("dialog", { name: "资料.txt 预览" });
    fireEvent.click(within(preview).getByText("全文审阅"));
    fireEvent.click(within(preview).getByRole("button", { name: "开始全文审阅" }));
    await waitFor(() => expect(service.create).toHaveBeenCalledWith(expect.objectContaining({ target, conversation_id: 1 })));
    expect(p.onSend).not.toHaveBeenCalled();
  });
  it.each(["", "   \n  "])("explains a disabled empty send with a hover hint (%j)", async (draft) => {
    const props = renderChat();
    const input = screen.getByRole("textbox", { name: "输入消息" });
    if (draft) fireEvent.change(input, { target: { value: draft } });
    const send = screen.getByRole("button", { name: "发送" });
    expect(send).toBeDisabled();
    expect(send).toHaveAttribute("title", "找不到发送的内容");
    expect(send.parentElement).toHaveAttribute("title", "找不到发送的内容");
    fireEvent.click(send);
    expect(screen.queryByText("找不到发送的内容")).not.toBeInTheDocument();
    expect(props.onSend).not.toHaveBeenCalled();
    expect(input).toHaveValue(draft);
    fireEvent.change(input, { target: { value: "你好" } });
    expect(send).toBeEnabled();
    expect(send).toHaveAttribute("title", "发送消息");
    expect(send.parentElement).toHaveAttribute("title", "发送消息");
    fireEvent.click(send);
    await waitFor(() => expect(props.onSend).toHaveBeenCalledWith("你好", [], [], false));
    expect(props.onSend).toHaveBeenCalledTimes(1);
  });

  it("blocks image submission when no vision model is available", async () => {
    const image: ChatAttachment = { id: "image-one", kind: "image", original_filename: "截图.png", parse_status: "parsed" };
    const props = renderChat([], { libraryAttachments: { conversationId: 1, attachments: [image] }, visionInputUnavailable: true });
    const input = screen.getByRole("textbox", { name: "输入消息" });
    fireEvent.change(input, { target: { value: "分析这张图" } });
    const send = screen.getByRole("button", { name: "发送" });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("当前没有可用的视觉模型"));
    expect(send).toBeDisabled();
    expect(send).toHaveAttribute("title", "当前没有可用的视觉模型，请切换模型或移除图片");
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it.each([{ state: "empty", messages: [] }, { state: "history", messages: [message] }])("moves skills and tools from the footer into '/' slash commands without clearing unrelated drafts ($state)", async ({ messages }) => {
    const onSelectSkill = vi.fn();
    const originalHash = window.location.hash;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url).includes("/presentations")) return Response.json({ jobs: [], next_cursor: null });
      return Response.json({
        extensions: [
          { id: "weekly", kind: "skill", name: "周报助手", description: "整理每周进展", source: "user", enabled: true, permissions: [], user_invocable: true },
          { id: "disabled", kind: "skill", name: "已禁用技能", description: "不应显示", source: "user", enabled: false, permissions: [], user_invocable: true },
        ],
        connections: [],
        execution: { available: true, reason: "" },
      });
    });
    try {
      const { view, ...base } = renderChat(messages);
      view.rerender(
        <ExtensionPreviewProvider apiBase="/api" accessToken="test-session">
          <ChatWorkspace {...base} selectedSkillId={null} onSelectSkill={onSelectSkill} />
        </ExtensionPreviewProvider>
      );

      expect(screen.queryByRole("group", { name: "技能与外部工具" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "技能" })).not.toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "外部连接" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "对话内查找" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "键盘快捷键" })).not.toBeInTheDocument();

      const input = screen.getByRole("textbox", { name: "输入消息" });
      fireEvent.change(input, { target: { value: "/" } });
      const menu = screen.getByRole("listbox", { name: "快捷指令" });
      await waitFor(() => expect(within(menu).getByRole("option", { name: /周报助手/ })).toBeInTheDocument());
      expect(within(menu).queryByRole("option", { name: /已禁用技能/ })).not.toBeInTheDocument();
      expect(within(menu).getByRole("option", { name: /外部连接/ })).toBeInTheDocument();
      expect(within(menu).getByRole("option", { name: /快捷键/ })).toBeInTheDocument();
      if (messages.length) {
        expect(within(menu).getByRole("option", { name: /查找/ })).toBeInTheDocument();
      } else {
        expect(within(menu).queryByRole("option", { name: /查找/ })).not.toBeInTheDocument();
      }

      fireEvent.click(within(menu).getByRole("option", { name: /周报助手/ }));
      expect(onSelectSkill).toHaveBeenCalledWith("weekly");
      expect(input).toHaveValue("");
      expect(base.onSend).not.toHaveBeenCalled();

      view.rerender(
        <ExtensionPreviewProvider apiBase="/api" accessToken="test-session">
          <ChatWorkspace {...base} selectedSkillId="weekly" onSelectSkill={onSelectSkill} />
        </ExtensionPreviewProvider>
      );
      await waitFor(() => expect(screen.getByRole("status", { name: "当前技能：周报助手" })).toBeInTheDocument());
      fireEvent.click(screen.getByRole("button", { name: "取消技能 周报助手" }));
      expect(onSelectSkill).toHaveBeenLastCalledWith(null);

      if (messages.length) {
        fireEvent.change(input, { target: { value: "/查找" } });
        fireEvent.keyDown(input, { key: "Enter" });
        expect(screen.getByRole("searchbox", { name: "在当前对话中查找" })).toBeInTheDocument();
      }

      fireEvent.change(input, { target: { value: "/外部连接" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(window.location.hash).toBe("#/settings/extensions");
    } finally {
      window.location.hash = originalHash;
      fetchMock.mockRestore();
    }
  });

  it("shows dismissible model selection feedback without moving the transcript", () => {
    const dismiss = vi.fn();
    const { view, ...props } = renderChat([message], { onDismissModelSelectionFeedback: dismiss });
    const viewport = screen.getByRole("log");
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1500 });
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 300 });
    viewport.scrollTop = 217;
    fireEvent.scroll(viewport);
    view.rerender(<ChatWorkspace {...props} modelSelectionFeedback={{ kind: "success", text: "已切换至图片模型" }} />);
    const feedback = screen.getByText("已切换至图片模型").closest("[role=status]");
    expect(feedback?.closest(".chat-thread-overlay")).toBeInTheDocument();
    expect(viewport.contains(feedback)).toBe(false);
    expect(viewport.scrollTop).toBe(217);
    expect(screen.getByRole("button", { name: "回到最新" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭模型切换提示" }));
    expect(dismiss).toHaveBeenCalledOnce();
    view.rerender(<ChatWorkspace {...props} modelSelectionFeedback={{ kind: "error", text: "未能确认切换" }} />);
    expect(screen.getByRole("alert")).toHaveTextContent("未能确认切换");
  });

  it("shows image-only messages without an empty text bubble and keeps the caption outside preview", () => {
    const attachment: ChatAttachment = { id: "photo", kind: "image", original_filename: "示意图.png", parse_status: "parsed", vision_status: "consented" };
    const { view } = renderChat([{ ...message, content: "", payload: { attachments: [attachment] } }]);
    const userMessage = view.container.querySelector(".message.user")!;
    expect(userMessage.querySelector(".message-dialog")).toBeNull();
    const preview = screen.getByRole("button", { name: "预览 示意图.png" });
    expect(preview).not.toHaveTextContent("示意图.png");
    expect(screen.getByText("示意图.png")).toHaveAttribute("title", "示意图.png");
    expect(screen.getByText("模型看图")).toBeInTheDocument();
    expect(within(userMessage as HTMLElement).getByRole("button", { name: "编辑消息" })).toBeEnabled();
  });

  it("sends a natural image request directly without a design form or rewriting the prompt", async () => {
    const p = renderChat();
    const input = screen.getByRole("textbox", { name: "输入消息" });
    const prompt = "生成一张小猫玩小鱼玩具图，暖色光线，横向构图";
    expect(screen.queryByRole("button", { name: "Banner 设计台" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Banner 设计台" })).not.toBeInTheDocument();
    expect(input).toHaveAttribute("placeholder", "说说你想做什么，或描述想要的画面…");
    fireEvent.change(input, { target: { value: prompt } });
    expect(p.onSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /^发送$/ }));
    await waitFor(() => expect(p.onSend).toHaveBeenCalledWith(prompt, [], [], false));
    expect(p.onSend).toHaveBeenCalledTimes(1);
  });

  it("puts image save and download icons in the reply actions and keeps dimensions out of the thread", () => {
    const asset: ChatAttachment = { id: "generated", origin: "generated", kind: "image", original_filename: "生成图片.png", parse_status: "parsed", width: 1024, height: 1536 };
    const pure: ChatMessage = { ...assistantMessage(""), payload: { agent: { provider: "responses", platform: "local", rounds: 1, status: "done", events: [], assets: [asset], output_blocks: [{ type: "image", asset_id: asset.id }] } } };
    renderChat([message, pure], { onLoadResults: vi.fn(), onLoadAttachment: vi.fn() });
    expect(screen.getAllByRole("button", { name: "预览 生成图片.png" })).toHaveLength(1);
    expect(screen.queryByText("1024 × 1536")).not.toBeInTheDocument();
    const actions = within(screen.getByRole("button", { name: "复制图片" }).parentElement!);
    expect(screen.queryByRole("button", { name: "复制回答" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "编辑文档" })).not.toBeInTheDocument();
    fireEvent.click(actions.getByLabelText("保存图片"));
    expect(actions.getByRole("button", { name: "保存到文件库" })).toBeVisible();
    expect(actions.getByRole("button", { name: "下载原图" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "导出 PNG" })).not.toBeInTheDocument();
  });

  it("can select the second image to save from a reply with multiple images", async () => {
    const first: ChatAttachment = { id: "first", origin: "generated", kind: "image", original_filename: "第一张.png", parse_status: "parsed" };
    const second = { ...first, id: "second", original_filename: "第二张.webp" };
    const reply: ChatMessage = { ...assistantMessage(""), payload: { agent: { provider: "responses", platform: "local", rounds: 1, status: "done", events: [], assets: [first, second] } } };
    const load = vi.fn().mockResolvedValue({ message_id: 12, snapshot: "a".repeat(64), incomplete: false, artifacts: [
      { selector: "asset:first", kind: "image", filename: first.original_filename, mime_type: "image/png", asset: first, can_index: false },
      { selector: "asset:second", kind: "image", filename: second.original_filename, mime_type: "image/webp", asset: second, can_index: false },
    ] });
    renderChat([message, reply], { onLoadResults: load, onSaveResult: vi.fn() });
    const trigger = screen.getByLabelText("图片操作");
    expect(trigger.parentElement).not.toHaveAttribute("open");
    fireEvent.click(trigger);
    expect(trigger.parentElement).toHaveAttribute("open");
    fireEvent.click(screen.getByRole("button", { name: "保存 第二张.webp 到文件库" }));
    const dialog = await screen.findByRole("dialog", { name: "保存图片到文件库" });
    expect(await within(dialog).findByRole("textbox", { name: "文件名" })).toHaveValue(second.original_filename);
    expect(within(dialog).queryByRole("combobox", { name: "选择成果" })).not.toBeInTheDocument();
  });

  it("shows the saved generation prompt for the matching image instead of reconstructing it from a repeat", () => {
    const asset: ChatAttachment = { id: "generated", origin: "generated", kind: "image", original_filename: "生成图片.png", parse_status: "parsed" };
    const prompt = "生成一张图片，沿用以下画面要求：小猫玩小鱼玩具。";
    const answer: ChatMessage = { ...assistantMessage(""), payload: { agent: { provider: "images", platform: "local", rounds: 1, status: "done", events: [], assets: [asset], image_generation_prompt: prompt } } };
    const p = renderChat([{ ...message, content: "再生成一张" }, answer]);
    fireEvent.click(screen.getByText("生成提示词"));
    expect(screen.getByText(prompt)).toBeVisible();
    expect(p.onSend).not.toHaveBeenCalled();
  });

  it("renders ordered text and images once when a snapshot repeats an image reference", () => {
    const asset: ChatAttachment = { id: "generated", origin: "generated", kind: "image", original_filename: "生成图片.png", parse_status: "parsed" };
    const mixed: ChatMessage = { ...assistantMessage("前言\n后记"), payload: { agent: { provider: "responses", platform: "local", rounds: 1, status: "done", events: [], assets: [asset], output_blocks: [{ type: "text", text: "前言" }, { type: "image", asset_id: asset.id }, { type: "image", asset_id: asset.id }, { type: "text", text: "后记" }] } } };
    const p = renderChat([message, mixed], { onLoadAttachment: vi.fn() });
    expect(screen.queryByRole("button", { name: "编辑文档" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "复制图片" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /复制文字|复制回答/ })).not.toBeInTheDocument();
    expect(screen.getAllByText("前言")).toHaveLength(1);
    expect(screen.getAllByText("后记")).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "预览 生成图片.png" })).toHaveLength(1);
    const output = p.view.container.querySelector(".message-image-output")!;
    expect([...output.children].map(child => child.tagName)).toEqual(["DIV", "FIGURE", "DIV"]);
  });

  it("阅读详情按文件区分完整、片段和未提供正文，展示原名并允许打开原件", () => {
    const attachments = ["简历.pdf", "岗位说明.docx", "扫描件.pdf"].map((original_filename, index) => ({
      id: String(index), original_filename, kind: "document" as const, parse_status: "parsed" as const, source_revision: "v1"
    }));
    const answer: ChatMessage = { ...assistantMessage("已对照岗位要求"), payload: { agent: {
      provider: "test", platform: "local", rounds: 1, status: "done", events: [], attachment_readings: [
        { attachment_id: "0", source_revision: "v1", status: "full", excerpt_count: 2, page_count: 2 },
        { attachment_id: "1", source_revision: "v1", status: "partial", excerpt_count: 3, incomplete: true },
        { attachment_id: "2", source_revision: "v1", status: "unavailable", excerpt_count: 0 }
      ]
    } } };
    renderChat([{ ...message, payload: { attachments } }, answer], { onLoadAttachment: vi.fn().mockResolvedValue({ file: new Blob() }) });
    const summary = screen.getByText("附件阅读范围 · 3 份");
    expect(summary.closest("details")).not.toHaveAttribute("open");
    fireEvent.click(summary);
    expect(screen.getByText("已提供完整正文 · 2 页")).toBeVisible();
    expect(screen.getByText("已提供 3 个片段 · 解析不完整")).toBeVisible();
    expect(screen.getByText("未提供正文")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "打开原件 岗位说明.docx" }));
    expect(screen.getByRole("dialog", { name: "岗位说明.docx 预览" })).toBeVisible();
  });

  it("最新的附件规划失败可在原会话重试", () => {
    const retryAttachment = vi.fn();
    const question: ChatMessage = { ...message, payload: { attachments: [
      { id: "a", kind: "document", parse_status: "parsed", original_filename: "简历.pdf", source_revision: "v1" }
    ] } };
    const failed: ChatMessage = { ...assistantMessage("分析超时"), payload: { agent: {
      provider: "test", platform: "local", rounds: 0, status: "failed", error: { code: "request_timeout", message: "超时", retryable: true },
      events: [{ round: 0, tool_call_id: "agent-plan", tool_name: "agent_planner", status: "failed", message: "超时" }]
    } } };
    const messages = [question, failed];
    const props = renderChat(messages, { revisions: { current: 1, groups: [], messages, retryAttachment, select: vi.fn(), load: vi.fn(), branch: vi.fn(), save: vi.fn() } });
    fireEvent.click(screen.getByRole("button", { name: "用原附件重试" }));
    expect(retryAttachment).toHaveBeenCalledWith(question, failed.id);
    expect(props.onRegenerate).not.toHaveBeenCalled();
  });

  it("replaces the image-slot animation with the image preview in the same result container", async () => {
    const imageEvent = { round: 1, tool_call_id: "image-1", tool_name: "image_generation", status: "running", message: "正在生成图片" };
    const pending: ChatMessage = { ...assistantMessage("", -1), payload: { agent: { provider: "images", platform: "local", rounds: 1, status: "done", events: [imageEvent] } } };
    const props = renderChat([message, pending], { chatBusy: true });
    const output = screen.getByRole("region", { name: "输出结果" });
    expect(output).toHaveClass("message-image-output");
    expect(output).not.toHaveClass("message-dialog", "message-result");
    expect(screen.getByRole("status", { name: "正在生成图片" }).parentElement).toBe(output);
    expect(props.view.container.querySelector(".run-process")).toBeNull();
    const asset: ChatAttachment = { id: "generated", origin: "generated", kind: "image", original_filename: "生成图片.png", parse_status: "parsed", width: 1402, height: 1122 };
    const done: ChatMessage = { ...assistantMessage(""), payload: { agent: { ...pending.payload!.agent!, events: [{ ...imageEvent, status: "done", message: "已生成 1 张图片" }], assets: [asset] } } };
    props.view.rerender(<ChatWorkspace {...props} messages={[message, done]} chatBusy={false} />);
    await waitFor(() => expect(screen.getByRole("figure", { name: "模型生成图片" })).toBeVisible());
    expect(screen.queryByRole("status", { name: "正在生成图片" })).not.toBeInTheDocument();
    const completedOutput = screen.getByRole("region", { name: "输出结果" });
    expect(screen.queryByRole("button", { name: "重新生成回答" })).not.toBeInTheDocument();
    expect(completedOutput).toHaveClass("message-image-output");
    expect(completedOutput).not.toHaveClass("message-dialog", "message-result");
    expect(screen.getByRole("figure", { name: "模型生成图片" }).parentElement).toBe(completedOutput);
    expect(completedOutput.querySelector(".generated-image-preview")).not.toBeNull();
    expect(completedOutput.querySelector(".chat-history-attachment")).toBeNull();
  });
  it("keeps completed copy visible during image generation and if the image outcome is uncertain", async () => {
    const text = "独立完成的活动文案";
    const event = { round: 2, tool_call_id: "image-mixed", tool_name: "image_generation", status: "running", message: "正在生成图片" };
    const agent: AgentRunResult = { provider: "text", platform: "local", rounds: 2, status: "done", events: [event] };
    const pending = { ...assistantMessage(text, -12), payload: { agent } };
    const props = renderChat([message, pending], { chatBusy: true });
    const output = screen.getByRole("region", { name: "输出结果" });
    expect(within(output).getByText(text)).toBeVisible();
    expect(within(output).getByRole("status", { name: "正在生成图片" })).toBeVisible();
    const error = { code: "image_generation_uncertain", message: "请核对服务记录", retryable: false };
    const failed: ChatMessage = { ...assistantMessage(`${text}\n\n图片部分：${error.message}`), payload: { agent: {
      ...agent, status: "failed", error, events: [{ ...event, status: "failed", message: error.message }]
    } } };
    props.view.rerender(<ChatWorkspace {...props} messages={[message, failed]} chatBusy={false} />);
    expect(screen.getByText(text)).toBeVisible();
    expect(await screen.findByText(`图片部分：${error.message}`)).toBeVisible();
    expect(screen.queryByRole("button", { name: /重试回答|重新生成回答/ })).not.toBeInTheDocument();
  });

  it("opens image saving without altering the composer draft", async () => {
    const asset: ChatAttachment = { id: "generated", origin: "generated", kind: "image", original_filename: "生成图片.png", parse_status: "parsed" };
    const pure: ChatMessage = { ...assistantMessage(""), payload: { agent: { provider: "responses", platform: "local", rounds: 1, status: "done", events: [], assets: [asset], output_blocks: [{ type: "image", asset_id: asset.id }] } } };
    const load = vi.fn().mockResolvedValue({ message_id: 12, snapshot: "a".repeat(64), incomplete: false, artifacts: [{ selector: `asset:${asset.id}`, kind: "image", filename: asset.original_filename, mime_type: "image/png", asset, can_index: false }] });
    const p = renderChat([message, pure], { onLoadResults: load, onSaveResult: vi.fn() });
    const input = screen.getByRole("textbox", { name: "输入消息" });
    fireEvent.change(input, { target: { value: "未发送草稿" } });
    fireEvent.click(screen.getByLabelText("保存图片"));
    fireEvent.click(screen.getByRole("button", { name: "保存到文件库" }));
    expect(await screen.findByRole("dialog", { name: "保存图片到文件库" })).toBeInTheDocument();
    expect(load).toHaveBeenCalledWith(12, expect.any(AbortSignal));
    fireEvent.click(screen.getByRole("button", { name: "关闭成果" }));
    expect(input).toHaveValue("未发送草稿");
    expect(p.onSend).not.toHaveBeenCalled();
  });

  it("does not show a result button below text answers even when result services are available", () => {
    const load = vi.fn();
    renderChat([message, assistantMessage("完整回答")], { onLoadResults: load, onSaveResult: vi.fn() });
    expect(screen.queryByRole("button", { name: "查看与保存成果" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制回答" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "重新生成回答" })).toBeEnabled();
    expect(load).not.toHaveBeenCalled();
  });

  it("does not expose final-result actions on an optimistic streaming response", () => {
    const load = vi.fn();
    renderChat([message, assistantMessage("生成中", -12)], { chatBusy: true, onLoadResults: load });
    expect(screen.queryByRole("button", { name: "查看与保存成果" })).not.toBeInTheDocument();
    expect(load).not.toHaveBeenCalled();
  });

  it("shows an image failure once without offering a fresh paid retry or an error-only artifact", () => {
    const error = "当前连接暂不支持生成图片。你可以继续聊天。";
    const failed = { ...assistantMessage(error), payload: { agent: {
      provider: "responses", platform: "local", rounds: 1, status: "failed" as const,
      error: { code: "image_generation_unsupported", message: error, retryable: false },
      events: [{ round: 1, tool_name: "image_generation", tool_call_id: "image-test", status: "failed", message: error }]
    } } };
    renderChat([message, failed], { onLoadResults: vi.fn(), currentModelName: "grok-4.7" });
    expect(screen.getAllByText(error)).toHaveLength(1);
    expect(screen.getByText("未生成图片")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查看与保存成果" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /重试回答|重新生成回答/ })).not.toBeInTheDocument();
    expect(screen.queryByText("服务不可用")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("消息发送失败")).not.toBeInTheDocument();
  });

  it("shows the backend's uncertain-write guidance once during streaming and after the terminal snapshot", async () => {
    const guidance = "上次写入是否完成尚不确定。请先在文件库核对目标记录，确认缺失后再单独提交。";
    const event = { round: 1, tool_name: "propose_library_knowledge", tool_call_id: "write-1", status: "blocked", message: guidance, data: { uncertain_previous_execution: true } };
    const agent: AgentRunResult = { provider: "test", platform: "local", rounds: 1, status: "done", events: [event] };
    const props = renderChat([message, { ...assistantMessage(guidance, -12), payload: { agent } }], { chatBusy: true });
    expect(screen.getAllByText(guidance)).toHaveLength(1);
    const persisted = { ...assistantMessage(guidance), payload: { agent: { ...agent, status: "failed" as const, error: { code: "tool_execution_uncertain", message: guidance, retryable: false } } } };
    props.view.rerender(<ChatWorkspace {...props} messages={[message, persisted]} chatBusy={false} />);
    expect(await screen.findByText("写入结果待核对")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.getByText("已阻止重复写入")).toBeVisible();
    expect(screen.getAllByText(guidance)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /重试|重新生成|继续执行/ })).not.toBeInTheDocument();
  });

  it("replaces the generic retry instruction in a legacy uncertain-write answer", () => {
    const oldError = "上次本地写工具执行被中断，结果状态不确定，系统不会自动重放";
    renderChat([message, { ...assistantMessage(`${oldError}。本次执行已终止，请处理后重新提问。`), payload: { agent: {
      provider: "test", platform: "local", rounds: 1, status: "failed", error: { code: "tool_execution_uncertain", message: oldError, retryable: false },
      events: [{ round: 1, tool_name: "propose_library_knowledge", tool_call_id: "write-old", status: "blocked", message: oldError, data: { uncertain_previous_execution: true } }]
    } } }]);
    const output = screen.getByRole("region", { name: "输出结果" });
    expect(output).toHaveTextContent("待确认和已确认知识");
    expect(output).toHaveTextContent("只有确认缺失时");
    expect(screen.queryByText(/处理后重新提问/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /重试|重新生成/ })).not.toBeInTheDocument();
  });

  it("retains unpersisted send failures without marking the chat model unavailable", () => {
    renderChat([message], { sendError: "消息流连接中断", currentModelName: "grok-4.7", retryDraft: {
      content: "原始问题", attachmentIds: [], visionAttachmentIds: [], webSearch: false,
      webSearchTopic: "auto", webSearchSourcePreference: "none", reason: "send_failed"
    } });
    expect(screen.getByLabelText("消息发送失败")).toHaveTextContent("消息流连接中断");
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
    expect(screen.queryByText("服务不可用")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "去设置模型" })).not.toBeInTheDocument();
  });

  it.each(["page", "dock"] as const)("returns to latest from the message overlay without changing the %s composer draft", (density) => {
    const p = renderChat([message, assistantMessage("已有回答")], { density });
    const viewport = screen.getByRole("log");
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1500 });
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 300 });
    const input = screen.getByRole("textbox", { name: "输入消息" });
    fireEvent.change(input, { target: { value: "尚未发送的草稿" } });
    viewport.scrollTop = 217;
    fireEvent.scroll(viewport);
    const jump = screen.getByRole("button", { name: "回到最新" });
    expect(jump.querySelector(".lucide-arrow-down")).toHaveAttribute("aria-hidden", "true");
    const surface = viewport.closest(".chat-thread-surface");
    expect(jump.closest(".chat-thread-overlay")?.parentElement).toBe(surface?.parentElement);
    expect(surface?.contains(jump)).toBe(false);
    p.view.rerender(<ChatWorkspace {...p} messages={[message, assistantMessage("已有回答，追加内容")]} />);
    expect(viewport.scrollTop).toBe(217);
    fireEvent.click(screen.getByRole("button", { name: "有新内容 · 回到最新" }));
    expect(viewport.scrollTop).toBe(1500);
    expect(input).toHaveValue("尚未发送的草稿");
    expect(p.onSend).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /回到最新/ })).not.toBeInTheDocument();
  });

  it("appends continuous transcripts while listening and stops without sending or a status banner", async () => {
    const originalNavigator = window.navigator;
    const stop = vi.fn();
    voiceCaptureMocks.supported = true;
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] }) } });
    try {
      const session = { close: vi.fn().mockResolvedValue(undefined), finish: vi.fn().mockResolvedValue([]), accept: vi.fn().mockResolvedValueOnce([{ segmentId: 0, revision: 1, text: "第一自", final: false }]).mockResolvedValueOnce([{ segmentId: 0, revision: 2, text: "第一句。", final: true }]).mockResolvedValueOnce([{ segmentId: 1, revision: 1, text: "第二句。", final: true }]) };
      const voiceInput = { prepare: vi.fn().mockResolvedValue(undefined), open: vi.fn().mockResolvedValue(session) };
      const p = renderChat([], { voiceInput });
      fireEvent.change(screen.getByRole("textbox", { name: "输入消息" }), { target: { value: "原有草稿" } });
      fireEvent.click(screen.getByRole("button", { name: "语音输入" }));
      await waitFor(() => expect(voiceInput.open).toHaveBeenCalledOnce());
      const recording = screen.getByRole("button", { name: "停止语音输入" });
      expect(recording).toHaveTextContent(/^$/);
      expect(recording).toHaveAttribute("aria-pressed", "true");
      expect(recording).not.toHaveAttribute("title");
      expect(recording.querySelector(".composer-voice-wave")).toBeInTheDocument();
      act(() => voiceCaptureMocks.onLevel?.(0.75));
      expect(recording.querySelector(".composer-voice-icon")).toHaveStyle("--voice-level: 0.75");
      await act(async () => voiceCaptureMocks.emit?.(new Blob(["first"], { type: "audio/wav" })));
      expect(screen.getByRole("textbox", { name: "输入消息" })).toHaveValue("原有草稿第一自");
      expect(stop).not.toHaveBeenCalled();
      await act(async () => voiceCaptureMocks.emit?.(new Blob(["revision"], { type: "audio/wav" })));
      expect(screen.getByRole("textbox", { name: "输入消息" })).toHaveValue("原有草稿第一句。");
      await act(async () => voiceCaptureMocks.emit?.(new Blob(["second"], { type: "audio/wav" })));
      expect(screen.getByRole("textbox", { name: "输入消息" })).toHaveValue("原有草稿第一句。第二句。");
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(screen.getByRole("textbox", { name: "输入消息" })).toHaveAttribute("aria-describedby", "composer-input-hint");
      fireEvent.click(screen.getByRole("button", { name: "停止语音输入" }));
      expect(screen.getByRole("button", { name: "语音输入" })).toHaveAttribute("aria-pressed", "false");
      expect(recording).toHaveAttribute("aria-pressed", "false");
      expect(recording).toHaveTextContent(/^$/);
      expect(recording.querySelector(".composer-voice-wave")).not.toBeInTheDocument();
      expect(recording.querySelector(".composer-voice-icon")).toHaveStyle("--voice-level: 0");
      expect(stop).toHaveBeenCalled();
      await act(async () => voiceCaptureMocks.emit?.(new Blob(["late"])));
      expect(session.accept).toHaveBeenCalledTimes(3);
      expect(session.close).toHaveBeenCalled();
      expect(screen.getByRole("textbox", { name: "输入消息" })).toHaveValue("原有草稿第一句。第二句。");
      expect(p.onSend).not.toHaveBeenCalled();
    } finally { cleanup(); vi.stubGlobal("navigator", originalNavigator); voiceCaptureMocks.supported = false; }
  });

  it("keeps only the icon state while preparing and can cancel preparation immediately", async () => {
    const originalNavigator = window.navigator;
    voiceCaptureMocks.supported = true;
    const getUserMedia = vi.fn();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    let ready!: () => void;
    const prepare = new Promise<void>(resolve => { ready = resolve; });
    const voiceInput = { prepare: vi.fn().mockReturnValue(prepare), open: vi.fn() };
    try {
      const p = renderChat([], { voiceInput });
      fireEvent.click(screen.getByRole("button", { name: "语音输入" }));
      const button = screen.getByRole("button", { name: "停止语音输入" });
      expect(button).toHaveTextContent(/^$/);
      expect(button).toHaveAttribute("aria-pressed", "true");
      expect(p.view.container.querySelector("#composer-voice-feedback")).not.toBeInTheDocument();
      expect(screen.queryByText(/准备中|启动中|停止转录|下载.*%/)).not.toBeInTheDocument();
      fireEvent.click(button);
      expect(button).toHaveAttribute("aria-pressed", "false");
      expect(button).toHaveAttribute("aria-pressed", "false");
      await act(async () => ready());
      expect(voiceInput.open).not.toHaveBeenCalled();
    } finally { cleanup(); vi.stubGlobal("navigator", originalNavigator); voiceCaptureMocks.supported = false; }
  });

  it("resets the icon on failure without adding visible prompts or tooltips", async () => {
    renderChat([]);
    fireEvent.click(screen.getByRole("button", { name: "语音输入" }));
    const button = screen.getByRole("button", { name: "语音输入" });
    expect(button).toHaveAttribute("aria-description", expect.stringContaining("不支持录音"));
    expect(button).toHaveTextContent(/^$/);
    expect(button).toHaveAttribute("aria-pressed", "false");
    expect(button).not.toHaveAttribute("title");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "输入消息" })).toHaveAttribute("aria-describedby", "composer-input-hint");
  });

  it("adds every selected file until the eight-file limit", async () => {
    const p = renderChat([]);
    let count = 0;
    p.onUploadAttachment.mockImplementation(async (file: File) => ({ id: `file-${++count}`, kind: "document" as const, original_filename: file.name, parse_status: "parsed" as const }));
    const files = ["一.txt", "二.txt", "三.txt"].map((name) => new File(["正文"], name, { type: "text/plain" }));
    const picker = p.view.container.querySelector<HTMLInputElement>("input[type=file]")!;
    expect(picker.multiple).toBe(true);
    fireEvent.change(picker, { target: { files } });
    expect(await screen.findByRole("button", { name: "预览 一.txt" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "预览 二.txt" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "预览 三.txt" })).toBeInTheDocument();
    expect(p.onUploadAttachment).toHaveBeenCalledTimes(3);
  });

  it("asks about a selected passage, exports the conversation, and deletes one turn after confirmation", async () => {
    const onDeleteTurn = vi.fn().mockResolvedValue(undefined);
    const onExportConversation = vi.fn();
    const drafts = new Map<number, string>();
    const p = renderChat([message, assistantMessage("可以核对的句子")], { onDeleteTurn, onExportConversation, composerDrafts: drafts });
    const passage = screen.getByText("可以核对的句子");
    const range = document.createRange();
    range.selectNodeContents(passage);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    fireEvent.mouseUp(passage);
    const toolbar = screen.getByRole("toolbar", { name: "选中文本操作" });
    const quote = within(toolbar).getByRole("button", { name: "追问这段" });
    expect(quote.closest(".message-footer")).toBeNull();
    fireEvent.click(quote);
    expect(screen.getByRole("textbox", { name: "输入消息" })).toHaveValue("> 可以核对的句子\n\n针对这段：");
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "导出对话" }));
    expect(onExportConversation).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "删除这轮问答" }));
    const confirmation = within(screen.getByRole("dialog", { name: "删除这轮问答" })).getByRole("button", { name: "确认删除这轮问答" });
    expect(screen.getByRole("log").contains(confirmation)).toBe(false);
    expect(onDeleteTurn).not.toHaveBeenCalled();
    fireEvent.click(confirmation);
    expect(onDeleteTurn).toHaveBeenCalledWith(message.id);
  });

  it("keeps an unsaved draft across a refresh", () => {
    const drafts = new Map<number, string>();
    const onPersistComposerDrafts = vi.fn();
    const p = renderChat([message], { composerDrafts: drafts, onPersistComposerDrafts });
    fireEvent.change(screen.getByRole("textbox", { name: "输入消息" }), { target: { value: "还没发送" } });
    fireEvent(window, new Event("pagehide"));
    expect(drafts.get(conversation.id)).toBe("还没发送");
    expect(onPersistComposerDrafts).toHaveBeenCalled();
    p.view.unmount();
  });

  it("previews a pending document locally and keeps the same file identity after sending", async () => {
    const p = renderChat([]);
    const attachment = { id: "local-doc", kind: "document", original_filename: "资料.txt", parse_status: "parsed" } as const;
    p.onUploadAttachment.mockResolvedValue(attachment);
    const file = Object.assign(new File(["待发送的原文"], "资料.txt", { type: "text/plain" }), { arrayBuffer: async () => new TextEncoder().encode("待发送的原文").buffer });
    const picker = p.view.container.querySelector<HTMLInputElement>("input[type=file]")!;
    fireEvent.change(picker, { target: { files: [file] } });
    const preview = await screen.findByRole("button", { name: "预览 资料.txt" });
    expect(preview).toHaveTextContent(/^TXT\s*资料\.txt$/);
    preview.focus();
    fireEvent.click(preview);
    expect(await screen.findByText("待发送的原文")).toBeInTheDocument();
    expect(p.onSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "关闭附件预览" }));
    expect(preview).toHaveFocus();
    expect(screen.getByRole("button", { name: "移除 资料.txt" })).toBeInTheDocument();
    expect(p.onRemoveAttachment).not.toHaveBeenCalled();

    const content = "请查看资料";
    fireEvent.change(screen.getByRole("textbox", { name: "输入消息" }), { target: { value: content } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(p.onSend).toHaveBeenCalledWith(content, [attachment.id], [], false));
    await waitFor(() => expect(screen.queryByRole("group", { name: "待发送附件" })).not.toBeInTheDocument());
    p.view.rerender(<ChatWorkspace {...p} messages={[{ ...message, content, payload: { attachments: [attachment] } }]} />);
    const sent = await screen.findByRole("group", { name: "消息附件" });
    expect(within(sent).getByRole("button", { name: "预览 资料.txt" })).toHaveTextContent(/^TXT\s*资料\.txt$/);
    expect(within(sent).queryByRole("button", { name: "移除 资料.txt" })).not.toBeInTheDocument();
  });

  it("keeps the draft on removal failure and prevents sending until a retry finishes", async () => {
    const p = renderChat([]);
    p.onUploadAttachment.mockResolvedValue({ id: "remove-doc", kind: "document", original_filename: "待移除.txt", parse_status: "parsed" });
    const picker = p.view.container.querySelector<HTMLInputElement>("input[type=file]")!;
    fireEvent.change(picker, { target: { files: [new File(["正文"], "待移除.txt", { type: "text/plain" })] } });
    const remove = await screen.findByRole("button", { name: "移除 待移除.txt" });
    const input = screen.getByRole("textbox", { name: "输入消息" });
    const send = screen.getByRole("button", { name: "发送" });
    fireEvent.change(input, { target: { value: "尚未发送的草稿" } });

    let finishRemoval!: () => void;
    p.onRemoveAttachment.mockRejectedValueOnce(new Error("暂时无法移除"))
      .mockImplementationOnce(() => new Promise<void>(resolve => { finishRemoval = resolve; }));
    remove.focus();
    fireEvent.click(remove);
    await waitFor(() => expect(p.onAttachmentInvalid).toHaveBeenCalledWith("暂时无法移除"));
    expect(remove).toBeInTheDocument();
    expect(remove).toHaveFocus();
    expect(input).toHaveValue("尚未发送的草稿");
    expect(send).toBeEnabled();

    fireEvent.click(remove);
    expect(remove).toHaveAttribute("aria-busy", "true");
    expect(send).toBeDisabled();
    fireEvent.click(remove);
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    expect(p.onRemoveAttachment).toHaveBeenCalledTimes(2);
    expect(p.onSend).not.toHaveBeenCalled();
    await act(async () => finishRemoval());
    expect(remove).not.toBeInTheDocument();
    expect(input).toHaveFocus();
    expect(input).toHaveValue("尚未发送的草稿");
    expect(send).toBeEnabled();
  });

  it("opens sent attachments through the authenticated loader and closes on conversation change", async () => {
    const attached: ChatMessage = { ...message, payload: { attachments: [{ id: "history-doc", kind: "document", original_filename: "历史.txt", parse_status: "parsed" }] } };
    const p = renderChat([attached]);
    const load = vi.fn().mockResolvedValue({ file: { size: 10, arrayBuffer: async () => new TextEncoder().encode("历史原文").buffer } });
    p.view.rerender(<ChatWorkspace {...p} onLoadAttachment={load} />);
    fireEvent.click(screen.getByRole("button", { name: "预览 历史.txt" }));
    expect(await screen.findByText("历史原文")).toBeInTheDocument();
    expect(load.mock.calls[0][0].id).toBe("history-doc");
    p.view.rerender(<ChatWorkspace {...p} onLoadAttachment={load} currentConversationId={2} />);
    expect(screen.queryByRole("dialog", { name: "历史.txt 预览" })).not.toBeInTheDocument();
  });

  it("对话只显示联网开关，不提供设置入口", () => {
    const props = renderChat([message]);
    props.view.rerender(<ChatWorkspace {...props} webSearchEnabled webSearchOptions={{
      version: 1, enabled: true, topic: "auto", source_preference: "none", strategy: "required",
    }} />);
    expect(screen.queryByLabelText("联网设置")).toBeNull();
    expect(screen.getByLabelText("联网搜索")).toHaveTextContent("强制联网");
  });

  it("shows the session search toggle off and sends its explicit value on each new turn", async () => {
    const props = renderChat([message]);
    const toggle = screen.getByRole("button", { name: "联网搜索" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("button", { name: "搜索类别" })).not.toBeInTheDocument();
    async function send(content: string, enabled: boolean) {
      fireEvent.change(screen.getByRole("textbox", { name: "输入消息" }), { target: { value: content } });
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await waitFor(() => expect(props.onSend).toHaveBeenLastCalledWith(content, [], [], enabled));
    }
    await send("默认关闭", false);
    fireEvent.click(toggle);
    expect(props.onWebSearchChange).toHaveBeenLastCalledWith(true);
    props.view.rerender(<ChatWorkspace {...props} webSearchEnabled />);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    await send("查一下最新资讯", true);
    await send("再查另一条", true);
    fireEvent.click(toggle);
    expect(props.onWebSearchChange).toHaveBeenLastCalledWith(false);
    props.view.rerender(<ChatWorkspace {...props} webSearchEnabled={false} />);
    await send("只用现有资料", false);
  });

  it("leaves waiting-task search inheritance to the server", async () => {
    const pending: ChatMessage = { ...assistantMessage("请确认"), payload: { agent: { provider: "test", platform: "local", rounds: 1, status: "waiting_user", events: [] } } };
    const source: ChatMessage = { ...message, payload: { web_search_options: { version: 1, enabled: true, topic: "news", source_preference: "technical", provider: "tavily" } } };
    const props = renderChat([source, pending]);
    expect(screen.queryByLabelText("搜索类别")).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "输入消息" }), { target: { value: "继续" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(props.onSend).toHaveBeenCalledWith("继续", [], [], false));
  });

  it("does not add answer details or a model name from search metadata alone", () => {
    const answer: ChatMessage = { ...assistantMessage("测试回答"), payload: { agent: { provider: "test", platform: "local", rounds: 1, status: "done", events: [{ round: 1, tool_call_id: "search-1", tool_name: "search_public_web", status: "done", message: "检索完成", data: { search_metadata: { provider: "tavily", requested_topic: "auto", sent_topic: null, effective_topic: null, source_preference: "technical", warnings: [] } } }] } } };
    renderChat([message, answer]);
    expect(screen.queryByText(/服务实际类别/)).toBeNull();
    expect(screen.queryByRole("button", { name: "回答详情" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^回答模型：/)).not.toBeInTheDocument();
  });

  it("keeps the current model label while generating and provides a stop action", async () => {
    const props = renderChat([message], { chatBusy: true, currentModelName: "grok-4.7" });
    const model = screen.getByRole("button", { name: "切换模型，当前 grok-4.7" });
    expect(model).toHaveTextContent("grok-4.7");
    expect(model).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "停止生成" }));
    await waitFor(() => expect(props.onStop).toHaveBeenCalledOnce());
  });

  it("shows a pending stop without allowing a second request", () => {
    renderChat([message], { chatBusy: true, taskCancelBusy: true });
    expect(screen.getByRole("status")).toHaveTextContent("正在停止");
    expect(screen.getByRole("button", { name: "正在停止生成" })).toBeDisabled();
  });

  it("keeps a stopped process collapsed above the partial answer and allows reopening it", () => {
    const agent: AgentRunResult = { provider: "test", platform: "local", rounds: 1, status: "cancelled", events: [{ round: 1, tool_call_id: "search-1", tool_name: "search_library", status: "done", message: "已查阅项目资料" }] };
    const props = renderChat([message, { ...assistantMessage("已生成的部分内容"), payload: { agent } }]);
    const toggle = screen.getByRole("button", { name: "展开思考与执行过程" });
    const process = screen.getByRole("region", { name: "思考与执行过程" });
    const answer = within(screen.getByRole("log")).getByText("已生成的部分内容");
    expect(within(process).getByText("已停止")).toBeVisible();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(answer).toBeInTheDocument();
    expect(process.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(props.view.container.querySelector(".chat-run-status")).not.toBeInTheDocument();
    expect(process.querySelector(".spinning")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查看过程，打开研究详情" })).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(within(process).getByText("已查阅项目资料")).toBeVisible();
    expect(screen.queryByRole("complementary", { name: "来源详情" })).not.toBeInTheDocument();
  });

  it("uses the final result instead of treating a recovered tool failure as a failed answer", () => {
    const agent: AgentRunResult = { provider: "test", platform: "local", rounds: 2, status: "done", events: [{ round: 1, tool_call_id: "search-1", tool_name: "search_library", status: "failed", message: "该检索已改用其他策略" }] };
    renderChat([{ ...assistantMessage("已完成回答"), payload: { agent } }]);
    expect(screen.queryByText("生成失败")).not.toBeInTheDocument();
  });

  it("shows failed results even when the service did not emit tool events", () => {
    const agent: AgentRunResult = { provider: "test", platform: "local", rounds: 0, status: "failed", events: [], error: { code: "service_error", message: "服务不可用", retryable: true } };
    renderChat([{ ...assistantMessage("服务不可用"), payload: { agent } }]);
    expect(screen.getByText("生成失败")).toBeInTheDocument();
    expect(screen.getAllByText("服务不可用")).toHaveLength(1);
  });

  it("preserves the draft without rendering a visible keyboard hint bar when focus moves through the tools", () => {
    const props = renderChat();
    const input = screen.getByRole("textbox", { name: "输入消息" });
    expect(props.view.container.querySelector(".composer-input-hint")).toBeNull();
    expect(input).toHaveAccessibleDescription(/Enter 发送 · Shift \+ Enter 换行/);
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "保留正在编辑的内容" } });
    expect(props.view.container.querySelector(".composer-input-hint")).toBeNull();
    const attachment = screen.getByRole("button", { name: "添加资料" });
    expect(within(screen.getByRole("group", { name: "输入选项" })).getByRole("button", { name: "添加资料" })).toBe(attachment);
    expect(attachment.textContent).toBe("");
    expect(attachment).toHaveAttribute("title", "添加资料");
    fireEvent.blur(input, { relatedTarget: attachment });
    fireEvent.focus(attachment);
    expect(props.view.container.querySelector(".composer-input-hint")).toBeNull();
    fireEvent.blur(attachment, { relatedTarget: document.body });
    expect(input).toHaveValue("保留正在编辑的内容");
  });

  it("keeps the character limit visible when a long draft is not focused", () => {
    const props = renderChat();
    const input = screen.getByRole("textbox", { name: "输入消息" });
    fireEvent.change(input, { target: { value: "字".repeat(180_001) } });
    expect(screen.getByText("180,001 / 200,000 字")).toHaveAttribute("role", "status");
    expect(props.view.container.querySelector(".composer-input-hint")).toBeInTheDocument();
    expect(input).toHaveAttribute("maxlength", "200000");
  });

  it("opens the real upload and library actions without changing or sending the draft", async () => {
    const props = renderChat();
    const input = screen.getByRole("textbox", { name: "输入消息" });
    const trigger = screen.getByRole("button", { name: "添加资料" });
    const fileInput = props.view.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const choose = vi.spyOn(fileInput, "click").mockImplementation(() => undefined);
    fireEvent.change(input, { target: { value: "已有草稿" } });

    act(() => trigger.focus());
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(choose).not.toHaveBeenCalled();
    const options = within(screen.getByRole("menu", { name: "资料选项" }));
    const upload = options.getByRole("menuitem", { name: "上传文件" });
    const library = options.getByRole("menuitem", { name: "打开文件库" });
    await waitFor(() => expect(upload).toHaveFocus());
    fireEvent.keyDown(upload, { key: "ArrowDown" });
    await waitFor(() => expect(library).toHaveFocus());
    fireEvent.keyDown(library, { key: "Escape" });
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "上传文件" }));
    expect(choose).toHaveBeenCalledOnce();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "打开文件库" }));
    expect(props.onOpenLibrary).toHaveBeenCalledOnce();
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(trigger);
    fireEvent.pointerDown(input);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(input).toHaveValue("已有草稿");
    expect(props.onSend).not.toHaveBeenCalled();

    fireEvent.click(trigger);
    props.view.rerender(<ChatWorkspace {...props} attachmentBusy />);
    expect(screen.getByRole("button", { name: "附件处理中" })).toBeDisabled();
    expect(screen.queryByRole("menu", { name: "资料选项" })).not.toBeInTheDocument();
  });

  it.each(["page", "dock"] as const)("keeps the model picker and send button but no kernel control in the %s composer", (density) => {
    const { view } = renderChat([message], { density, currentModelName: "grok-4.7" });
    const workspace = within(view.container);
    expect(workspace.getByRole("button", { name: "切换模型，当前 grok-4.7" })).toBeInTheDocument();
    expect(workspace.getByRole("button", { name: "发送" })).toBeInTheDocument();
    expect(workspace.queryByRole("button", { name: /内核|DeepSeek Harness/ })).not.toBeInTheDocument();
  });

  it("keeps a greeting focused on messages and one model picker", () => {
    const greeting = { ...assistantMessage("你好，有什么可以帮你？"), payload: { model_selection: {
      profile_id: "grok", connection_id: "local", profile_revision: 1, connection_revision: 1, model_name: "grok-4.7"
    } } };
    const props = renderChat([message, greeting]);
    props.view.rerender(<ChatWorkspace {...props} currentModelName="grok-4.7" defaultModelName="grok-4.7" modelConfigured />);
    expect(screen.getByRole("button", { name: "切换模型，当前 grok-4.7" })).toBeInTheDocument();
    expect(screen.getByLabelText("回答模型：grok-4.7")).toHaveTextContent("grok-4.7");
    expect(screen.queryByText(/生成模型：/)).not.toBeInTheDocument();
    expect(screen.queryByText("模型详情")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "来源详情" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "回答详情" })).not.toBeInTheDocument();
    for (const name of ["复制消息", "编辑消息", "复制回答", "重新生成回答"]) {
      expect(screen.getByRole("button", { name })).toHaveTextContent(/^$/);
    }
  });

  it("shows the historical answer model as plain text independently of the current model picker", () => {
    renderChat([{ ...assistantMessage("历史回答"), payload: { model_selection: {
      profile_id: "old", connection_id: "local", profile_revision: 2, connection_revision: 3, model_name: "历史模型"
    } } }], { currentModelName: "当前模型" });
    const label = screen.getByLabelText("回答模型：历史模型");
    expect(label).toHaveTextContent("历史模型");
    expect(label.closest("button")).toBeNull();
    expect(label.closest(".message-footer")).not.toBeNull();
    expect(screen.getByRole("button", { name: "切换模型，当前 当前模型" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "回答详情" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "回答详情" })).not.toBeInTheDocument();
  });

  it("does not repeat an error already present in the answer", () => {
    const errorMessage = "模型服务暂时不可用，请稍后重试。";
    renderChat([{ ...assistantMessage(errorMessage), payload: { agent: {
      provider: "test", platform: "local", rounds: 1, status: "failed",
      events: [{ round: 1, tool_call_id: "provider-1", tool_name: "model_provider", status: "failed", message: errorMessage }],
      error: { code: "model_service_error", message: errorMessage, retryable: true }
    } } }]);
    expect(within(screen.getByRole("log")).getAllByText(errorMessage)).toHaveLength(1);
    expect(screen.getByRole("region", { name: "思考与执行过程" })).not.toHaveTextContent("请先检查设置");
    expect(screen.getByRole("button", { name: "重试回答" })).toHaveTextContent(/^$/);
  });

  it("shows one failure prompt with settings, retry and the retained draft", () => {
    const draft: ChatRetryDraft = { content: "保留的问题", attachmentIds: [], visionAttachmentIds: [], webSearch: false, webSearchTopic: "auto", webSearchSourcePreference: "none", reason: "send_failed" };
    const props = renderChat([], { modelUnavailable: "服务暂时不可用", retryDraft: draft });
    const prompt = screen.getByRole("alert", { name: "模型服务不可用" });
    expect(props.view.container.querySelectorAll(".chat-retry-prompt")).toHaveLength(1);
    expect(screen.queryByText("上一条消息未发送成功")).not.toBeInTheDocument();
    fireEvent.click(within(prompt).getByRole("button", { name: "重试" }));
    expect(props.onRetry).toHaveBeenCalledWith(draft);
    fireEvent.click(within(prompt).getByRole("button", { name: "去设置模型" }));
    expect(props.onOpenModelSettings).toHaveBeenCalledOnce();
    fireEvent.click(within(prompt).getByText("查看保留的内容"));
    expect(within(prompt).getByText(draft.content)).toBeVisible();
  });

  it("shows the live activity and current task in one expanded message process", () => {
    const agent: AgentRunResult = { provider: "test", platform: "local", rounds: 1, status: "done", events: [{
      round: 1, tool_call_id: "search-1", tool_name: "search_library", status: "running", message: "正在查阅项目资料"
    }] };
    renderChat([message, { ...assistantMessage("", -1), payload: { agent } }], { chatBusy: true, latestAgent: agent });
    expect(screen.getByRole("status")).toHaveTextContent("正在查阅项目资料");
    const process = screen.getByRole("region", { name: "思考与执行过程" });
    const toggle = within(process).getByRole("button", { name: "展开思考与执行过程" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(within(screen.getByRole("list", { name: "任务过程" })).getByText("正在查阅项目资料")).toBeVisible();
    expect(process.closest(".message.assistant")).not.toBeNull();
    expect(process.closest(".chat-composer")).toBeNull();
    expect(screen.queryByRole("button", { name: "查看过程，打开研究详情" })).not.toBeInTheDocument();
  });

  it("shows only the execution model in the answer footer without routing diagnostics", () => {
    renderChat([message, { ...assistantMessage("最终回答"), payload: { model_selection: {
      profile_id: "execute", connection_id: "c", profile_revision: 1, connection_revision: 2,
      model_name: "默认模型", policy_version: 3,
      stage_selections: {
      classify: { model_name: "识别模型", selection_reason: "stage_role", capability_status: "satisfied" },
      plan: { model_name: "规划模型", selection_reason: "default_profile" },
        execute: { model_name: "执行模型", selection_reason: "explicit_profile", capability_status: "unverified" }
      }
    } } }]);
    expect(screen.getByLabelText("回答模型：执行模型")).toHaveTextContent("执行模型");
    expect(screen.queryByLabelText("回答模型：默认模型")).not.toBeInTheDocument();
    expect(screen.queryByText(/路由版本/)).not.toBeInTheDocument();
    expect(screen.queryByText(/意图识别：|任务规划：|本轮未调用/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "回答详情" })).not.toBeInTheDocument();
  });

  it("uses the recorded fallback answer model instead of the primary model", () => {
    renderChat([{ ...assistantMessage("备用模型的回答"), payload: { agent: {
      provider: "test", platform: "local", rounds: 1, status: "done", events: [],
      model_selection: {
        profile_id: "primary", connection_id: "c", profile_revision: 1, connection_revision: 1,
        model_name: "主模型", stage_selections: { execute: { model_name: "执行模型" } },
        fallback_used: true, answered_model_name: "备用模型"
      }
    } } }]);
    expect(screen.getByLabelText("回答模型：备用模型")).toHaveTextContent("备用模型");
    expect(screen.queryByText("主模型")).not.toBeInTheDocument();
    expect(screen.queryByText("执行模型")).not.toBeInTheDocument();
  });

  it("does not infer missing historical model records from the current picker", () => {
    renderChat([assistantMessage("未记录模型的旧回答")], { currentModelName: "当前模型" });
    expect(screen.queryByLabelText(/^回答模型：/)).not.toBeInTheDocument();
  });

  it("waits until generation finishes before showing the answer model", () => {
    renderChat([{ ...assistantMessage("生成中", -12), payload: { model_selection: {
      profile_id: "p", connection_id: "c", profile_revision: 1, connection_revision: 1, model_name: "执行模型"
    } } }], { chatBusy: true });
    expect(screen.queryByLabelText(/^回答模型：/)).not.toBeInTheDocument();
  });

  it("puts the model picker in the composer toolbar and reminds the user to configure a model", () => {
    const props = renderChat([message], { modelConfigured: false });
    fireEvent.click(screen.getByRole("button", { name: "未配置模型，去设置" }));
    expect(props.onOpenModelSettings).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: /切换模型/ })).not.toBeInTheDocument();
  });

  it("reports message copy success and clipboard failure", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    renderChat();
    fireEvent.click(screen.getByRole("button", { name: "复制消息" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "复制消息" })).toHaveAttribute("title", "已复制"));
    expect(screen.getByText("已复制")).toHaveClass("message-copy-feedback");
    expect(writeText).toHaveBeenCalledWith(message.content);
    writeText.mockRejectedValueOnce(new Error("denied"));
    fireEvent.click(screen.getByRole("button", { name: "复制消息" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "复制消息" })).toHaveAttribute("title", "复制失败，请检查权限或手动选择复制"));
    expect(screen.getByText("复制失败，请检查权限或手动选择复制")).toBeVisible();
  });

  it("shows progress until the answer is actually copied", async () => {
    let resolveCopy!: () => void;
    const writeText = vi.fn().mockReturnValue(new Promise<void>((resolve) => { resolveCopy = resolve; }));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const answer = "第一行回答\n第二行回答";
    renderChat([message, assistantMessage(answer)]);
    const copy = screen.getByRole("button", { name: "复制回答" });
    fireEvent.click(copy);
    expect(copy).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText("正在复制")).toBeVisible();
    fireEvent.click(copy);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(answer);
    await act(async () => resolveCopy());
    expect(copy).not.toHaveAttribute("aria-disabled");
    expect(screen.getByText("已复制")).toBeVisible();
  });

  it("asks the user to retry instead of overlapping two message copies", async () => {
    let resolveCopy!: () => void;
    const writeText = vi.fn().mockReturnValue(new Promise<void>((resolve) => { resolveCopy = resolve; }));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    renderChat([message, assistantMessage("助手回答")]);
    const copyMessage = screen.getByRole("button", { name: "复制消息" });
    const copyAnswer = screen.getByRole("button", { name: "复制回答" });
    fireEvent.click(copyMessage);
    fireEvent.click(copyAnswer);
    expect(await screen.findByText("正在复制其他消息，请稍后重试")).toBeVisible();
    expect(writeText).toHaveBeenCalledTimes(1);
    await act(async () => resolveCopy());
    expect(copyMessage).toHaveAttribute("title", "已复制");

    writeText.mockResolvedValueOnce(undefined);
    await act(async () => { fireEvent.click(copyAnswer); });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(writeText).toHaveBeenLastCalledWith("助手回答");
    expect(copyAnswer).toHaveAttribute("title", "已复制");
    expect(screen.getAllByText("已复制")).toHaveLength(2);
  });

  it("does not show an old copy result after the message changes", async () => {
    let resolveCopy!: () => void;
    const writeText = vi.fn().mockReturnValue(new Promise<void>((resolve) => { resolveCopy = resolve; }));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { view, ...props } = renderChat([message]);
    fireEvent.click(screen.getByRole("button", { name: "复制消息" }));
    expect(screen.getByText("正在复制")).toBeVisible();
    view.rerender(<ChatWorkspace {...props} messages={[{ ...message, content: "修改后的消息" }]} />);
    await act(async () => resolveCopy());
    expect(screen.queryByText("已复制")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制消息" })).toHaveAttribute("title", "复制消息");
  });

  it("edits a long replacement in a single input and cancels without sending", async () => {
    const props = renderChat([message, assistantMessage("原回答")]);
    fireEvent.click(screen.getByRole("button", { name: "编辑消息" }));
    const editor = await screen.findByRole("textbox", { name: "编辑消息" });
    expect(editor).toHaveAttribute("maxlength", "200000");
    const editForm = editor.closest<HTMLFormElement>(".message-edit-composer")!;
    expect(editor).toHaveValue(message.content);
    expect(editForm.children).toHaveLength(3);
    for (const button of within(editForm).getAllByRole("button")) {
      expect(button.textContent).toBe("");
    }
    expect(screen.queryByText("将替换本条消息及后续消息，并重新生成回复")).not.toBeInTheDocument();
    fireEvent.change(editor, { target: { value: "长消息".repeat(500) } });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(props.onEdit).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "编辑消息" })).not.toBeInTheDocument());
    expect(within(screen.getByRole("log")).getByText(message.content)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "编辑消息" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "编辑消息" }), { target: { value: "长消息".repeat(500) } });
    fireEvent.click(screen.getByRole("button", { name: "保存并重新生成" }));
    await waitFor(() => expect(props.onEdit).toHaveBeenCalledWith(message.id, "长消息".repeat(500)));
  });

  it("describes regeneration scope and regenerates from the matching user message", async () => {
    const props = renderChat([message, assistantMessage("原回答")]);
    const regenerate = screen.getByRole("button", { name: "重新生成回答" });
    expect(regenerate).toHaveAccessibleDescription("重新生成将替换本轮及后续消息");
    expect(screen.getByText("重新生成将替换本轮及后续消息")).toHaveClass("sr-only");
    expect(regenerate).toHaveAttribute("title", "重新生成，将替换本轮及后续消息");
    fireEvent.click(regenerate);
    await waitFor(() => expect(props.onRegenerate).toHaveBeenCalledWith(message.id));
  });

  it("copies complete long code and expands its preview", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const code = Array.from({ length: 30 }, (_, i) => `print(${i})`).join("\n");
    renderChat([assistantMessage(["```python", code, "```"].join("\n"))]);
    expect(screen.getByText("python")).toBeInTheDocument();
    const expand = screen.getByRole("button", { name: /展开完整代码/ });
    expect(expand).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(expand);
    expect(screen.getByRole("button", { name: "收起代码" })).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: "复制" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${code}\n`));
    const copied = await screen.findByRole("button", { name: "已复制" });
    writeText.mockRejectedValueOnce(new Error("clipboard denied"));
    fireEvent.click(copied);
    await waitFor(() => expect(screen.getByRole("button", { name: "复制失败，请重试" })).toBeInTheDocument());
  });

  it("restores each conversation's text draft and keeps new conversations empty", () => {
    const { view, ...props } = renderChat();
    const input = screen.getByRole("textbox", { name: "输入消息" });
    fireEvent.change(input, { target: { value: "项目一的未发送草稿" } });
    view.rerender(<ChatWorkspace {...props} currentConversationId={2} />);
    expect(input).toHaveValue("");
    fireEvent.change(input, { target: { value: "项目二的未发送草稿" } });
    view.rerender(<ChatWorkspace {...props} currentConversationId={1} />);
    expect(input).toHaveValue("项目一的未发送草稿");
    view.rerender(<ChatWorkspace {...props} currentConversationId={2} />);
    expect(input).toHaveValue("项目二的未发送草稿");
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("keeps a session draft across workspace unmounts without browser storage", () => {
    const { view, ...props } = renderChat();
    const drafts = new Map<number, string>();
    view.rerender(<ChatWorkspace {...props} composerDrafts={drafts} />);
    fireEvent.change(screen.getByRole("textbox", { name: "输入消息" }), { target: { value: "离开工作区再回来" } });
    view.unmount();
    render(<ChatWorkspace {...props} composerDrafts={drafts} />);
    expect(screen.getByRole("textbox", { name: "输入消息" })).toHaveValue("离开工作区再回来");
  });

  it("opens rename for the displayed conversation from its title", () => {
    const props = renderChat([message], { density: "page" });
    fireEvent.click(screen.getByRole("button", { name: "重命名对话：" + conversation.title }));
    expect(props.onRenameConversation).toHaveBeenCalledWith(conversation);
  });

  it("places history before the title and keeps low-frequency actions in the more menu", async () => {
    const onExportConversation = vi.fn();
    const props = renderChat([message, assistantMessage("回答")], { density: "page", onExportConversation });
    const header = screen.getByLabelText("对话操作栏");
    const history = within(header).getByRole("button", { name: "对话记录" });
    const title = within(header).getByRole("button", { name: "重命名对话：" + conversation.title });
    expect(history.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const tools = within(screen.getByRole("toolbar", { name: "对话操作" }));
    // 分屏编辑与左侧导航的“工作台”首页区分命名。
    expect(tools.getByRole("button", { name: "分屏编辑" })).toHaveTextContent("分屏编辑");
    expect(tools.queryByRole("button", { name: /工作台/ })).not.toBeInTheDocument();
    expect(tools.queryByRole("button", { name: "导出对话" })).not.toBeInTheDocument();
    fireEvent.click(tools.getByRole("button", { name: "更多操作" }));
    const menu = await screen.findByRole("menu", { name: "更多对话操作" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "重命名对话" }));
    expect(props.onRenameConversation).toHaveBeenCalledWith(conversation);
    fireEvent.click(tools.getByRole("button", { name: "更多操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "导出对话" }));
    expect(onExportConversation).toHaveBeenCalledOnce();
  });

  it("recalls only the latest submitted question into an empty composer", () => {
    const props = renderChat([message, assistantMessage("答复"), { ...message, id: 13, content: "下一问" }]);
    const input = screen.getByRole("textbox", { name: "输入消息" });
    fireEvent.keyDown(input, { key: "ArrowUp", isComposing: true });
    fireEvent.keyDown(input, { key: "ArrowUp", shiftKey: true });
    expect(input).toHaveValue("");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input).toHaveValue("下一问");
    fireEvent.change(input, { target: { value: "我的草稿" } });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input).toHaveValue("我的草稿");
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("does not recall a question during generation", () => {
    renderChat([message], { chatBusy: true });
    const input = screen.getByRole("textbox", { name: "输入消息" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input).toHaveValue("");
  });

  it("shows the file hint only for files and clears it on exit", () => {
    renderChat();
    const input = screen.getByRole("textbox", { name: "输入消息" });
    fireEvent.dragOver(input, { dataTransfer: { types: ["text/plain"] } });
    expect(screen.queryByText("松开添加图片或文档")).toBeNull();
    fireEvent.dragEnter(input, { dataTransfer: { types: ["Files"] } });
    expect(screen.getByText("松开添加图片或文档")).toBeVisible();
    fireEvent.dragLeave(input);
    expect(screen.queryByText("松开添加图片或文档")).toBeNull();
  });

  it("grows and shrinks the editor, scrolls tall content, and preserves long code input", async () => {
    renderChat();
    const input = screen.getByRole("textbox", { name: "输入消息" });
    const text = "const value = 123;\n".repeat(100);
    Object.defineProperty(input, "scrollHeight", { configurable: true, value: 400 });
    fireEvent.change(input, { target: { value: text } });
    expect(input).toHaveValue(text);
    expect(input).toHaveAttribute("maxlength", "200000");
    // Height measurement is coalesced into the next animation frame; text still updates immediately.
    await waitFor(() => {
      expect(Number.parseFloat((input as HTMLTextAreaElement).style.height)).toBeLessThanOrEqual(200);
      expect(Number.parseFloat((input as HTMLTextAreaElement).style.height)).toBeGreaterThanOrEqual(180);
      expect((input as HTMLTextAreaElement).style.overflowY).toBe("auto");
    });
    Object.defineProperty(input, "scrollHeight", { configurable: true, value: 70 });
    fireEvent.change(input, { target: { value: "缩短的输入" } });
    expect(input).toHaveValue("缩短的输入");
    await waitFor(() => expect(input).toHaveStyle({ height: "70px", overflowY: "hidden" }));
    expect(input).toHaveAccessibleDescription(/Enter 发送 · Shift \+ Enter 换行/);
  });

  it("waits for attachment processing and does not submit an IME confirmation or Shift+Enter", () => {
    const { view, ...props } = renderChat();
    const input = screen.getByRole("textbox", { name: "输入消息" });
    fireEvent.change(input, { target: { value: "中文输入确认" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(props.onSend).not.toHaveBeenCalled();
    view.rerender(<ChatWorkspace {...props} attachmentBusy />);
    expect(screen.getByRole("button", { name: /^发送$/ })).toBeDisabled();
    fireEvent.submit(input.closest("form")!);
    expect(props.onSend).not.toHaveBeenCalled();
    expect(input).toHaveValue("中文输入确认");
  });

  beforeEach(() => {
    mermaidMocks.initialize.mockClear();
    mermaidMocks.render.mockReset();
    mermaidMocks.render.mockResolvedValue({
      svg: '<svg data-rendered-mermaid="true" viewBox="0 0 100 60"></svg>'
    });
  });

  afterEach(cleanup);

  it("imports a matching home analysis draft once without sending it", async () => {
    const consumed = vi.fn();
    const draft = { id: "home-1", conversationId: 1, content: "请分析这条资讯，来源：https://example.com/news" };
    const p = renderChat([], { composerDraft: draft, onComposerDraftConsumed: consumed });
    const input = screen.getByRole("textbox", { name: "输入消息" });
    await waitFor(() => expect(input).toHaveValue(draft.content));
    expect(consumed).toHaveBeenCalledOnce();
    expect(p.onSend).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "我编辑后的问题" } });
    p.view.rerender(<ChatWorkspace {...p} composerDraft={draft} />);
    expect(input).toHaveValue("我编辑后的问题");
    expect(consumed).toHaveBeenCalledOnce();
  });

  it("preserves existing text until the user chooses to import a draft", async () => {
    const p = renderChat([]);
    const input = screen.getByRole("textbox", { name: "输入消息" });
    fireEvent.change(input, { target: { value: "未发送的原问题" } });
    const consumed = vi.fn();
    const draft = { id: "home-2", conversationId: 2, content: "资讯分析草稿" };
    p.view.rerender(<ChatWorkspace {...p} composerDraft={draft} onComposerDraftConsumed={consumed} />);
    expect(input).toHaveValue("未发送的原问题");
    expect(screen.queryByLabelText("资讯分析草稿")).not.toBeInTheDocument();
    p.view.rerender(<ChatWorkspace {...p} currentConversationId={2} />);
    expect(input).toHaveValue("");
    fireEvent.change(input, { target: { value: "未发送的原问题" } });
    p.view.rerender(<ChatWorkspace {...p} currentConversationId={2} composerDraft={draft} onComposerDraftConsumed={consumed} />);
    expect(input).toHaveValue("未发送的原问题");
    expect(consumed).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "替换为资讯草稿" }));
    await waitFor(() => expect(input).toHaveValue("资讯分析草稿"));
    expect(consumed).toHaveBeenCalledOnce();
    expect(p.onSend).not.toHaveBeenCalled();
  });

  it("opens an attached question directly as a branch draft instead of submitting text alone", async () => {
    const original = { ...message, payload: { attachments: [{ id: "old", kind: "document", original_filename: "原件.txt", parse_status: "parsed" } as const] } };
    const p = renderChat([original]);
    const branch = vi.fn();
    p.view.rerender(<ChatWorkspace {...p} messages={[original]} revisions={{
      current: 1, messages: [original], groups: [], load: vi.fn(), select: vi.fn(), save: vi.fn(), branch,
    }} />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑消息" }));
    expect(branch).toHaveBeenCalledWith(original.id, original.content, true);
    expect(p.onSend).not.toHaveBeenCalled();
  });

  it("removes and appends branch files while preserving image consent on send", async () => {
    const p = renderChat([], { libraryAttachments: { conversationId: 1, attachments: [
      { id: "copy", kind: "document", original_filename: "副本.txt", parse_status: "parsed" },
      { id: "photo", kind: "image", original_filename: "配图.png", parse_status: "parsed", vision_status: "consented" },
    ] } });
    p.view.rerender(<ChatWorkspace {...p} libraryAttachments={null} />);
    const remove = await screen.findByRole("button", { name: "移除 副本.txt" });
    fireEvent.click(remove);
    await waitFor(() => expect(remove).not.toBeInTheDocument());
    expect(p.onRemoveAttachment).toHaveBeenCalledWith("copy");
    p.onUploadAttachment.mockResolvedValue({ id: "new", kind: "document", original_filename: "新增.txt", parse_status: "parsed" });
    fireEvent.change(p.view.container.querySelector("input[type=file]")!, { target: { files: [new File(["正文"], "新增.txt", { type: "text/plain" })] } });
    await screen.findByRole("button", { name: "移除 新增.txt" });
    fireEvent.change(screen.getByRole("textbox", { name: "输入消息" }), { target: { value: "新问题" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(p.onSend).toHaveBeenCalledWith("新问题", ["photo", "new"], ["photo"], false));
  });

  it("consumes library attachments once without clearing the composer or requeueing on conversation switches", async () => {
    const consumed = vi.fn();
    const p = renderChat([], {
      libraryAttachments: { conversationId: 1, attachments: [{ id: "library-7", kind: "document", original_filename: "资料.txt", parse_status: "parsed" }] },
      onLibraryAttachmentsConsumed: consumed,
    });
    expect(await screen.findByRole("button", { name: "移除 资料.txt" })).toBeInTheDocument();
    expect(consumed).toHaveBeenCalledOnce();
    p.view.rerender(<ChatWorkspace {...p} libraryAttachments={null} />);
    expect(screen.getByRole("button", { name: "移除 资料.txt" })).toBeInTheDocument();
    p.view.rerender(<ChatWorkspace {...p} libraryAttachments={null} currentConversationId={2} />);
    p.view.rerender(<ChatWorkspace {...p} libraryAttachments={null} currentConversationId={1} />);
    expect(screen.queryByRole("button", { name: "移除 资料.txt" })).not.toBeInTheDocument();
  });

  it("offers model settings when service is unavailable", () => {
    const props = renderChat([], { modelUnavailable: "模型连接失败" });
    expect(screen.getByRole("alert")).toHaveTextContent("模型连接失败");
    fireEvent.click(screen.getByRole("button", { name: "去设置模型" }));
    expect(props.onOpenModelSettings).toHaveBeenCalledOnce();
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("announces the pre-send model check", () => {
    renderChat([], { modelChecking: true, chatBusy: true });
    expect(screen.getByText("正在检查模型服务…")).toBeInTheDocument();
  });

  it("keeps conversation actions without a second route heading", () => {
    renderChat();

    expect(screen.getByLabelText("对话操作栏")).toBeInTheDocument();
    expect(screen.getByRole("toolbar", { name: "对话操作" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重命名对话" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 1 })).not.toBeInTheDocument();
    expect(screen.queryByText("准备中")).not.toBeInTheDocument();
    expect(screen.queryByText("团团 · 面试准备")).not.toBeInTheDocument();
  });

  it("续写指令在消息和历史中只显示继续写", () => {
    const instruction = "请从以下回答的断点继续写，只补充后续内容，不重复已有文字或已完成的操作。\n\n第一段";
    renderChat([message, assistantMessage("第一段"), { ...message, id: 13, content: instruction }, assistantMessage("第二段", 14)]);
    expect(screen.getByText("继续写", { selector: ".message.user p" })).toBeVisible();
    expect(screen.queryByText(/请从以下回答/)).not.toBeInTheDocument();
    expect(screen.getByText("第一段")).toBeVisible();
  });

  it("服务端中断且已有部分正文时显示手动续写", () => {
    const retryDraft = { content: "原问题", attachmentIds: [], visionAttachmentIds: [], runId: "partial", reason: "interrupted" as const, partialContent: "已完成的第一段" };
    const props = renderChat([{ ...message, content: retryDraft.content }, assistantMessage(retryDraft.partialContent, -11)], { retryDraft });
    expect(screen.getByLabelText("任务恢复提示")).toHaveTextContent("已保留部分回答，是否继续？");
    expect(screen.queryByText("查看保留的内容")).not.toBeInTheDocument();
    expect(props.onSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "继续写" }));
    expect(props.onRetry).toHaveBeenCalledWith(retryDraft);
  });

  it("continues an interrupted durable run through the retry callback", () => {
    const retryDraft: ChatRetryDraft = {
      content: "继续分析这份材料",
      attachmentIds: ["attachment-1"],
      visionAttachmentIds: [],
      webSearch: true,
      webSearchTopic: "general",
      webSearchSourcePreference: "technical",
      runId: "run-recover-1",
      reason: "interrupted"
    };
    const props = renderChat([message], { retryDraft });

    expect(screen.getByLabelText("任务恢复提示")).toHaveTextContent("可从最近检查点继续");
    fireEvent.click(screen.getByRole("button", { name: "继续执行" }));

    expect(props.onRetry).toHaveBeenCalledWith(retryDraft);
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("keeps only new conversation and history in the conversation rail", () => {
    renderChat();

    const header = screen.getByLabelText("对话操作栏");
    const thread = document.querySelector(".chat-thread");
    expect(header.compareDocumentPosition(thread as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(header).not.toHaveTextContent(conversation.title);
    expect(header.querySelector(".chat-session-title")).not.toBeInTheDocument();
    expect(header.querySelector(".chat-session-tools")).toBe(screen.getByRole("toolbar", { name: "对话操作" }));
    expect(screen.getByRole("button", { name: "新建对话" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "对话记录" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "更多操作" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "导出对话" })).not.toBeInTheDocument();
    expect(within(header).getAllByRole("button")).toHaveLength(3);
    expect(within(header).queryByRole("button", { name: "来源详情" })).not.toBeInTheDocument();
    expect(header.querySelector(".chat-session-tools")).not.toHaveTextContent("新对话");
    expect(header.querySelector(".chat-session-tools")).not.toHaveTextContent("历史");
  });

  it("recedes an untitled session so the welcome owns the empty canvas", () => {
    render(
      <ChatWorkspace
        conversationTitle=""
        messages={[]}
        hiddenMessageCount={0}
        chatBusy={false}
        currentConversationId={null}
        conversations={[]}
        conversationBusy={false}
        waitingForUser={false}
        taskCancelBusy={false}
        retryDraft={null}
        chatEndRef={createRef<HTMLDivElement>()}
        chatInputRef={createRef<HTMLTextAreaElement>()}
        onLoadMore={vi.fn()}
        onSelectConversation={vi.fn()}
        onCreateConversation={vi.fn()}
        onRenameConversation={vi.fn()}
        onArchiveConversation={vi.fn()}
        onRemoveConversation={vi.fn()}
        attachmentBusy={false}
        attachmentConfig={null}
        onUploadAttachment={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onAttachmentInvalid={vi.fn()}
        onSuggestedAction={vi.fn()}
        onCancelTask={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onEdit={vi.fn()}
        onRegenerate={vi.fn()}
      />
    );

    const header = screen.getByLabelText("对话操作栏");
    expect(header).not.toHaveTextContent("新对话");
    expect(screen.getByRole("toolbar", { name: "对话操作" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "今天，想完成什么？" })).toBeInTheDocument();
  });

  it("recedes a default-titled empty session so the opening line owns the canvas", () => {
    render(
      <ChatWorkspace
        conversationTitle="新对话"
        messages={[]}
        hiddenMessageCount={0}
        chatBusy={false}
        currentConversationId={1}
        conversations={[{ ...conversation, title: "新对话" }]}
        conversationBusy={false}
        waitingForUser={false}
        taskCancelBusy={false}
        retryDraft={null}
        chatEndRef={createRef<HTMLDivElement>()}
        chatInputRef={createRef<HTMLTextAreaElement>()}
        onLoadMore={vi.fn()}
        onSelectConversation={vi.fn()}
        onCreateConversation={vi.fn()}
        onRenameConversation={vi.fn()}
        onArchiveConversation={vi.fn()}
        onRemoveConversation={vi.fn()}
        attachmentBusy={false}
        attachmentConfig={null}
        onUploadAttachment={vi.fn()}
        onRemoveAttachment={vi.fn()}
        onAttachmentInvalid={vi.fn()}
        onSuggestedAction={vi.fn()}
        onCancelTask={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onEdit={vi.fn()}
        onRegenerate={vi.fn()}
      />
    );

    const header = screen.getByLabelText("对话操作栏");
    expect(header).not.toHaveTextContent("新对话");
    expect(screen.getByRole("heading", { level: 2, name: "今天，想完成什么？" })).toBeInTheDocument();
  });

  it("views and renames the current conversation from history", () => {
    const props = renderChat();

    fireEvent.click(screen.getByRole("button", { name: "对话记录" }));
    const history = screen.getByRole("complementary", { name: "对话记录" });
    expect(within(history).getByText(conversation.title).closest("button")).toHaveAttribute("aria-current", "page");
    fireEvent.click(within(history).getByRole("button", { name: `${conversation.title} 的更多操作` }));
    fireEvent.click(within(history).getByRole("menuitem", { name: "重命名" }));

    expect(props.onRenameConversation).toHaveBeenCalledWith(conversation);
  });

  it("marks the history tool as open while the drawer is visible", () => {
    renderChat();

    const toggle = screen.getByRole("button", { name: "对话记录" });
    fireEvent.click(toggle);

    expect(toggle).toHaveClass("is-open");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("complementary", { name: "对话记录" })).toBeInTheDocument();
  });

  it("opens conversation history as a drawer instead of a persistent column", () => {
    renderChat();

    expect(screen.getByRole("button", { name: "新建对话" })).toBeInTheDocument();
    expect(screen.queryByRole("complementary", { name: "对话记录" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "对话记录" }));

    expect(screen.getAllByRole("button", { name: "新建对话" })).toHaveLength(2);
    expect(screen.getByRole("complementary", { name: "对话记录" })).toBeInTheDocument();
  });

  it("creates a conversation from the session header", () => {
    const props = renderChat();

    fireEvent.click(screen.getByRole("button", { name: "新建对话" }));

    expect(props.onCreateConversation).toHaveBeenCalledOnce();
  });

  it("closes the conversation drawer with Escape", () => {
    renderChat();

    fireEvent.click(screen.getByRole("button", { name: "对话记录" }));
    expect(screen.getByRole("complementary", { name: "对话记录" })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });

    expect(screen.queryByRole("complementary", { name: "对话记录" })).not.toBeInTheDocument();
  });

  it("renders an opening line and composer without optional draft shortcuts", () => {
    renderChat([]);

    expect(screen.queryByText("准备与复盘")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "今天，想完成什么？" })).toBeInTheDocument();
    expect(screen.queryByText("没有固定题目。想出题去面试问答，想拆项目去项目解析。")).not.toBeInTheDocument();
    expect(screen.queryByText("面试问答")).not.toBeInTheDocument();
    expect(screen.queryByText("项目解析")).not.toBeInTheDocument();
    expect(screen.getByText("提问、查资料，或描述你想生成的图片。")).toBeInTheDocument();
    expect(screen.queryByLabelText("可选草稿")).not.toBeInTheDocument();
    const welcome = document.querySelector(".chat-welcome");
    const composer = document.querySelector(".chat-composer");
    expect(composer?.contains(welcome as Node)).toBe(true);
    expect(document.querySelector(".composer-drafts")).toBeNull();
    expect(screen.queryByRole("button", { name: "梳理已保存资料" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "分析一份材料" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "查找公开信息" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "起草一份内容" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("输入消息")).toHaveAttribute("placeholder", "说说你想做什么，或描述想要的画面…");

    fireEvent.click(screen.getByRole("button", { name: /出行攻略规划/ }));
    expect(screen.getByRole("textbox", { name: "输入消息" })).toHaveValue("帮我规划一份上海迪士尼亲子一日高效游玩攻略，优先用时间轴和对比卡片整理。");
  });

  it("opens slash format commands on '/' and inserts template with Enter without sending", () => {
    const props = renderChat([]);
    const input = screen.getByRole("textbox", { name: "输入消息" });
    fireEvent.change(input, { target: { value: "/" } });
    const menu = screen.getByRole("listbox", { name: "快捷指令" });
    expect(within(menu).getAllByRole("option")).toHaveLength(7);

    fireEvent.change(input, { target: { value: "/数据" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("请整理数据并用图表可视化：");
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("separates supporting tools from model and send actions without a visible hint bar", () => {
    const props = renderChat([]);
    const tools = screen.getByRole("group", { name: "输入选项" });
    expect(within(tools).getByRole("button", { name: "添加资料" })).toHaveTextContent(/^$/);
    expect(within(tools).getByRole("button", { name: "联网搜索" })).toHaveAttribute("aria-pressed", "false");
    expect(within(tools).queryByRole("button", { name: /切换模型/ })).not.toBeInTheDocument();
    const actions = props.view.container.querySelector(".creation-entry-actions") as HTMLElement;
    expect(within(actions).getByRole("button", { name: /切换模型/ })).toBeInTheDocument();
    expect(within(actions).getByRole("button", { name: "发送" })).toBeDisabled();
    expect(props.view.container.querySelector(".composer-input-hint")).toBeNull();
  });

  it("hides starter prompts once the conversation has messages", () => {
    renderChat();

    expect(screen.queryByLabelText("可选草稿")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "分析一份材料" })).not.toBeInTheDocument();
  });

  it("keeps normal messages sendable when the search service is unavailable", async () => {
    const props = renderChat([]);
    props.view.rerender(<ChatWorkspace {...props} webSearchEnabled webSearchAvailable={false} />);
    expect(screen.getByRole("button", { name: "联网搜索" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "联网搜索" })).toHaveAttribute("aria-pressed", "false");
    fireEvent.change(screen.getByRole("textbox", { name: "输入消息" }), { target: { value: "帮我润色这句话" } });
    expect(screen.getByRole("button", { name: "发送" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(props.onSend).toHaveBeenCalledWith("帮我润色这句话", [], [], false));
  });

  it("keeps saved-material navigation inside the closed resource disclosure while retaining analysis context", () => {
    const onOpenLibrary = vi.fn();
    const onSend = vi.fn();
    render(
      <ChatWorkspace
        {...{
          conversationTitle: "新对话",
          messages: [],
          hiddenMessageCount: 0,
          chatBusy: false,
          currentConversationId: 1,
          conversations: [conversation],
          conversationBusy: false,
          waitingForUser: false,
          taskCancelBusy: false,
          retryDraft: null,
          chatEndRef: createRef<HTMLDivElement>(),
          chatInputRef: createRef<HTMLTextAreaElement>(),
          onLoadMore: vi.fn(),
          onSelectConversation: vi.fn(),
          onCreateConversation: vi.fn(),
          onRenameConversation: vi.fn(),
          onArchiveConversation: vi.fn(),
          onRemoveConversation: vi.fn(),
          attachmentBusy: false,
          attachmentConfig: null,
          onUploadAttachment: vi.fn(),
          onRemoveAttachment: vi.fn(),
          onAttachmentInvalid: vi.fn(),
          onSuggestedAction: vi.fn(),
          onCancelTask: vi.fn(),
          onSend,
          onStop: vi.fn(),
          onEdit: vi.fn(),
          onRegenerate: vi.fn(),
          onOpenLibrary,
          sessionContext: { sourceLabel: "resume.pdf", analysisLabel: "示例公司 · 后端" }
        }}
      />
    );

    expect(screen.queryByRole("button", { name: "打开文件库" })).not.toBeInTheDocument();
    expect(screen.queryByText("已保存资料", { exact: true })).not.toBeInTheDocument();
    expect(screen.getByText("示例公司 · 后端")).toBeInTheDocument();
    expect(screen.queryByText("分析")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "分析" })).not.toBeInTheDocument();
    expect(screen.queryByText("参考简历原文")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "梳理已保存资料" })).not.toBeInTheDocument();

    expect(onOpenLibrary).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByLabelText("输入消息")).toHaveValue("");
  });

  it.each(["ask_user", "search_public_web", "create_presentation", "dsh_approval", "dsh_clarification"])("keeps an answered clarification as a single question and user reply (%s)", (tool) => {
    const question = assistantMessage("你想看哪张地图？");
    question.payload = { agent: {
      provider: "test", platform: "local", rounds: 1, status: "waiting_user",
      events: [{ round: 1, tool_call_id: "ask-1", tool_name: tool,
        status: tool === "dsh_clarification" ? "waiting_user" : "waiting_approval", message: question.content,
        data: { clarification: { question: question.content, options: [{ label: "霓虹町" }] } } }]
    } };
    renderChat([message, question, { ...message, id: 13, content: "霓虹町" }]);

    expect(screen.queryByLabelText("需要你确认后继续")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("当前任务提醒")).not.toBeInTheDocument();
    expect(screen.queryByText("等待确认")).not.toBeInTheDocument();
    expect(screen.queryByText("受阻")).not.toBeInTheDocument();
    expect(screen.getByText(question.content)).toBeVisible();
    expect(screen.getByText("霓虹町", { selector: ".message.user *" })).toBeVisible();
  });

  it.each([[2, 12], [1, 14]])("isolates identical approvals by conversation %i and message %i", (conversationId, id) => {
    const question = "是否允许执行？";
    const agent: AgentRunResult = {
      provider: "test", platform: "local", rounds: 1, status: "waiting_user",
      events: [{ round: 1, tool_call_id: "approve", tool_name: "update_note", status: "waiting_approval",
        message: question, data: { clarification: { question, options: [{ label: "允许" }] } } }]
    };
    const pending = { ...assistantMessage(question), payload: { agent } };
    const { view, ...props } = renderChat([message, pending]);
    const choice = () => screen.getByRole("radio", { name: "允许" });
    fireEvent.click(choice());
    view.rerender(<ChatWorkspace {...props} messages={[message, { ...pending }]} />);
    expect(choice()).toBeChecked();
    view.rerender(<ChatWorkspace {...props} currentConversationId={conversationId}
      conversations={[{ ...conversation, id: conversationId }]} messages={[message, { ...pending, id }]} />);
    expect(choice()).not.toBeChecked();
    expect(screen.getByRole("button", { name: "继续" })).toBeDisabled();
  });

  it.each(["允许执行这个操作", "不要执行这个操作"])("retains the full approval question and reply: %s", (reply) => {
    const summary = "“更新笔记”需要确认后才能执行";
    const question = "“更新笔记”会修改本地数据并需要你确认：\n标题=季度计划\n是否允许执行？";
    const agent: AgentRunResult = {
      provider: "test", platform: "local", rounds: 1, status: "waiting_user",
      events: [{ round: 1, tool_call_id: "approve", tool_name: "update_note", status: "waiting_approval",
        message: summary, data: { clarification: { question, options: [{ label: reply }] } } }]
    };
    renderChat([message, { ...assistantMessage(summary), payload: { agent } }, { ...message, id: 13, content: reply }]);
    const log = screen.getByRole("log");
    expect(log).toHaveTextContent(question.replace(/\n/g, " "));
    expect(log).not.toHaveTextContent(summary);
    expect(within(log).getByText(reply)).toBeVisible();
  });

  it.each(["waiting_user", "cancelled"] as const)("部分回答末尾的追问仅在等待时显示一次 %s", status => {
    const question = "选哪个区域？";
    const agent: AgentRunResult = {
      provider: "test", platform: "local", rounds: 1, status,
      events: [{ round: 1, tool_call_id: "ask", tool_name: "ask_user", status: "waiting_approval",
        message: question, data: { clarification: { question, options: [{ label: "东区" }] } } }]
    };
    renderChat([message, { ...assistantMessage(`已汇总。\n\n${question}`), payload: { agent } }]);
    expect(screen.getByText("已汇总。")).toBeVisible();
    expect(screen.queryAllByText(question)).toHaveLength(status === "waiting_user" ? 1 : 0);
    if (status === "cancelled") expect(screen.getByText("已停止")).toBeVisible();
  });

  it("keeps the partial answer and moves its clarification into history after replying", async () => {
    const question = "还需要按地区细分吗？";
    const agent: AgentRunResult = {
      provider: "test", platform: "dsh", rounds: 1, status: "waiting_user",
      events: [{ round: 1, tool_call_id: "ask", tool_name: "dsh_clarification", status: "waiting_user",
        message: question, data: { clarification: { question, options: [{ label: "需要" }] } } }]
    };
    const partial = { ...assistantMessage("已汇总总额。"), payload: { agent } };
    const chat = renderChat([message, partial], { latestAgent: agent });
    expect(screen.getByText(partial.content)).toBeVisible();
    expect(within(screen.getByLabelText("需要你确认后继续")).getByText(question)).toBeVisible();
    chat.view.rerender(<ChatWorkspace {...chat} messages={[message, partial, { ...message, id: 13, content: "需要" }]} />);
    expect(screen.queryByLabelText("需要你确认后继续")).not.toBeInTheDocument();
    expect(screen.getByText(partial.content)).toBeVisible();
    expect(await within(screen.getByRole("log")).findByText(question)).toBeVisible();
  });

  it.each(["waiting_user", "cancelled", "failed"] as const)("shows only the current approval state (%s)", (status) => {
    const prompt = "联网搜索需要确认：即将发送查询";
    const question = "是否允许发送这条查询？";
    const agent: AgentRunResult = {
      provider: "test", platform: "local", rounds: 1, status,
      error: status === "failed" ? { code: "timeout", message: "搜索超时", retryable: true } : null,
      events: [{ round: 1, tool_call_id: "search-1", tool_name: "search_public_web",
        status: "waiting_approval", message: prompt, data: { clarification: { question, options: [{ label: "允许" }] } } }]
    };
    renderChat([message, { ...assistantMessage(status === "failed" ? "搜索未完成" : prompt), payload: { agent } }]);
    if (status === "failed") {
      expect(screen.getByText("搜索超时")).toBeVisible();
      expect(screen.getByRole("button", { name: "重试回答" })).toBeEnabled();
      return;
    }
    expect(screen.queryByText(prompt)).not.toBeInTheDocument();
    expect(screen.queryByText("等待确认")).not.toBeInTheDocument();
    if (status === "cancelled") {
      expect(screen.getByText("已停止")).toBeVisible();
      expect(screen.queryByText(question)).not.toBeInTheDocument();
      return;
    }
    expect(screen.getByText(question)).toBeVisible();
    expect(screen.queryByLabelText("思考与执行过程")).not.toBeInTheDocument();
  });

  it("shows clarification choices in the composer and sends the selected option", async () => {
    const onSend = vi.fn();
    const onSuggestedAction = vi.fn();
    render(
      <ChatWorkspace
        {...{
          conversationTitle: conversation.title,
          messages: [message, {
            id: 12,
            role: "assistant",
            content: "你指的是哪家公司？",
            created_at: "2026-08-11T00:01:00Z",
            payload: {
              agent: {
                provider: "test",
                platform: "local",
                rounds: 1,
                status: "waiting_user",
                events: [{
                  round: 1,
                  tool_call_id: "ask-1",
                  tool_name: "ask_user",
                  status: "waiting_approval",
                  message: "你指的是哪家公司？",
                  data: {
                    clarification: {
                      question: "你指的是哪家公司？",
                      options: [
                        { id: "opt_1", label: "字节跳动", send: "按字节跳动继续" },
                        { id: "opt_2", label: "字节跳动教育", send: "按字节跳动教育继续" }
                      ],
                      allow_custom: true
                    }
                  }
                }]
              }
            }
          }],
          hiddenMessageCount: 0,
          chatBusy: false,
          currentConversationId: conversation.id,
          conversations: [conversation],
          conversationBusy: false,
          waitingForUser: true,
          latestAgent: {
            provider: "test",
            platform: "local",
            rounds: 1,
            status: "waiting_user",
            events: [{
              round: 1,
              tool_call_id: "ask-1",
              tool_name: "ask_user",
              status: "waiting_approval",
              message: "你指的是哪家公司？",
              data: {
                clarification: {
                  question: "你指的是哪家公司？",
                  options: [
                    { id: "opt_1", label: "字节跳动", send: "按字节跳动继续" },
                    { id: "opt_2", label: "字节跳动教育", send: "按字节跳动教育继续" }
                  ],
                  allow_custom: true
                }
              }
            }]
          },
          taskCancelBusy: false,
          retryDraft: null,
          chatEndRef: createRef<HTMLDivElement>(),
          chatInputRef: createRef<HTMLTextAreaElement>(),
          onLoadMore: vi.fn(),
          onSelectConversation: vi.fn(),
          onCreateConversation: vi.fn(),
          onRenameConversation: vi.fn(),
          onArchiveConversation: vi.fn(),
          onRemoveConversation: vi.fn(),
          attachmentBusy: false,
          attachmentConfig: null,
          onUploadAttachment: vi.fn(),
          onRemoveAttachment: vi.fn(),
          onAttachmentInvalid: vi.fn(),
          onSuggestedAction,
          onCancelTask: vi.fn(),
          onSend,
          onStop: vi.fn(),
          onEdit: vi.fn(),
          onRegenerate: vi.fn()
        }}
      />
    );

    const clarifier = screen.getByLabelText("需要你确认后继续");
    expect(clarifier).toHaveTextContent("你指的是哪家公司？");
    expect(screen.getByLabelText("输入消息")).toHaveAttribute("placeholder", "回答上面的问题，或直接说下一件…");
    expect(clarifier).toHaveTextContent("答当前问题则继续");
    expect(screen.queryByRole("button", { name: /继续处理/ })).not.toBeInTheDocument();
    expect(screen.queryByText("已暂停，等待你的操作")).not.toBeInTheDocument();
    expect(document.querySelector(".message-run-result")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("输出结果")).not.toBeInTheDocument();
    expect(screen.getByText("你指的是哪家公司？")).toBeVisible();

    const proceed = within(clarifier).getByRole("button", { name: "继续" });
    expect(proceed).toBeDisabled();
    fireEvent.click(within(clarifier).getByRole("radio", { name: "字节跳动" }));
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(proceed);
    expect(onSend).toHaveBeenCalledWith("按字节跳动继续", [], [], false);
    expect(onSuggestedAction).not.toHaveBeenCalled();
  });

  it("does not expose raw historical reasoning or offer an empty process panel", () => {
    renderChat([{
      id: 12,
      role: "assistant",
      content: "可以。下面从项目目标开始问。",
      created_at: "2026-08-11T00:01:00Z",
      payload: {
        agent: {
          provider: "test",
          platform: "local",
          rounds: 1,
          status: "done",
          events: [{
            round: 1,
            tool_call_id: "think-1",
            tool_name: "agent_thinking",
            status: "done",
            message: "先确认项目范围，再追问取舍。"
          }]
        }
      }
    }]);

    expect(screen.queryByRole("button", { name: "查看过程，打开研究详情" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "来源详情" })).not.toBeInTheDocument();
    expect(screen.queryByRole("complementary", { name: "来源详情" })).not.toBeInTheDocument();
    expect(screen.queryByText("先确认项目范围，再追问取舍。")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "展开思考与执行过程" })).not.toBeInTheDocument();
  });

  it("expands thinking with live tool work and hides the local route summary", () => {
    renderChat([
      message,
      {
        id: -1,
        role: "assistant",
        content: "",
        created_at: "2026-08-11T00:01:00Z",
        payload: {
          agent: {
            provider: "test",
            platform: "local",
            rounds: 1,
            status: "done",
            events: [
              {
                round: 0,
                tool_call_id: "think-1",
                tool_name: "agent_thinking",
                status: "done",
                message: "已识别为公司公开信息研究，需要先规划并限制可用工具"
              },
              {
                round: 0,
                tool_call_id: "plan-1",
                tool_name: "agent_planner",
                status: "done",
                message: "已规划 1 个步骤：核验腾讯科技公开信息",
                data: { plan: { steps: [{ title: "核验腾讯科技公开信息", tool_name: "search_public_web" }] } }
              },
              {
                round: 1,
                tool_call_id: "call-1",
                tool_name: "search_public_web",
                status: "running",
                message: "正在检索：腾讯科技",
                data: { arguments: { company_name: "腾讯科技" } }
              }
            ]
          }
        }
      }
    ], { chatBusy: true });

    expect(screen.getByRole("status")).toHaveTextContent("核验腾讯科技公开信息");
    const toggle = screen.getByRole("button", { name: "展开思考与执行过程" });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const body = screen.getByRole("region", { name: "思考与执行过程" });
    expect(body).not.toHaveTextContent("已识别为公司公开信息研究，需要先规划并限制可用工具");
    expect(body).not.toHaveTextContent("已规划 1 个步骤");
    const steps = within(body).getByRole("list", { name: "任务步骤" });
    expect(within(steps).getByRole("listitem")).toHaveTextContent("核验腾讯科技公开信息进行中");
    expect(body).toHaveTextContent("核验腾讯科技公开信息");
    expect(body).toHaveTextContent("腾讯科技");
    expect(body.closest(".chat-composer")).toBeNull();
    expect(screen.queryByRole("complementary", { name: "来源详情" })).not.toBeInTheDocument();
  });

  it("does not show the local route summary while waiting for the first real step", () => {
    renderChat([
      message,
      {
        id: -1,
        role: "assistant",
        content: "",
        created_at: "2026-08-11T00:01:00Z",
        payload: {
          agent: {
            provider: "test",
            platform: "local",
            rounds: 0,
            status: "done",
            events: [{
              round: 0,
              tool_call_id: "think-1",
              tool_name: "agent_thinking",
              status: "done",
              message: "已识别为公司公开信息研究，需要先规划并限制可用工具"
            }]
          }
        }
      }
    ], { chatBusy: true });

    const process = screen.getByRole("region", { name: "思考与执行过程" });
    expect(within(process).getByRole("status")).toHaveTextContent("正在分析");
    expect(within(process).queryByRole("button")).not.toBeInTheDocument();
    expect(process).not.toHaveTextContent("尚未收到当前步骤进度");
    expect(screen.queryByText(/已识别为/)).not.toBeInTheDocument();
    expect(document.querySelector(".thinking-process-scroll")).not.toBeInTheDocument();
  });

  it("shows completion repair as a friendly system activity", () => {
    renderChat([
      message,
      {
        id: -1,
        role: "assistant",
        content: "",
        created_at: "2026-08-11T00:01:00Z",
        payload: {
          agent: {
            provider: "test",
            platform: "local",
            rounds: 1,
            status: "done",
            events: [{
              round: 1,
              tool_call_id: "completion-validation-1",
              tool_name: "completion_validator",
              status: "running",
              message: "必要步骤尚未完成，正在继续执行",
              data: { missing_tools: ["search_public_web"] }
            }]
          }
        }
      }
    ], { chatBusy: true });

    expect(screen.getByRole("status")).toHaveTextContent("必要步骤尚未完成，正在继续执行");
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.getByRole("list", { name: "任务过程" })).not.toHaveTextContent("search_public_web");
    expect(screen.getByRole("region", { name: "思考与执行过程" }))
      .toHaveTextContent("必要步骤尚未完成，正在继续执行");
  });

  it("shows loop correction without exposing the tool fingerprint", () => {
    renderChat([
      message,
      {
        id: -1,
        role: "assistant",
        content: "",
        created_at: "2026-08-11T00:01:00Z",
        payload: {
          agent: {
            provider: "test",
            platform: "local",
            rounds: 2,
            status: "done",
            events: [{
              round: 2,
              tool_call_id: "research-repeat",
              tool_name: "agent_loop_guard",
              status: "running",
              message: "已跳过重复工具调用，正在推进下一步",
              data: { tool_name: "search_public_web", fingerprint: "opaque-secret" }
            }]
          }
        }
      }
    ], { chatBusy: true });

    expect(screen.getByRole("status")).toHaveTextContent("已跳过重复工具调用，正在推进下一步");
    expect(screen.queryByRole("button", { name: "展开思考与执行过程" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "思考与执行过程" })).not.toHaveTextContent("opaque-secret");
    expect(screen.getByRole("region", { name: "思考与执行过程" }))
      .toHaveTextContent("已跳过重复工具调用，正在推进下一步");
  });

  it("appends fetched source hosts after a research tool finishes", () => {
    renderChat([{
      id: 12,
      role: "assistant",
      content: "腾讯是一家互联网公司。",
      created_at: "2026-08-11T00:01:00Z",
      payload: {
        agent: {
          provider: "test",
          platform: "local",
          rounds: 1,
          status: "done",
          events: [
            {
              round: 0,
              tool_call_id: "think-1",
              tool_name: "agent_thinking",
              status: "done",
              message: "已识别为公司公开信息研究，需要先规划并限制可用工具"
            },
            {
              round: 1,
              tool_call_id: "call-1",
              tool_name: "search_public_web",
              status: "done",
              message: "已找到并读取 2 条公开公司资料，可生成带来源的公司研究报告",
              data: {
                sources: [
                  { title: "天眼查", url: "https://www.tianyancha.com/company/1", domain: "www.tianyancha.com" },
                  { title: "官网", url: "https://www.tencent.com/", domain: "www.tencent.com", snippet: "腾讯官网摘要", content: "整页抓取内容与导航" }
                ]
              }
            }
          ]
        }
      }
    }]);

    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(screen.queryByText(/已识别为/)).not.toBeInTheDocument();
    expect(screen.getByText("已找到并读取 2 条公开公司资料，可生成带来源的公司研究报告")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "查看全部 2 个来源" }));
    const sourcePanel = screen.getByRole("complementary", { name: "来源详情" });
    expect(sourcePanel).not.toHaveTextContent("已找到并读取 2 条公开公司资料，可生成带来源的公司研究报告");
    expect(screen.getByText("2 个来源")).toBeVisible();
    expect(within(sourcePanel).getByRole("link", { name: "天眼查" })).toHaveAttribute("href", "https://www.tianyancha.com/company/1");
    expect(within(sourcePanel).getByRole("link", { name: "官网" })).toHaveAttribute("href", "https://www.tencent.com/");
    expect(within(sourcePanel).queryByRole("article")).not.toBeInTheDocument();
    expect(sourcePanel).not.toHaveTextContent("腾讯官网摘要");
    expect(sourcePanel).not.toHaveTextContent("整页抓取内容与导航");
    expect(screen.queryByRole("link", { name: /打开原网页/ })).not.toBeInTheDocument();
  });

  it("shows one loading indicator in the thread before assistant progress arrives", async () => {
    const props = renderChat([message], { chatBusy: true });

    const process = screen.getByRole("region", { name: "思考与执行过程" });
    expect(process.querySelector("[data-status=running] [data-slot=trace-icon]")).toBeInTheDocument();
    expect(within(process).getByRole("status")).toHaveTextContent("正在分析");
    expect(process).not.toHaveTextContent("尚未收到当前步骤进度");
    expect(process.closest(".chat-thread")).not.toBeNull();
    expect(process.closest(".chat-composer")).toBeNull();
    expect(props.view.container.querySelectorAll(".message.assistant")).toHaveLength(1);
    expect(props.view.container.querySelector(".chat-composer .run-process")).not.toBeInTheDocument();
    expect(props.view.container.querySelector(".chat-run-status")).not.toBeInTheDocument();
    expect(screen.queryByText("等待模型响应…")).not.toBeInTheDocument();
    expect(screen.queryByText("正在思考")).not.toBeInTheDocument();
    props.view.rerender(<ChatWorkspace {...props} messages={[message, assistantMessage("", -1)]} />);
    await waitFor(() => expect(screen.getAllByRole("region", { name: "思考与执行过程" })).toHaveLength(1));
    expect(props.view.container.querySelectorAll(".message.assistant")).toHaveLength(1);
    expect(props.view.container.querySelector(".chat-composer .run-process")).not.toBeInTheDocument();
  });

  it("等待时忽略空白，首段正文出现后原位更新状态并保留已显示段落", () => {
    const stream = createAssistantStream(-1, message.created_at);
    renderChat([message, stream.message], { chatBusy: true });
    act(() => stream.text.publish(" \n"));
    const status = screen.getByRole("status");
    const turn = status.closest(".message.assistant");
    expect(turn).toHaveAttribute("data-response-phase", "waiting");
    expect(screen.queryByRole("region", { name: "输出结果" })).not.toBeInTheDocument();
    act(() => stream.text.publish("第一段"));
    expect(screen.getByRole("status")).toBe(status);
    expect(status).toHaveTextContent("正在回答");
    expect(turn).toHaveAttribute("data-response-phase", "answering");
    const paragraph = screen.getByText("第一段");
    act(() => stream.text.publish("第一段\n\n第二段"));
    expect(screen.getByText("第一段")).toBe(paragraph);
  });

  it("does not append a second placeholder after the terminal assistant arrives while busy clears", () => {
    const agent: AgentRunResult = {
      provider: "test", platform: "local", rounds: 1, status: "done", duration_ms: 3_000,
      events: [{ round: 1, tool_call_id: "thought-1", tool_name: "agent_thinking", status: "done", message: "已核对来源并整理结论。" }]
    };
    const props = renderChat([message, { ...assistantMessage("最终回答"), payload: { agent } }], { chatBusy: true });
    expect(screen.queryByRole("region", { name: "思考与执行过程" })).not.toBeInTheDocument();
    expect(props.view.container.querySelectorAll(".message.assistant")).toHaveLength(1);
    expect(screen.queryByText("· 用时 3 秒")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "展开思考与执行过程" })).not.toBeInTheDocument();
    expect(screen.queryByText("等待模型响应…")).not.toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByText("最终回答")).toBeVisible();
    expect(props.view.container.querySelector(".run-process .spinning")).not.toBeInTheDocument();
  });

  it("shows the current executing task in the header and its record", () => {
    const thoughtBody = "先确认项目范围，再对照公司公开资料展开追问。";
    renderChat([
      message,
      {
        id: -1,
        role: "assistant",
        content: "",
        created_at: "2026-08-11T00:01:00Z",
        payload: {
          agent: {
            provider: "test",
            platform: "local",
            rounds: 1,
            status: "done",
            events: [
              {
                round: 1,
                tool_call_id: "think-1",
                tool_name: "agent_thinking",
                status: "done",
                message: thoughtBody
              },
              {
                round: 1,
                tool_call_id: "call-1",
                tool_name: "search_public_web",
                status: "running",
                message: "正在执行 search_public_web"
              }
            ],
            plan: {
              goal: "核验公司",
              route: "company_research",
              requires_confirmation: false,
              steps: [{
                id: "s1",
                title: "搜索公司资料",
                tool_name: "search_public_web",
                risk: "read_only",
                status: "running"
              }]
            }
          }
        }
      }
    ], { chatBusy: true });

    const toggle = screen.getByRole("button", { name: "展开思考与执行过程" });
    expect(screen.getByRole("status")).toHaveTextContent("搜索公司资料");
    fireEvent.click(toggle);
    expect(within(screen.getByRole("list", { name: "任务过程" })).getByText("正在进行：搜索公司资料")).toBeVisible();
    expect(screen.queryByText(thoughtBody)).not.toBeInTheDocument();
    expect(toggle.closest(".chat-composer")).toBeNull();
  });

  it("uses the latest tool event message in the live activity", () => {
    renderChat([
      message,
      {
        id: -1,
        role: "assistant",
        content: "",
        created_at: "2026-08-11T00:01:00Z",
        payload: {
          agent: {
            provider: "test",
            platform: "local",
            rounds: 1,
            status: "done",
            events: [{
              round: 1,
              tool_call_id: "call-2",
              tool_name: "search_library",
              status: "running",
              message: "正在从简历中定位项目证据"
            }]
          }
        }
      }
    ], { chatBusy: true });

    expect(screen.getByRole("status")).toHaveTextContent("正在从简历中定位项目证据");
    fireEvent.click(screen.getByRole("button", { name: "展开思考与执行过程" }));
    expect(within(screen.getByRole("list", { name: "任务过程" })).getByText("正在从简历中定位项目证据")).toBeVisible();
  });

  it("shows a thinking status without exposing raw reasoning or an empty source panel", () => {
    const thoughtBody = "我先读取简历，再对比岗位要求，然后整理成面试可讲的要点。";
    renderChat([
      message,
      {
        id: -1,
        role: "assistant",
        content: "",
        created_at: "2026-08-11T00:01:00Z",
        payload: {
          agent: {
            provider: "test",
            platform: "local",
            rounds: 1,
            status: "done",
            events: [{
              round: 1,
              tool_call_id: "think-1",
              tool_name: "agent_thinking",
              status: "running",
              message: thoughtBody
            }]
          }
        }
      }
    ], { chatBusy: true });

    expect(screen.queryByRole("button", { name: "查看过程，打开研究详情" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "来源详情" })).not.toBeInTheDocument();
    expect(screen.queryByText(thoughtBody)).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("正在分析");
  });

  it("只显示已引用商品的直链，对比可展开，查价保留草稿", async () => {
    const sources = [
      { title: "未引用款", url: "https://item.jd.com/987.html" },
      { title: "A1", url: "https://item.jd.com/123.html", snippet: "3L，支持双电源" },
      { title: "B2", url: "https://detail.tmall.com/item.htm?id=456&skuId=7", snippet: "4L，可拆洗" },
      { title: "使用评测", url: "https://review.example/test" },
    ];
    const { onSend } = renderChat([message, {
      ...assistantMessage("优先考虑 A1 [来源](<https://item.jd.com/123.html>) 和 B2 [来源](<https://detail.tmall.com/item.htm?id=456&amp;skuId=7>)。参考[实测](https://review.example/test)"),
      payload: { agent: { provider: "test", platform: "local", rounds: 1, status: "done", events: [
        { round: 1, tool_call_id: "web", tool_name: "search_public_web", status: "done", message: "ok", data: { sources } },
      ] } },
    }]);
    expect(within(screen.getByRole("region", { name: "思考与执行过程" })).getByRole("status")).toHaveTextContent("4 个来源");
    const links = within(screen.getByRole("region", { name: "商品链接" }));
    expect(links.queryByText("未引用款")).toBeNull();
    expect(links.queryByText("使用评测")).toBeNull();
    expect(links.getByRole("link", { name: "A1 京东" })).toHaveAttribute("href", sources[1].url);
    expect(links.getByRole("link", { name: "B2 天猫" })).toHaveAttribute("href", sources[2].url);
    expect(links.queryByRole("checkbox")).toBeNull();
    const comparison = links.getByText("对比 2 个商品").closest("details")!;
    expect(comparison.open).toBe(false);
    fireEvent.click(within(comparison).getByText("对比 2 个商品"));
    expect(links.getByRole("table")).toHaveTextContent("4L，可拆洗");
    expect(links.getByRole("columnheader", { name: "B2" })).toBeVisible();
    const answer = within(screen.getByRole("region", { name: "输出结果" }));
    fireEvent.click(answer.getByRole("link", { name: "来源 2：A1" }));
    expect(within(screen.getByRole("complementary", { name: "来源详情" })).getByRole("link", { name: "A1" }).closest(".research-source-item")).toHaveClass("is-active");
    fireEvent.click(within(screen.getByRole("complementary", { name: "来源详情" })).getByRole("button", { name: "关闭来源详情" }));
    const input = screen.getByRole("textbox", { name: "输入消息" });
    fireEvent.change(input, { target: { value: "限京东" } });
    fireEvent.click(screen.getByRole("button", { name: "核实同款价格" }));
    await waitFor(() => expect(input).toHaveFocus());
    expect(input).toHaveValue("限京东\n继续核实同款价格和购买链接");
    expect(screen.queryByRole("button", { name: "只看京东" })).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("把商品回答的关键差异放进单独对比区，并保留规格旁的来源", () => {
    const a = "https://item.jd.com/123.html";
    const b = "https://detail.tmall.com/item.htm?id=456";
    const content = [
      `**在意断电，先看 A1**，支持备用电池 [来源](<${a}>)。`,
      `更在意容量，看看 B2 [来源](<${b}>)。两款售价待核实。`,
      "| 比较项 | A1 | B2 |\n| --- | --- | --- |\n"
        + `| 备用电池 | 支持 [来源](<${a}>) | 未核实 |\n| 容量 | 未核实 | 4 L [来源](<${b}>) |`,
    ].join("\n\n");
    renderChat([message, { ...assistantMessage(content), payload: { agent: {
      provider: "test", platform: "local", rounds: 1, status: "done", events: [{
        round: 1, tool_call_id: "web", tool_name: "search_public_web", status: "done", message: "ok",
        data: { sources: [{ title: "A1", url: a }, { title: "B2", url: b }] },
      }],
    } } }]);
    const answer = within(screen.getByRole("region", { name: "输出结果" }));
    expect(answer.getByText("在意断电，先看 A1")).toBeVisible();
    const comparison = answer.getByText("比较关键差异").closest("details")!;
    expect(comparison.open).toBe(false);
    fireEvent.click(within(comparison).getByText("比较关键差异"));
    const table = within(comparison).getByRole("table");
    expect(within(table).getByText("备用电池")).toBeInTheDocument();
    expect(within(table).getByRole("link", { name: "来源 2：B2" })).toHaveAttribute("href", b);
  });

  it("renders in-text source links as numbered citation previews", async () => {
    renderChat([
      message,
      {
        id: 12,
        role: "assistant",
        content: "腾讯科技成立于2000年，来源：[天眼查](https://www.tianyancha.com/company/150041670)。",
        created_at: "2026-08-11T00:01:00Z",
        payload: {
          agent: {
            provider: "test",
            platform: "local",
            rounds: 1,
            status: "done",
            events: [{
              round: 1,
              tool_call_id: "web-1",
              tool_name: "search_public_web",
              status: "done",
              message: "ok",
              data: {
                sources: [{
                  title: "腾讯科技（深圳）有限公司",
                  url: "https://www.tianyancha.com/company/150041670",
                  domain: "www.tianyancha.com"
                }]
              }
            }]
          }
        }
      }
    ]);

    const citation = screen.getByRole("link", { name: "来源 1：腾讯科技（深圳）有限公司" });
    expect(citation).toHaveClass("md-citation");
    expect(citation).toHaveAttribute("href", "https://www.tianyancha.com/company/150041670");
    expect(citation).toHaveAttribute("target", "_blank");
    expect(citation.querySelector(".md-citation-badge")).toHaveTextContent("1");
    expect(screen.queryByRole("link", { name: "天眼查" })).not.toBeInTheDocument();
    expect(citation).toHaveTextContent("腾讯科技（深圳）有限公司");
    expect(citation).toHaveTextContent("www.tianyancha.com");

    const viewport = screen.getByRole("log");
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1500 });
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 300 });
    viewport.scrollTop = 217;
    fireEvent.scroll(viewport);
    fireEvent.click(citation);
    expect(screen.getByRole("complementary", { name: "来源详情" })).toHaveTextContent("腾讯科技（深圳）有限公司");
    expect(within(screen.getByRole("complementary", { name: "来源详情" })).getByRole("link", { name: "腾讯科技（深圳）有限公司" })).toHaveAttribute("target", "_blank");
    viewport.scrollTop = 0;
    fireEvent.click(within(screen.getByRole("complementary", { name: "来源详情" })).getByRole("button", { name: "关闭来源详情" }));
    await waitFor(() => expect(citation).toHaveFocus());
    await waitFor(() => expect(viewport.scrollTop).toBe(217));
  });

  it.each([false, true])("only shows the planned answer during a marked stream (%s)", (streamingAnswer) => {
    const conclusion = "已有公开资料支持这个选购建议。";
    renderChat([message, {
      id: -1, role: "assistant", content: conclusion, created_at: "2026-08-11T00:01:00Z",
      payload: { agent: { provider: "test", platform: "local", rounds: 1, status: "done",
        plan: { goal: "根据公开资料推荐", route: "web_search", requires_confirmation: false,
          steps: [{ id: "web", title: "检索公开网页", tool_name: "search_public_web", status: "done", risk: "external_read" }] },
        events: [{ round: 0, tool_call_id: "model-execute", tool_name: "agent_run_state", status: "running",
          message: "正在组织回答", data: { stage: "execute", streaming_answer: streamingAnswer } }],
      } }
    }], { chatBusy: true });

    if (streamingAnswer) {
      expect(screen.getByText(conclusion)).toBeVisible();
      return;
    }
    expect(screen.queryByText(conclusion)).not.toBeInTheDocument();
  });

  it("opens a source excerpt at the matching source and restores keyboard focus", async () => {
    const first = { title: "厂商手册", url: "https://manual.example/guide", domain: "manual.example" };
    const second = { title: "实测记录", url: "https://review.example/item", domain: "review.example" };
    const content = "```cards\n" + JSON.stringify({
      title: "来源摘录", layout: "sources", items: [
        { title: first.title, sourceUrl: first.url, summary: "支持定时投喂。" },
        { title: second.title, sourceUrl: second.url, summary: "低电量时会提醒。" },
        { title: "未知来源", sourceUrl: "https://unknown.example/item", summary: "未收录。" },
      ]
    }) + "\n```";
    renderChat([message, {
      id: 12, role: "assistant", content, created_at: "2026-08-11T00:01:00Z",
      payload: { agent: { provider: "test", platform: "local", rounds: 1, status: "failed", stop_reason: "partial_result",
        events: [{ round: 1, tool_call_id: "web-1", tool_name: "search_public_web", status: "done", message: "ok",
          data: { sources: [first, second] } }]
      } }
    }]);

    const list = screen.getByRole("region", { name: "来源摘录" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    expect(within(list).queryByRole("button", { name: /未知来源/ })).not.toBeInTheDocument();
    expect(within(list).queryByRole("link", { name: /未知来源/ })).not.toBeInTheDocument();
    const row = within(list).getByRole("button", { name: /实测记录/ });
    fireEvent.click(row);
    const panel = screen.getByRole("complementary", { name: "来源详情" });
    expect(within(panel).getByRole("link", { name: "实测记录" })).toHaveAttribute("href", second.url);
    fireEvent.click(within(panel).getByRole("button", { name: "关闭来源详情" }));
    await waitFor(() => expect(row).toHaveFocus());
  });

  it("opens source evidence from a message and closes it without a header source toggle", async () => {
    renderChat([{
      id: 12,
      role: "assistant",
      content: "已完成联网核验。",
      created_at: "2026-08-11T00:01:00Z",
      payload: {
        agent: {
          provider: "test",
          platform: "local",
          rounds: 1,
          status: "done",
          events: [{
            round: 1,
            tool_call_id: "web-detail",
            tool_name: "search_public_web",
            status: "done",
            message: "ok",
            data: {
              sources: [{
                title: "Python 官方文档",
                url: "https://docs.python.org/3/library/asyncio.html",
                domain: "docs.python.org",
                snippet: "asyncio 用于编写并发代码。",
                published_at: "2026-08-01"
              }]
            }
          }]
        }
      }
    }]);

    expect(within(screen.getByLabelText("对话操作栏")).getAllByRole("button")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: "来源详情" })).not.toBeInTheDocument();
    const sourceDetails = screen.getByRole("button", { name: "查看全部 1 个来源" });
    expect(sourceDetails).toHaveTextContent("参考来源 · 1 个网页");
    sourceDetails.focus();
    fireEvent.click(sourceDetails);
    const panel = screen.getByRole("complementary", { name: "来源详情" });
    expect(panel).not.toHaveTextContent("asyncio 用于编写并发代码");
    expect(within(panel).getByRole("link", { name: "Python 官方文档" })).toHaveAttribute("href", "https://docs.python.org/3/library/asyncio.html");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("complementary", { name: "来源详情" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "来源详情" })).not.toBeInTheDocument();
    await waitFor(() => expect(sourceDetails).toHaveFocus());
  });

  it("renders each Mermaid block in its own stable container", async () => {
    const first = "flowchart LR\n  A --> B";
    const second = "sequenceDiagram\n  Alice->>Bob: Hello";
    renderChat([assistantMessage(`${fencedMermaid(first)}\n\n${fencedMermaid(second)}`)]);

    await waitFor(() => expect(mermaidMocks.render).toHaveBeenCalledTimes(2));

    const diagrams = screen.getAllByTestId("mermaid-diagram");
    const containers = screen.getAllByRole("img", { name: "Mermaid 图表" });
    expect(diagrams).toHaveLength(2);
    expect(containers[0].id).not.toBe(containers[1].id);
    expect(containers[0].querySelector("[data-rendered-mermaid]")).toBeInTheDocument();
    expect(containers[1].querySelector("[data-rendered-mermaid]")).toBeInTheDocument();
    expect(mermaidMocks.initialize).toHaveBeenCalledWith(expect.objectContaining({
      startOnLoad: false,
      securityLevel: "strict",
      flowchart: expect.objectContaining({ htmlLabels: false })
    }));
  });

  it("renders mermaid mindmaps as an interactive outline, not a static image", () => {
    const source = "mindmap\n  root((求职准备))\n    简历\n    面试";
    renderChat([assistantMessage(fencedMermaid(source))]);

    expect(screen.getByTestId("interactive-mindmap")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /求职准备/ })).toBeInTheDocument();
    expect(screen.getByText("点击节点展开或收起，拖动画布移动；可全屏查看或复位视图。")).toBeInTheDocument();
    expect(screen.queryByRole("img", { name: "Mermaid 图表" })).not.toBeInTheDocument();
    expect(mermaidMocks.render).not.toHaveBeenCalled();
  });

  it("shows a copyable source fallback when a mindmap cannot be parsed", () => {
    const source = "mindmap\n  root((未闭合)";
    renderChat([assistantMessage(fencedMermaid(source))]);

    const fallback = screen.getByRole("alert");
    expect(fallback).toHaveTextContent("暂时无法显示这张思维导图");
    expect(fallback.querySelector("code.language-mermaid")?.textContent).toBe(source);
    expect(screen.getByRole("button", { name: "复制源码" })).toBeInTheDocument();
    expect(mermaidMocks.render).not.toHaveBeenCalled();
  });

  it("shows a copyable source fallback when Mermaid rendering fails", async () => {
    const source = "flowchart LR\n  A -->";
    mermaidMocks.render.mockRejectedValueOnce(new Error("parse error"));
    renderChat([assistantMessage(fencedMermaid(source))]);

    const fallback = await screen.findByRole("alert");
    expect(fallback).toHaveTextContent("暂时无法显示这张图");
    expect(fallback.querySelector("code.language-mermaid")?.textContent).toBe(source);
    expect(screen.getByRole("button", { name: "复制源码" })).toBeInTheDocument();
  });

  it("keeps user copy and edit under the cue bubble", () => {
    renderChat();

    const bubble = document.querySelector(".message.user .message-dialog");
    const copy = screen.getByLabelText("复制消息");
    const edit = screen.getByLabelText("编辑消息");
    expect(bubble).toHaveTextContent("围绕一个项目追问我");
    expect(bubble?.contains(copy)).toBe(false);
    expect(copy.compareDocumentPosition(edit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("leaves non-Mermaid code blocks unchanged", () => {
    renderChat([assistantMessage(["```typescript", "const answer = 42;", "```"].join("\n"))]);

    const code = document.querySelector("pre > code.language-typescript");
    expect(code).toHaveTextContent("const answer = 42;");
    expect(screen.queryByTestId("mermaid-diagram")).not.toBeInTheDocument();
    expect(mermaidMocks.render).not.toHaveBeenCalled();
  });

  it("waits for streaming to finish before rendering Mermaid", () => {
    renderChat([
      message,
      assistantMessage(["```mermaid", "mindmap", "  root((准备中))"].join("\n"), -1)
    ], { chatBusy: true });

    expect(screen.getByText("思维导图生成中，完成后可展开查看…")).toBeInTheDocument();
    expect(mermaidMocks.render).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

 it("keeps the popup welcome in the message area above the composer", () => {
   renderChat([], { density: "dock" });
   const welcome = screen.getByRole("heading", { name: "有什么可以帮你？" });
   expect(welcome.closest(".chat-thread")).not.toBeNull();
   expect(welcome.closest(".chat-composer")).toBeNull();
   expect(screen.getByRole("textbox", { name: "输入消息" })).toBeInTheDocument();
 });

 it("does not re-render ChatThread, historical ChatTurn, or recreate ResizeObserver while typing in the composer", () => {
   const { view } = renderChat([message, assistantMessage("历史回复内容")]);
   const input = within(view.container).getByRole("textbox", { name: "输入消息" });
   perfStats.resizeObserverConstructions = 0;
   perfStats.chatThreadRenders = 0;
   perfStats.markdownCalls = [];

   fireEvent.change(input, { target: { value: "第" } });
   fireEvent.change(input, { target: { value: "第一" } });
   fireEvent.change(input, { target: { value: "第一个问题" } });

   expect(input).toHaveValue("第一个问题");
   expect(perfStats.chatThreadRenders).toBe(0);
   expect(perfStats.markdownCalls).toEqual([]);
   expect(perfStats.resizeObserverConstructions).toBe(0);
 });

 it("does not re-render completed historical ChatTurn when App-level action callbacks change identity during streaming", async () => {
   const historical = assistantMessage("历史已定稿回答", 12);
   const nextUser: ChatMessage = { ...message, id: 13, content: "下一轮问题" };
   const streaming = assistantMessage("流式第一段", -14);
   const { view, ...baseProps } = renderChat([message, historical, nextUser, streaming], {
     chatBusy: true,
     onLoadResults: vi.fn(),
     onDeleteTurn: vi.fn(),
     onLoadAttachment: vi.fn(),
     onLoadAttachmentThumbnail: vi.fn(),
   });
   perfStats.markdownCalls = [];

   const updatedDeleteTurn = vi.fn();
   const updatedMessages = [message, historical, nextUser, assistantMessage("流式第一段+第二段", -14)];
   view.rerender(
     <ChatWorkspace
       {...baseProps}
       messages={updatedMessages}
       chatBusy
       onLoadResults={vi.fn()}
       onDeleteTurn={updatedDeleteTurn}
       onLoadAttachment={vi.fn()}
       onLoadAttachmentThumbnail={vi.fn()}
     />
   );

   await screen.findByText("流式第一段+第二段");
   expect(perfStats.markdownCalls).toEqual(["流式第一段+第二段"]);

   view.rerender(
     <ChatWorkspace
       {...baseProps}
       messages={updatedMessages}
       chatBusy={false}
       onLoadResults={vi.fn()}
       onDeleteTurn={updatedDeleteTurn}
       onLoadAttachment={vi.fn()}
       onLoadAttachmentThumbnail={vi.fn()}
     />
   );

   const deleteTriggers = await within(view.container).findAllByRole("button", { name: "删除这轮问答" });
   fireEvent.click(deleteTriggers[0]);
   fireEvent.click(await screen.findByRole("button", { name: "确认删除这轮问答" }));
   expect(updatedDeleteTurn).toHaveBeenCalledWith(11);
 });

 it("imports an incoming draft when chatBusy transitions from true to false", async () => {
   const onComposerDraftConsumed = vi.fn();
   const composerDraft: ChatComposerDraft = { id: "draft-1", conversationId: 1, content: "资讯分析草稿内容" };
   const { view, ...baseProps } = renderChat([message], {
     chatBusy: true,
     composerDraft,
     onComposerDraftConsumed,
   });
   const input = within(view.container).getByRole("textbox", { name: "输入消息" });
   fireEvent.change(input, { target: { value: "用户已输入内容" } });

   const replaceButton = within(view.container).getByRole("button", { name: "替换为资讯草稿" });
   expect(replaceButton).toBeDisabled();

   view.rerender(<ChatWorkspace {...baseProps} chatBusy={false} />);
   expect(replaceButton).toBeEnabled();
   fireEvent.click(replaceButton);

   await waitFor(() => expect(input).toHaveValue("资讯分析草稿内容"));
   expect(onComposerDraftConsumed).toHaveBeenCalledTimes(1);
 });

it("supports global shortcuts, thread search bar, and shortcut cheatsheet modal", () => {
  const { view, ...props } = renderChat([message, assistantMessage("包含可查找的关键词片段")]);

  fireEvent.keyDown(window, { key: "O", ctrlKey: true, shiftKey: true });
  expect(props.onCreateConversation).toHaveBeenCalledTimes(1);

  fireEvent.keyDown(window, { key: "f", ctrlKey: true });
  const searchInput = screen.getByRole("searchbox", { name: "在当前对话中查找" });
  fireEvent.change(searchInput, { target: { value: "关键词" } });
  expect(screen.getByText("1 / 1")).toBeVisible();
  fireEvent.keyDown(searchInput, { key: "Escape" });
  expect(screen.queryByRole("searchbox", { name: "在当前对话中查找" })).not.toBeInTheDocument();

  const chatInput = screen.getByRole("textbox", { name: "输入消息" });
  (document.activeElement as HTMLElement | null)?.blur?.();
  fireEvent.keyDown(document.body, { key: "/" });
  expect(chatInput).toHaveFocus();
  chatInput.blur();

  fireEvent.change(chatInput, { target: { value: "/快捷键" } });
  fireEvent.keyDown(chatInput, { key: "Enter" });
  expect(screen.getByRole("dialog", { name: "键盘快捷键" })).toBeVisible();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "键盘快捷键" })).not.toBeInTheDocument();

  view.rerender(<ChatWorkspace {...props} chatBusy />);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(props.onStop).toHaveBeenCalledTimes(1);
});

it("未附建议时从回答标题生成可编辑追问，忽略示例代码中的标题", async () => {
  const chat = renderChat([message, assistantMessage("## 缓存淘汰策略\n比较 LRU 和 LFU 在资源受限场景下的表现。\n```python\n# 不应提取\nprint(1)\n```")]);
  const panel = screen.getByRole("region", { name: "接下来可以" });
  expect(panel).not.toHaveTextContent("不应提取");
  const suggestion = within(panel).getByRole("button", { name: /缓存淘汰策略.*测试/ });
  fireEvent.click(suggestion);
  await waitFor(() => expect(screen.getByLabelText("输入消息")).toHaveValue(suggestion.getAttribute("aria-label")));
  expect(chat.onSend).not.toHaveBeenCalled();
});

const followUpAnswer = "产品方案\n\n~~~choices\n" + JSON.stringify({
  title: "接下来可以", items: ["估算开发成本", "比较落地方案", "估算开发成本"]
}) + "\n~~~";

it.each([
  ["哈喽啊", "哈喽！我是团团 👋\n\n有什么可以帮你的吗？比如整理资料、写作辅助。"],
  ["你好呀～👋", followUpAnswer],
  ["Hi there!", followUpAnswer]
])("纯问候「%s」不展示模板或模型生成的追问", (content, answer) => {
  renderChat([{ ...message, content }, assistantMessage(answer)]);
  expect(screen.queryByRole("region", { name: "接下来可以" })).toBeNull();
});

it("问候后带具体任务仍保留追问", () => {
  renderChat([{ ...message, content: "哈喽啊，帮我比较两个产品方案" }, assistantMessage(followUpAnswer)]);
  expect(screen.getByRole("button", { name: "比较落地方案" })).toBeVisible();
});

it("仅最新回答提供去重的追问，保留草稿且不自动发送", async () => {
  const chat = renderChat([message, assistantMessage(followUpAnswer), { ...message, id: 13 }, assistantMessage(followUpAnswer, 14)]);
  const input = screen.getByLabelText("输入消息");
  fireEvent.change(input, { target: { value: "补充要求" } });
  fireEvent.click(screen.getByRole("button", { name: "估算开发成本" }));
  await waitFor(() => expect(input).toHaveValue("补充要求\n估算开发成本"));
  expect(input).toHaveFocus();
  expect(chat.onSend).not.toHaveBeenCalled();
});

it("生成中隐藏后续建议", () => {
  renderChat([message, assistantMessage(followUpAnswer)], { chatBusy: true });
  expect(screen.queryByRole("button", { name: "估算开发成本" })).toBeNull();
});

it("沉浸阅读保留 Markdown，字号可调整且 Esc 退出", async () => {
  renderChat([message, assistantMessage("## 项目方案\n正文")]);
  fireEvent.click(screen.getByRole("button", { name: "沉浸阅读" }));
  const dialog = await screen.findByRole("dialog", { name: "沉浸阅读" });
  expect(within(dialog).getByRole("heading", { name: "项目方案" })).toBeVisible();
  fireEvent.click(within(dialog).getByLabelText("增大字号"));
  expect(within(dialog).getByRole("article")).toHaveStyle({ fontSize: "20px" });
  fireEvent.keyDown(dialog, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "沉浸阅读" })).toBeNull());
  expect(screen.getByRole("heading", { name: "项目方案" })).toBeVisible();
});

it("上下文仅展示服务端记录的占用，接近上限时给出提示", async () => {
  const agent: AgentRunResult = {
    status: "done", events: [], rounds: 1, provider: "test", platform: "test",
    answer_context: { input_tokens: 900, context_limit: 1000, history_count: 6, memory_ids: [7] }
  };
  renderChat([message, { ...assistantMessage("回答"), payload: { agent } }]);
  fireEvent.click(screen.getByLabelText("查看回答上下文"));
  const panel = await screen.findByRole("dialog", { name: "回答上下文" });
  expect(panel).toHaveTextContent("90%");
  expect(panel).toHaveTextContent("可压缩历史消息 · 6");
  expect(panel).toHaveTextContent("相关记忆 · 1");
  expect(panel).toHaveTextContent("已接近上下文上限");
});

it("切换会话后清除上一条回答的阅读视图和追问", async () => {
  const chat = renderChat([message, assistantMessage(followUpAnswer)]);
  fireEvent.click(screen.getByRole("button", { name: "沉浸阅读" }));
  await screen.findByRole("dialog", { name: "沉浸阅读" });
  chat.view.rerender(<ChatWorkspace {...chat} currentConversationId={99} messages={[{ ...message, id: 98 }, assistantMessage("其他回答", 99)]} />);
  expect(screen.queryByRole("dialog", { name: "沉浸阅读" })).toBeNull();
  expect(screen.queryByRole("button", { name: "估算开发成本" })).toBeNull();
  expect(await screen.findByText("其他回答")).toBeVisible();
});

it("已有上下文偏好时，清空草稿后圆环仍显示上次实测", async () => {
  const agent: AgentRunResult = { status: "done", events: [], rounds: 1, provider: "test", platform: "test",
    answer_context: { input_tokens: 900, context_limit: 1000, history_count: 2, memory_ids: [] } };
  const chat = renderChat([message, { ...assistantMessage("回答"), payload: { agent } }]);
  chat.view.rerender(<ChatWorkspace {...chat}
    contextOptions={{ compact: true, pause_memory: false, excluded_turns: [], excluded_attachments: [] }}
    onPreviewContext={async () => ({ estimated_tokens: 230, context_limit: 1000, before_chars: 0, after_chars: 0, changes: [], summary: "" })} />);
  const input = screen.getByLabelText("输入消息");
  const ring = screen.getByLabelText("查看回答上下文");
  fireEvent.change(input, { target: { value: "继续" } });
  await waitFor(() => expect(ring).toHaveAccessibleDescription("下轮预估 23%"));
  fireEvent.change(input, { target: { value: "" } });
  expect(ring).toHaveAccessibleDescription("已用 90%");
});

it("未上报用量时不推算占比，也不展示不完整的建议", async () => {
  const agent: AgentRunResult = { status: "done", events: [], rounds: 1, provider: "test", platform: "test" };
  renderChat([message, { ...assistantMessage('正文\n\n~~~choices\n{"title":"接下来可以","items":[\n~~~'), payload: { agent } }]);
  expect(screen.queryByText("暂时无法显示快捷选项")).toBeNull();
  fireEvent.click(screen.getByLabelText("查看回答上下文"));
  const panel = await screen.findByRole("dialog", { name: "回答上下文" });
  expect(panel).toHaveTextContent("未记录输入用量");
  expect(screen.queryByRole("progressbar", { name: "上下文占用" })).toBeNull();
  expect(panel).not.toHaveTextContent("%");
});

it("可切换建议，快捷键仅发送一次", () => {
  const chat = renderChat([message, assistantMessage(followUpAnswer)]);
  expect(document.querySelector(".chat-composer")).toHaveAttribute("data-glow", "idle");
  expect(screen.queryByRole("button", { name: "隐藏追问建议" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText("换一组建议"));
  const button = screen.getByRole("button", { name: "分析可行性与风险：估算开发成本" });
  fireEvent.keyDown(button, { key: "Enter", ctrlKey: true });
  fireEvent.keyDown(button, { key: "Enter", ctrlKey: true, repeat: true });
  expect(chat.onSend).toHaveBeenCalledTimes(1);
  expect(chat.onSend).toHaveBeenCalledWith("分析可行性与风险：估算开发成本", [], [], false);
});

it("生成期间可以排队并撤回到草稿，不打断本轮", () => {
  const chat = renderChat([message], { chatBusy: true });
  const input = screen.getByLabelText("输入消息");
  fireEvent.change(input, { target: { value: "追加一张表" } });
  fireEvent.click(screen.getByLabelText("加入发送队列"));
  expect(input).toHaveValue("");
  fireEvent.click(within(screen.getByLabelText("待发消息")).getByText("编辑"));
  expect(input).toHaveValue("追加一张表");
  expect(chat.onSend).not.toHaveBeenCalled();
});

it("仅成功结束后发送排队文字，保留另写的草稿", async () => {
  const agent: AgentRunResult = { status: "done", events: [], rounds: 1, provider: "test", platform: "test" };
  const chat = renderChat([message], { chatBusy: true });
  chat.onSend.mockResolvedValue(undefined);
  const input = screen.getByLabelText("输入消息");
  fireEvent.change(input, { target: { value: "继续对比" } });
  fireEvent.click(screen.getByLabelText("加入发送队列"));
  fireEvent.change(input, { target: { value: "稍后再发" } });
  chat.view.rerender(<ChatWorkspace {...chat} chatBusy={false} latestAgent={agent} messages={[message, { ...assistantMessage("完成"), payload: { agent } }]} />);
  await waitFor(() => expect(chat.onSend).toHaveBeenCalledWith("继续对比", [], [], false));
  expect(input).toHaveValue("稍后再发");
  expect(chat.onSend).toHaveBeenCalledTimes(1);
});

it("排队联网消息保存入队时的时间和站点限制", async () => {
  const chat = renderChat([message], { chatBusy: true });
  const options = { version: 1 as const, enabled: true, topic: "auto" as const, source_preference: "none" as const,
    strategy: "required" as const, time_range: "day" as const, include_domains: ["example.org"] };
  chat.view.rerender(<ChatWorkspace {...chat} webSearchEnabled webSearchOptions={options} />);
  chat.onSend.mockResolvedValue(undefined);
  fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "查询" } });
  fireEvent.click(screen.getByLabelText("加入发送队列"));
  const agent: AgentRunResult = { status: "done", events: [], rounds: 1, provider: "test", platform: "test" };
  chat.view.rerender(<ChatWorkspace {...chat} chatBusy={false} messages={[message, { ...assistantMessage("完成"), payload: { agent } }]} />);
  await waitFor(() => expect(chat.onSend).toHaveBeenCalledWith("查询", [], [], true, undefined, undefined, options));
});

it("取消排队可以撤销，生成失败不会自动发送", () => {
  const chat = renderChat([message], { chatBusy: true });
  fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "补充数据" } });
  fireEvent.click(screen.getByLabelText("加入发送队列"));
  fireEvent.click(screen.getByText("取消排队"));
  fireEvent.click(screen.getByText("撤销"));
  chat.view.rerender(<ChatWorkspace {...chat} chatBusy={false} sendError="连接中断" />);
  expect(screen.getByLabelText("待发消息")).toHaveTextContent("补充数据");
  expect(chat.onSend).not.toHaveBeenCalled();
});

it("切换对话不会将待发文字带入新会话，切回原对话后保留其队列并支持立即发送", async () => {
  const chat = renderChat([message], { chatBusy: true });
  chat.onSend.mockResolvedValue(undefined);
  chat.onStop.mockResolvedValue(undefined);
  fireEvent.change(screen.getByLabelText("输入消息"), { target: { value: "原会话排队问题" } });
  fireEvent.click(screen.getByLabelText("加入发送队列"));

  const agent: AgentRunResult = { status: "done", events: [], rounds: 1, provider: "test", platform: "test" };
  chat.view.rerender(<ChatWorkspace {...chat} currentConversationId={71} chatBusy={false}
    messages={[message, { ...assistantMessage("另一个会话"), payload: { agent } }]} />);
  expect(chat.onSend).not.toHaveBeenCalled();
  expect(screen.queryByLabelText("待发消息")).toBeNull();

  chat.view.rerender(<ChatWorkspace {...chat} currentConversationId={1} chatBusy
    messages={[message]} />);
  expect(screen.getByLabelText("待发消息")).toHaveTextContent("原会话排队问题");

  fireEvent.click(within(screen.getByLabelText("待发消息")).getByText("立即发送"));
  expect(chat.onStop).toHaveBeenCalledOnce();
  chat.view.rerender(<ChatWorkspace {...chat} currentConversationId={1} chatBusy={false}
    messages={[message]} />);
  await waitFor(() => expect(chat.onSend).toHaveBeenCalledWith("原会话排队问题", [], [], false));
});

it("在停止输入 300ms 后自动持久化当前会话草稿", () => {
  vi.useFakeTimers();
  try {
    const drafts = new Map<number, string>();
    const onPersistComposerDrafts = vi.fn();
    renderChat([message], { composerDrafts: drafts, onPersistComposerDrafts });
    fireEvent.change(screen.getByRole("textbox", { name: "输入消息" }), { target: { value: "防抖自动保存" } });
    expect(onPersistComposerDrafts).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(drafts.get(conversation.id)).toBe("防抖自动保存");
    expect(onPersistComposerDrafts).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("命中 revealMessageId 时高亮目标消息并触发回调", () => {
  vi.useFakeTimers();
  const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    cb(0);
    return 1;
  });
  try {
    const target: ChatMessage = { id: 99, role: "assistant", content: "匹配的历史答案", created_at: "2026-10-10T00:00:05Z" };
    const onRevealedMessage = vi.fn();
    renderChat([message, target], { revealMessageId: 99, onRevealedMessage });
    expect(onRevealedMessage).toHaveBeenCalledTimes(1);
    const row = document.querySelector<HTMLElement>('[data-message-id="99"]');
    expect(row?.classList.contains("is-search-target")).toBe(true);
    vi.advanceTimersByTime(2400);
    expect(row?.classList.contains("is-search-target")).toBe(false);
  } finally {
    raf.mockRestore();
    vi.useRealTimers();
  }
});

it("在 StrictMode 与帧前重渲染下仍保留 revealMessageId 的滚动和高亮", () => {
  vi.useFakeTimers();
  let nextId = 1;
  const frames = new Map<number, FrameRequestCallback>();
  const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    const id = nextId++;
    frames.set(id, cb);
    return id;
  });
  const caf = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    frames.delete(id);
  });
  try {
    const target: ChatMessage = { id: 100, role: "assistant", content: "StrictMode 命中消息", created_at: "2026-10-10T00:00:06Z" };
    const onRevealedMessage = vi.fn();
    const { view, ...props } = renderChat([message, target], { revealMessageId: 100, onRevealedMessage });
    view.rerender(
      <StrictMode>
        <ChatWorkspace {...props} revealMessageId={100} onRevealedMessage={() => onRevealedMessage()} />
      </StrictMode>
    );
    expect(frames.size).toBeGreaterThanOrEqual(1);
    act(() => {
      for (const [id, cb] of [...frames.entries()]) {
        frames.delete(id);
        cb(16);
      }
    });
    expect(onRevealedMessage).toHaveBeenCalledTimes(1);
    const row = document.querySelector<HTMLElement>('[data-message-id="100"]');
    expect(row?.classList.contains("is-search-target")).toBe(true);
  } finally {
    raf.mockRestore();
    caf.mockRestore();
    vi.useRealTimers();
  }
});

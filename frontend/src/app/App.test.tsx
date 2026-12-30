import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultAgentSettings } from "../constants";
import { ThemeProvider } from "../features/appearance/ThemeProvider";
import type { ChatImageProposalServices, ChatSessionContext } from "../features/chat/types";
import type { Conversation } from "../types";
import { App } from "./App";

const api = vi.hoisted(() => ({ fetchJson: vi.fn<(path: string, options?: RequestInit) => Promise<unknown>>() }));
const state = vi.hoisted(() => ({
  chatWorkspaceMounts: 0,
  chatWorkspaceVisible: [] as Array<boolean | undefined>,
  chatImageProposals: [] as Array<ChatImageProposalServices | undefined>,
  chatSessionContexts: [] as Array<ChatSessionContext | undefined>,
  chatOnRegenerate: undefined as ((userMessageId: number) => Promise<void>) | undefined,
  chatOnWebSearchChange: undefined as ((enabled: boolean) => void) | undefined,
  chatWebSearchOptions: undefined as unknown,
  documentDialogMounts: 0,
  homeActiveProps: [] as Array<boolean | undefined>,
  homeCreationOnOpen: undefined as ((content: string) => void) | undefined,
}));
const conversations = vi.hoisted(() => ({
  conversations: [] as Conversation[],
  currentConversationId: null as number | null,
  conversationBusy: false,
  conversationDialog: null,
  setConversationDialog: vi.fn(),
  renameConversation: vi.fn(),
  removeConversation: vi.fn(),
  setConversations: vi.fn(),
  setCurrentConversationId: vi.fn(),
  setConversationBusy: vi.fn(),
  invalidateConversationReads: vi.fn(),
  refreshConversations: vi.fn().mockResolvedValue([])
}));
const chat = vi.hoisted(() => ({
  chatMessages: [] as Array<{ id: number; role: "user" | "assistant"; content: string; created_at: string }>,
  chatBusy: false,
  modelUnavailable: null,
  chatAgentRef: { current: null },
  setChatMessages: vi.fn(),
  setChatBusy: vi.fn(),
  setRetryChatDraft: vi.fn(),
  setModelUnavailable: vi.fn(),
  refreshChat: vi.fn().mockResolvedValue(undefined),
  sendChatMessage: vi.fn().mockResolvedValue(true)
}));
const library = vi.hoisted(() => ({
  libraryEditor: { name: "", privacyMode: "redacted" },
  librarySources: [],
  libraryFolders: [],
  pendingKnowledge: [],
  libraryLoaded: true,
  refreshLibrary: vi.fn().mockResolvedValue(undefined),
  setErrorMessage: (_message: string) => {},
  setNoticeMessage: (_message: string) => {}
}));

vi.mock("../api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("../api/client")>(),
  createApiClient: () => api.fetchJson,
  fetchWithTimeout: vi.fn()
}));
vi.mock("../page-prefetch", () => ({
  createPagePrefetcher: () => ({ prefetch: vi.fn(), prefetchWhenIdle: vi.fn() })
}));
vi.mock("../hooks/useAsyncPolling", () => ({ useAsyncPolling: vi.fn() }));
vi.mock("../features/chat/useConversations", () => ({ useConversations: () => conversations }));
vi.mock("../features/chat/useChatRun", () => ({ useChatRun: () => chat }));
vi.mock("../features/library/useLibrary", () => ({
  useLibrary: (options: { setErrorMessage: (m: string) => void; setNoticeMessage: (m: string) => void }) => {
    library.setErrorMessage = options.setErrorMessage;
    library.setNoticeMessage = options.setNoticeMessage;
    return {
      ...library,
      libraryBusy: false,
      sourceImportBusy: false,
      enhancedDocumentParse: false,
      setLibraryEditor: vi.fn(),
      setEnhancedDocumentParse: vi.fn(),
      organizeLibrarySource: vi.fn(),
      createLibraryFolder: vi.fn(),
      loadLibraryOriginal: vi.fn(),
      searchLibrarySources: vi.fn(),
      saveLibraryMetadata: vi.fn(),
      importLibraryFiles: vi.fn(),
      createPastedSource: vi.fn(),
      saveAttachmentToFiles: vi.fn(),
      updateLibrarySource: vi.fn(),
      downloadLibrarySource: vi.fn(),
      deleteLibrarySource: vi.fn()
    };
  }
}));
vi.mock("../components/AssistantSurface", () => ({
  AssistantSurface: ({ page, open, children }: { page: boolean; open: boolean; children: ReactNode }) => (
    <section hidden={!page && !open}>{children}</section>
  )
}));
vi.mock("../components/ChatWorkspace", () => ({
  ChatWorkspace: ({
    visible,
    imageProposals,
    sessionContext,
    onRegenerate,
    onWebSearchChange,
    webSearchOptions
  }: {
    visible?: boolean;
    imageProposals?: ChatImageProposalServices;
    sessionContext?: ChatSessionContext;
    onRegenerate?: (userMessageId: number) => Promise<void>;
    onWebSearchChange?: (enabled: boolean) => void;
    webSearchOptions?: unknown;
  }) => {
    const [mountedOnce] = useState(() => {
      state.chatWorkspaceMounts += 1;
      return true;
    });
    state.chatWorkspaceVisible.push(visible);
    state.chatImageProposals.push(imageProposals);
    state.chatSessionContexts.push(sessionContext);
    state.chatOnRegenerate = onRegenerate;
    state.chatOnWebSearchChange = onWebSearchChange;
    state.chatWebSearchOptions = webSearchOptions;
    return (
      <div data-testid="mock-chat-workspace" data-mounted={String(mountedOnce)} data-visible={String(visible)}>
        <input aria-label="工作区草稿状态" defaultValue="" />
      </div>
    );
  }
}));
vi.mock("../features/home/HomePage", () => ({
  HomePage: ({ active, creationEntry }: { active?: boolean; creationEntry?: { props: { onOpen: (content: string) => void } } }) => {
    state.homeActiveProps.push(active);
    state.homeCreationOnOpen = creationEntry?.props.onOpen;
    return (
      <section data-testid="mock-home-page" data-active={String(active)}>
        <h2>测试首页</h2>
      </section>
    );
  }
}));
vi.mock("../features/product/ProductPages", () => ({
  VideoPage: ({ initialTaskId }: { initialTaskId?: string }) => <h1>视频 {initialTaskId}</h1>
}));

function renderApp() {
  return render(
    <ThemeProvider>
      <App
        apiBase="/test-api"
        accessToken="test-only-session"
        onLogout={vi.fn()}
        user={{ email: "developer@example.test", has_avatar: false }}
        updateSession={vi.fn()}
      />
    </ThemeProvider>
  );
}

beforeEach(() => {
  state.chatWorkspaceMounts = 0;
  state.chatWorkspaceVisible = [];
  state.chatImageProposals = [];
  state.chatSessionContexts = [];
  state.chatOnRegenerate = undefined;
  state.chatOnWebSearchChange = undefined;
  state.chatWebSearchOptions = undefined;
  state.documentDialogMounts = 0;
  state.homeActiveProps = [];
  state.homeCreationOnOpen = undefined;
  conversations.conversations = [];
  conversations.currentConversationId = null;
  conversations.setCurrentConversationId.mockReset();
  chat.chatMessages = [];
  chat.refreshChat.mockClear();
  chat.sendChatMessage.mockClear();
  api.fetchJson.mockReset();
  api.fetchJson.mockImplementation(async (path) => {
    if (path === "/system/database-status") return { status: "ready" };
    if (path === "/system/announcement") return { enabled: false, title: "", body: "", level: "info" };
    if (path === "/channels/weixin") return { connected: false, enabled: false, error: "" };
    if (path === "/agent/settings") return { ...defaultAgentSettings, model_name: "test-model", api_key_configured: true };
    if (path === "/agent/model-connections") return { connections: [], profiles: [], default_profile_id: null };
    if (path === "/agent/capabilities" || path === "/attachments/config") return {};
    if (path.startsWith("/creation-records")) return { items: [], has_more: false };
    if (path.startsWith("/works?")) return { items: [], total: 0, has_more: false, counts: { image: 0, presentation: 0, trash: 0 } };
    throw new Error(`Unexpected mocked request: ${path}`);
  });
  localStorage.clear();
  window.history.replaceState(null, "", "#/home");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

it("opens the selected video creation record without starting a chat", async () => {
  const fallback = api.fetchJson.getMockImplementation()!;
  api.fetchJson.mockImplementation(async (path, options) => {
    if (path.startsWith("/creation-records?") && path.includes("kind=video")) return {
      items: [{ kind: "video", id: "clip-1", title: "极光海岸", status: "running", updated_at: "2026-10-14", conversation_id: null }],
      has_more: false,
    };
    return fallback(path, options);
  });
  renderApp();
  fireEvent.click(await screen.findByRole("button", { name: "记录" }));
  fireEvent.click(await screen.findByRole("button", { name: "视频" }));
  fireEvent.click(await screen.findByRole("button", { name: /极光海岸/ }));
  expect(await screen.findByRole("heading", { name: "视频 clip-1" })).toBeVisible();
  expect(window.location.hash).toBe("#/video?task=clip-1");
  expect(state.chatWorkspaceMounts).toBe(0);
});

describe("App performance gates", () => {
  it("opens the standalone gallery and refreshes it after visiting chat", async () => {
    const listRequests = () => api.fetchJson.mock.calls.filter(([path]) => path.startsWith("/works?"));
    renderApp();
    await screen.findByTestId("mock-home-page");
    fireEvent.click(screen.getAllByRole("link", { name: "我的作品" })[0]);
    await screen.findByText("还没有作品");
    expect(listRequests()).toHaveLength(1);
    expect(state.chatWorkspaceMounts).toBe(0);
    fireEvent.click(screen.getAllByRole("link", { name: "对话" })[0]);
    await screen.findByTestId("mock-chat-workspace");
    fireEvent.click(screen.getAllByRole("link", { name: "我的作品" })[0]);
    await screen.findByText("还没有作品");
    expect(listRequests()).toHaveLength(2);
  });

  it("defers ChatWorkspace mount until chat is opened, keeps it mounted across navigation, and memoizes props", async () => {
    const view = renderApp();
    expect(await screen.findByTestId("mock-home-page")).toHaveAttribute("data-active", "true");
    expect(state.chatWorkspaceMounts).toBe(0);
    expect(screen.queryByTestId("mock-chat-workspace")).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("link", { name: "对话" })[0]);
    const workspace = await screen.findByTestId("mock-chat-workspace");
    expect(state.chatWorkspaceMounts).toBe(1);
    expect(workspace).toHaveAttribute("data-visible", "true");

    const draftInput = screen.getByLabelText("工作区草稿状态");
    fireEvent.change(draftInput, { target: { value: "保留的草稿" } });

    // Streaming update in App should keep imageProposals and sessionContext references identical.
    const prevProposals = state.chatImageProposals.at(-1);
    const prevSessionContext = state.chatSessionContexts.at(-1);
    chat.chatMessages = [{ id: 1, role: "assistant", content: "流式回复中", created_at: "2026-10-08T00:00:00Z" }];
    view.rerender(
      <ThemeProvider>
        <App
          apiBase="/test-api"
          accessToken="test-only-session"
          onLogout={vi.fn()}
          user={{ email: "developer@example.test", has_avatar: false }}
          updateSession={vi.fn()}
        />
      </ThemeProvider>
    );
    expect(state.chatImageProposals.at(-1)).toBe(prevProposals);
    expect(state.chatSessionContexts.at(-1)).toBe(prevSessionContext);

    fireEvent.click(screen.getAllByRole("link", { name: "我的作品" })[0]);
    await screen.findByRole("heading", { name: "我的作品" });
    expect(screen.getByTestId("mock-chat-workspace")).toBe(workspace);
    expect(workspace).toHaveAttribute("data-visible", "false");
    expect(state.chatWorkspaceMounts).toBe(1);
    expect(draftInput).toHaveValue("保留的草稿");
  });

  it("sends home auto-send drafts directly without an empty refreshChat round-trip", async () => {
    const created: Conversation = {
      id: 99,
      title: "新对话",
      status: "active",
      summary: "",
      message_count: 0,
      task_status: "completed",
      updated_at: "2026-10-08T00:00:00Z"
    };
    const defaultImpl = api.fetchJson.getMockImplementation();
    api.fetchJson.mockImplementation(async (path, options) => {
      if (path === "/conversations" && options?.method === "POST") return created;
      return defaultImpl!(path, options);
    });
    conversations.setCurrentConversationId.mockImplementation((next: number | null | ((current: number | null) => number | null)) => {
      conversations.currentConversationId = typeof next === "function" ? next(conversations.currentConversationId) : next;
    });

    renderApp();
    expect(await screen.findByTestId("mock-home-page")).toBeInTheDocument();
    act(() => {
      state.homeCreationOnOpen?.("直接发送首页问题");
    });

    await waitFor(() => {
      expect(chat.sendChatMessage).toHaveBeenCalledWith("直接发送首页问题", [], [], false, undefined, undefined, 99,
        undefined, undefined, undefined, undefined, undefined, undefined);
    });
    expect(chat.refreshChat).not.toHaveBeenCalled();
  });

  it("renders enabled public announcement banner and lets the user dismiss it", async () => {
    const defaultImpl = api.fetchJson.getMockImplementation();
    api.fetchJson.mockImplementation(async (path, options) => {
      if (path === "/system/announcement") {
        return { enabled: true, title: "维护通知", body: "今晚升级", level: "warning" };
      }
      return defaultImpl!(path, options);
    });

    renderApp();
    expect(await screen.findByText("维护通知")).toBeInTheDocument();
    expect(screen.getByText("今晚升级")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "关闭公告" }));
    expect(screen.queryByText("维护通知")).not.toBeInTheDocument();
  });

  it("does not hijack '/' keydown to navigate into chat while the dashboard is active", async () => {
    renderApp();
    expect(await screen.findByTestId("mock-home-page")).toHaveAttribute("data-active", "true");
    fireEvent.keyDown(document.body, { key: "/" });
    expect(screen.queryByTestId("mock-chat-workspace")).not.toBeInTheDocument();
    expect(screen.getByTestId("mock-home-page")).toHaveAttribute("data-active", "true");
  });

  it("surfaces requires_upgrade error without prompting to rebuild the database", async () => {
    const defaultImpl = api.fetchJson.getMockImplementation();
    api.fetchJson.mockImplementation(async (path, options) => {
      if (path === "/system/database-status") {
        return { status: "requires_upgrade", reason: "数据库来自更新版本，请升级应用后打开" };
      }
      return defaultImpl!(path, options);
    });
    const confirmSpy = vi.spyOn(window, "confirm");

    renderApp();
    expect(await screen.findByText("数据库来自更新版本，请升级应用后打开")).toBeInTheDocument();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(api.fetchJson).not.toHaveBeenCalledWith("/system/database-rebuild", expect.anything());
  });

  it("copies conversation webSearchOptions when branching/regenerating a message", async () => {
    const original: Conversation = {
      id: 1, title: "原会话", status: "active", summary: "", message_count: 1, task_status: "completed",
      updated_at: "2026-10-08T00:00:00Z"
    };
    const branched: Conversation = {
      id: 2, title: "原会话", status: "active", summary: "", message_count: 1, task_status: "completed",
      updated_at: "2026-10-08T00:00:01Z"
    };
    conversations.conversations = [original];
    conversations.currentConversationId = 1;
    conversations.setCurrentConversationId.mockImplementation((next: number | null | ((current: number | null) => number | null)) => {
      conversations.currentConversationId = typeof next === "function" ? next(conversations.currentConversationId) : next;
    });
    chat.chatMessages = [{ id: 10, role: "user", content: "联网查询问题", created_at: "2026-10-08T00:00:00Z" }];
    const defaultImpl = api.fetchJson.getMockImplementation();
    api.fetchJson.mockImplementation(async (path, options) => {
      if (path === "/conversations/1/fork" && options?.method === "POST") return branched;
      if (path === "/conversations") return [branched, original];
      return defaultImpl!(path, options);
    });

    renderApp();
    fireEvent.click(screen.getAllByRole("link", { name: "对话" })[0]);
    await screen.findByTestId("mock-chat-workspace");
    act(() => { state.chatOnWebSearchChange?.(true); });
    expect(state.chatWebSearchOptions).toMatchObject({ enabled: true });

    await act(async () => { await state.chatOnRegenerate?.(10); });

    await waitFor(() => {
      expect(chat.sendChatMessage).toHaveBeenCalledWith(
        "联网查询问题", [], [], true, undefined, undefined, 2,
        undefined, undefined, undefined, undefined, [],
        expect.objectContaining({ enabled: true })
      );
    });
  });

  it("does not show the first-run onboarding guide on a fresh dashboard visit", async () => {
    window.localStorage.clear();
    renderApp();
    expect(await screen.findByTestId("mock-home-page")).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "先接上模型，再让它开始干活" })).not.toBeInTheDocument();
  });
});

import type { VersionLink } from "../features/chat/AnswerVersions";
import type { ChatMessage as VersionMessage } from "../features/chat/types";
import { readStorageItem, writeStorageItem } from "../storage";
import { useAgentPreferences } from "./useAgentPreferences";
import { useKeyboardHints } from "../hooks/useKeyboardHints";
import { useConversationModels } from "./useConversationModels";
import { ModelSettingsRoute } from "./ModelSettingsRoute";
import { useTheme } from "../features/appearance/ThemeProvider";
import { useWeixinBot } from '../features/chat/useWeixinBot';
import { useWeixinStatus } from '../features/chat/useWeixinStatus';
import { ExtensionPreviewProvider } from "../features/extensions/ExtensionPreviewContext";
import { LocalCitationProvider } from "../features/chat/LocalCitation";
import { PageMemory, usePageMemory, usePageScroll } from "./pageMemory";
import { PageLoading } from "../components/PageLoading";
import { downloadConversationMarkdown } from "../features/chat/conversationActions";
import { useImageEdits } from "../features/chat/useImageEdits";
import { useChatRun } from "../features/chat/useChatRun";
import { useAssistantActivity } from "../features/chat/assistantStream";
import { useConversationWebSearch } from "../features/chat/useConversationWebSearch";
import { createImageStudioApi } from "../features/product/imageStudioApi";
import { clearStudioBlobCache } from "../features/product/studioBlobCache";
import { useLibrary } from "../features/library/useLibrary";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createApiClient, fetchWithTimeout } from "../api/client";
import { sessionHeaders } from "../api/sessionHeaders";
import { createDocumentReviewService } from "../features/chat/document-review-service";
import { createVoiceInputService } from "../features/chat/voiceInput";
import type { AuthUser, UpdateSession } from "../features/auth/session";
import { AssistantSurface } from "../components/AssistantSurface";
import { AIWorkspaceModules } from "../features/chat/AIWorkspaceModules";
import { AppSidebar, type ProductNavKey } from "../components/AppSidebar";
import { AppIdentityMenu } from "../components/AppIdentityMenu";
import { AppTopBar } from "../components/AppTopBar";
import { ActionButton } from "../components/ui/ActionButton";
import { Dialog, DialogContent, DialogClose } from "../components/ui/Dialog";
import type { AttachmentConfig, ChatAttachment, ContextPreview, WebSearchOptions } from "../features/chat/types";
import type { ArtifactManifest } from "../features/chat/result-types";
import { StoredCreationEntry } from "../features/home/CreationEntry";
import { ComposerModelPicker } from "../features/chat/ComposerModelPicker";
import { CreationRecordsPopover } from "../features/product/CreationRecords";
import type { TaskCenterView, TaskSource } from "../features/product/TaskCenter";
import { CommandContext } from "../features/product/commandContext";
import type { SearchHit } from "../features/product/GlobalSearch";
import type { CreationRecord } from "../features/product/creationRecordsApi";
import type { ImageCreationDraft } from "../features/product/ImageWorkspacePage";
import { createProjectsApi, type Project, type ProjectItem } from "../features/product/projectsApi";
import { pageMeta, topbarSectionForPage } from "../constants";
import { createPagePrefetcher } from "../page-prefetch";
import { createRouteDataCache, requiredDataForRoute, type RouteDataKey } from "../route-data";
import { useAsyncPolling } from "../hooks/useAsyncPolling";
import type { AppRoute } from "../routing";
import type { AgentCapabilities, Conversation, LibraryEditor, LibrarySourceDetail } from "../types";
import { useAppRoute } from "./useAppRoute";
import { useHomeCreation } from "./useHomeCreation";
import { useWorkspaceConversations } from "./useWorkspaceConversations";
import { Toast } from "@base-ui/react/toast";
import { Feedback, FeedbackViewport } from "../components/ui/Feedback";
import { ListTodo, Search, X } from "lucide-react";
import "../AppStyles";

const loadChatWorkspace = () => import("../components/ChatWorkspace");
const loadAgUiClient = () => import("@ag-ui/client");

const loadHomePage = () => import("../features/home/HomePage");

const loadSettingsWorkspace = () => import("../features/settings/SettingsWorkspace");

const loadMyFilesView = () => import("../features/library/MyFilesView");

const loadAccountSettingsPage = () => import("../features/settings/AccountSettingsPage");

const loadMemorySettingsPage = () => import("../features/settings/MemorySettingsPage");

const ChatWorkspace = lazy(() => loadChatWorkspace().then((module) => ({
  default: module.ChatWorkspace
})));

const HomePage = lazy(() => loadHomePage().then((module) => ({
  default: module.HomePage
})));

const AgentOperationsDashboard = lazy(() => import("../features/settings/AgentOperationsDashboard").then((module) => ({
  default: module.AgentOperationsDashboard
})));

const SettingsWorkspace = lazy(() => loadSettingsWorkspace().then((module) => ({
  default: module.SettingsWorkspace
})));

const SettingsOverview = lazy(() => loadSettingsWorkspace().then((module) => ({
  default: module.SettingsOverview
})));

const ExtensionsPage = lazy(() => import("../features/extensions/ExtensionsPage").then((module) => ({ default: module.ExtensionsPage })));
const SkillsCenterPage = lazy(() => import("../features/extensions/SkillsCenterPage").then((module) => ({ default: module.SkillsCenterPage })));

const MyFilesView = lazy(() => loadMyFilesView().then((module) => ({
  default: module.MyFilesView
})));

const AccountSettingsPage = lazy(() => loadAccountSettingsPage().then((module) => ({
  default: module.AccountSettingsPage
})));

const MemorySettingsPage = lazy(() => loadMemorySettingsPage().then((module) => ({
  default: module.MemorySettingsPage
})));

const AppearanceSettingsPage = lazy(() => import("../features/settings/AppearanceSettingsPage").then((module) => ({
  default: module.AppearanceSettingsPage
})));

const PersonalizationSettingsPage = lazy(() => import("../features/settings/PersonalizationSettingsPage").then((module) => ({
  default: module.PersonalizationSettingsPage
})));

const AgentKernelSettings = lazy(() => import("../features/settings/AgentKernelSettings").then((module) => ({
  default: module.AgentKernelSettings
})));

const WeixinSettingsPage = lazy(() => import("../features/settings/WeixinSettingsPage").then((module) => ({
  default: module.WeixinSettingsPage
})));

const VideoPage = lazy(() => import("../features/product/ProductPages").then((module) => ({
  default: module.VideoPage
})));

const loadWorksPage = () => import("../features/product/WorksPage");
const WorksPage = lazy(() => loadWorksPage().then((module) => ({
  default: module.WorksPage
})));

const ImageWorkspacePage = lazy(() => import("../features/product/ImageWorkspacePage").then((module) => ({
  default: module.ImageWorkspacePage
})));

const ProjectsPage = lazy(() => import("../features/product/ProjectsPage").then((module) => ({
  default: module.ProjectsPage
})));

const TaskCenter = lazy(() => import("../features/product/TaskCenter").then((module) => ({
  default: module.TaskCenter
})));

const GlobalSearch = lazy(() => import("../features/product/GlobalSearch").then((module) => ({
  default: module.GlobalSearch
})));

const ConversationDialog = lazy(() => import("../components/ConversationDialog").then((module) => ({
  default: module.ConversationDialog
})));

const pagePrefetcher = createPagePrefetcher({
  chat: () => Promise.all([loadChatWorkspace(), loadAgUiClient()]),
  library: loadMyFilesView,
  account: () => Promise.all([loadSettingsWorkspace(), loadAccountSettingsPage()]),
  memory: () => Promise.all([loadSettingsWorkspace(), loadMemorySettingsPage()]),
  dashboard: loadHomePage,
  works: loadWorksPage,
  skills: () => import("../features/extensions/SkillsCenterPage"),
  settings: loadSettingsWorkspace
});

function preferenceKey(base: string, email: string) {
  return `${base}:${email}`;
}

function readPreference(base: string, email: string) {
  return readStorageItem(preferenceKey(base, email)) ?? readStorageItem(base);
}

function appTopBarShowsTitle(route: AppRoute): boolean {
  return route.section === "settings";
}

export function App({
  apiBase,
  accessToken,
  onLogout,
  user,
  updateSession
}: {
  apiBase: string;
  accessToken: string;
  onLogout: () => void;
  user: AuthUser;
  updateSession: UpdateSession;
}) {
  const userEmail = user.email;
  const fetchJson = useMemo(() => createApiClient(apiBase, accessToken), [apiBase, accessToken]);
  const imageStudioApi = useMemo(() => createImageStudioApi(apiBase, accessToken, fetchJson), [apiBase, accessToken, fetchJson]);
  const documentReviewService = useMemo(() => createDocumentReviewService(apiBase, accessToken), [apiBase, accessToken]);
  const voiceInput = useMemo(() => createVoiceInputService(fetchJson), [fetchJson]);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [avatarEpoch, setAvatarEpoch] = useState(0);
  const [railPreference, setRailPreference] = useState(() => readPreference("tuantuan-sidebar", userEmail));
  const [compactWindow, setCompactWindow] = useState(() => window.innerWidth > 820 && window.innerWidth < 1024);
  useEffect(() => {
    const resize = () => setCompactWindow(window.innerWidth > 820 && window.innerWidth < 1024);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const sidebarCollapsed = railPreference ? railPreference === "collapsed" : compactWindow;
  const { appRoute, navigateRoute, navigationIntent, setActiveView, direction } = useAppRoute();
  const [projectsRevision, setProjectsRevision] = useState(0);
  const [visitedImageWorkspace, setVisitedImageWorkspace] = useState(appRoute.section === "images");
  useEffect(() => { if (appRoute.section === "images") setVisitedImageWorkspace(true); }, [appRoute.section]);
  const activeView = appRoute.section;
  const [visibleMessageCount, setVisibleMessageCount] = useState(12);
  const [errorMessage, setErrorMessage] = useState("");
  const feedback = useMemo(() => Toast.createToastManager<object>(), [apiBase, user.id, userEmail]);
  const setNoticeMessage = useCallback((message: string) => {
    if (message) feedback.add({ title: message, timeout: 3600 });
  }, [feedback]);
  const [announcement, setAnnouncement] = useState<{ enabled: boolean; title: string; body: string; level: "info" | "warning" | "danger" } | null>(null);
  const [announcementDismissed, setAnnouncementDismissed] = useState(false);
  const workspaceConversations = useWorkspaceConversations({ appRoute, navigateRoute, fetchJson, userEmail, setActiveView, setErrorMessage, setNoticeMessage });
  const {
    invalidateConversationReads, conversations, setConversations, currentConversation, currentConversationId, currentConversationIdRef,
    selectConversation, loadInitialConversations, openAgentRunConversation, ensurePresentationConversation, conversationBusy, setConversationBusy,
    conversationDialog, setConversationDialog, refreshConversations, searchConversations, createNewConversation, archiveConversation,
    renameConversation, removeConversation, composerDrafts, draftConversationIds, persistComposerDrafts, pinnedConversationIds, togglePinnedConversation,
    conversationFolders, conversationFolderAssignments, createConversationFolder, renameConversationFolder, removeConversationFolder, assignConversationFolder
  } = workspaceConversations;
  const {
    libraryEditor, librarySources, libraryFolders,
    organizeLibrarySource, createLibraryFolder, loadLibraryOriginal, searchLibrarySources,
    libraryBusy, sourceImportBusy, enhancedDocumentParse,
    setLibraryEditor, setEnhancedDocumentParse, refreshLibrary,
    saveLibraryMetadata, importLibraryFiles, createPastedSource,
    saveAttachmentToFiles, updateLibrarySource, downloadLibrarySource, deleteLibrarySource
  } = useLibrary({ fetchJson, apiBase, accessToken, setErrorMessage, setNoticeMessage });
  const [openLibraryResultId, setOpenLibraryResultId] = useState<number | null>(null);
  const [libraryAttachments, setLibraryAttachments] = useState<{ conversationId: number; attachments: ChatAttachment[] } | null>(null);
  const creationScope = JSON.stringify([apiBase, userEmail]);
  const { memory: pageMemory, clear: clearMemory } = usePageMemory(JSON.stringify([apiBase, user.id, userEmail]));
  const pageContent = useRef<HTMLElement>(null);
  usePageScroll(pageMemory, appRoute.section === "settings" ? "settings." + appRoute.page : activeView, pageContent);
  useEffect(() => {
    // 创作入口可能产生新作品，下次进入列表要重新获取。
    if (["images", "video", "files", "chat", "dashboard"].includes(activeView)) {
      pageMemory.delete("works.snapshot.v3");
    }
  }, [activeView, pageMemory]);
  const [worksImageDraft, setWorksImageDraft] = useState<ImageCreationDraft | undefined>(undefined);
  const [initialImageEdit, setInitialImageEdit] = useState(false);
  const [projectCatalog, setProjectCatalog] = useState<{ scope: string; items: Project[] }>();
  const projects = projectCatalog?.scope === creationScope ? projectCatalog.items : undefined;
  const [taskCenter, setTaskCenter] = useState<{ scope: string; view: TaskCenterView; focusId?: string } | null>(null);
  const [searchScope, setSearchScope] = useState<string | null>(null);
  const { migrateHomeTheme, setPreference, resolved: resolvedTheme } = useTheme();
  useEffect(() => { migrateHomeTheme(userEmail); }, [migrateHomeTheme, userEmail]);
  const skillSelectionScopeFor = (id: number | null) => JSON.stringify([apiBase, user.id ?? user.email, id]);
  const skillSelectionScope = skillSelectionScopeFor(appRoute.section === "chat" ? appRoute.conversationId ?? currentConversationId : currentConversationId);
  const [chatSkillSelection, setChatSkillSelection] = useState<{ scope: string; id: string | null | undefined }>({ scope: "", id: undefined });
  const selectedSkillId = chatSkillSelection.scope === skillSelectionScope ? chatSkillSelection.id : undefined;
  const [capabilities, setCapabilities] = useState<AgentCapabilities | null>(null);
  const conversationWebSearch = useConversationWebSearch(apiBase, user, currentConversationId);
  const webSearchAvailable = capabilities?.web_research?.enabled === true;
  const webSearchEnabled = webSearchAvailable && conversationWebSearch.enabled;
  const { contextOptions, contextPreferences, retryCompact, onContextChange, chatMessages, setChatMessages, olderMessageCount = 0, loadOlderMessages, loadAllOlderMessages, loadMessagesAround, prefetchConversation, invalidateMessageCache, chatBusy, conversationRunStatuses, modelUnavailable, setModelUnavailable, sendError, retryChatDraft, setRetryChatDraft, chatAgentRef, taskCancelBusy, chatAttachmentBusy, refreshChat, uploadChatAttachment, loadChatAttachment, removeChatAttachment, sendChatMessage, retryChatMessage, retryAttachment, stopChatGeneration, deleteChatTurn, cancelCurrentTask } = useChatRun({ contextScope: JSON.stringify([apiBase, user.id, userEmail]), apiBase, accessToken, fetchJson, selectedSkillId, currentConversationId, currentConversationIdRef, webSearchEnabled, webSearchOptions: conversationWebSearch.options, modelProfileId: currentConversation?.model_profile_id ?? null, setErrorMessage, setNoticeMessage, refreshConversations, onLibraryChanged: refreshLibrary });
  const pendingAroundRef = useRef<{ conversationId: number; messageId: number } | null>(null);
  const [revealTarget, setRevealTarget] = useState<{ conversationId: number; messageId: number } | null>(null);
  const handleRevealedMessage = useCallback(() => setRevealTarget(null), []);
  function handleSelectConversation(conversationId: number, targetMessageId?: number | null) {
    if (conversationId === currentConversationId) {
      if (targetMessageId) {
        setVisibleMessageCount(Number.MAX_SAFE_INTEGER);
        setRevealTarget({ conversationId, messageId: targetMessageId });
        if (!chatMessages.some((item) => item.id === targetMessageId)) {
          void loadMessagesAround(conversationId, targetMessageId, () => currentConversationIdRef.current === conversationId);
        }
      }
      return;
    }
    if (targetMessageId) {
      pendingAroundRef.current = { conversationId, messageId: targetMessageId };
      setRevealTarget({ conversationId, messageId: targetMessageId });
    } else {
      pendingAroundRef.current = null;
      setRevealTarget(null);
    }
    selectConversation(conversationId);
  }
  const [attachmentConfig, setAttachmentConfig] = useState<AttachmentConfig | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [hasOpenedChat, setHasOpenedChat] = useState(() => activeView === "chat" || assistantOpen);
  useEffect(() => {
    if (activeView === "chat" || assistantOpen) setHasOpenedChat(true);
  }, [activeView, assistantOpen]);
  const versionsKey = "tuantuan-versions:" + creationScope;
  const [versions, setVersions] = useState<VersionLink[][]>(() => {
    const raw = readStorageItem(versionsKey);
    if (!raw) return [];
    try {
      const groups: unknown = JSON.parse(raw);
      return Array.isArray(groups) ? groups.filter(group => Array.isArray(group) &&
        group.every(link => Number.isSafeInteger(link?.conversation) &&
          (link.question === null || Number.isSafeInteger(link.question)))) : [];
    } catch { return []; }
  });
  const branching = useRef(false);
  const branchSend = useRef<{ id: number; content: string; webSearchOptions?: WebSearchOptions } | null>(null);
  async function branch(before?: number, draft?: string, regenerate = false) {
    if (!currentConversationId || chatBusy || branching.current) return;
    const original = chatMessages.find(message => message.id === before);
    const sourceWebSearch = conversationWebSearch.options;
    const hasCustomWebSearch = sourceWebSearch.enabled
      || (sourceWebSearch.strategy !== undefined && sourceWebSearch.strategy !== "auto")
      || sourceWebSearch.topic !== "auto"
      || sourceWebSearch.source_preference !== "none"
      || Boolean(sourceWebSearch.time_range)
      || Boolean(sourceWebSearch.include_domains?.length)
      || Boolean(sourceWebSearch.provider);
    branching.current = true;
    try {
      const restoreAttachments = regenerate && Boolean(original?.payload?.attachments?.length);
      const { draft_attachments: attachments, ...target } = await fetchJson<Conversation & { draft_attachments?: ChatAttachment[] }>("/conversations/" + currentConversationId + "/fork", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kernel: currentConversation?.kernel ?? "tuantuan", before_message_id: before, restore_attachments: restoreAttachments })
      });
      setConversations(items => [target, ...items]);
      if (currentConversationIdRef.current !== currentConversationId) return;
      if (hasCustomWebSearch) conversationWebSearch.setOptions(sourceWebSearch, target.id);
      if (regenerate && original) {
        const previous = versions.find(group => group.some(v => v.conversation === currentConversationId &&
          (v.question === before || v.question === null && original === chatMessages[0])));
        const group = previous ?? [{ conversation: currentConversationId, question: original.id }];
        const next = [...versions.filter(items => items !== previous), [...group, { conversation: target.id, question: null }]];
        setVersions(next);
        writeStorageItem(versionsKey, JSON.stringify(next));
        if (!restoreAttachments) branchSend.current = { id: target.id, content: draft ?? original.content, webSearchOptions: sourceWebSearch };
        if (restoreAttachments) {
          composerDrafts.set(target.id, draft ?? original.content);
          if (attachments?.length) setLibraryAttachments({ conversationId: target.id, attachments });
          setNoticeMessage(attachments?.length ? "已保留原对话，可在新分支编辑问题和附件后发送。" : "未能恢复附件，请重新添加后发送。");
        }
      }
      if (!regenerate && draft && before) composerDrafts.set(target.id, draft);
      if (!regenerate && draft && !before) branchSend.current = { id: target.id, content: draft, webSearchOptions: sourceWebSearch };
      selectConversation(target.id);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "创建分支失败，原对话已保留");
    } finally { branching.current = false; }
  }
  const chatInputRef = useRef<HTMLTextAreaElement | null>(null);
  const [databaseReady, setDatabaseReady] = useState(false);
  useEffect(() => {
    if (!databaseReady || activeView !== "chat") return;
    const controller = new AbortController();
    void createProjectsApi(fetchJson).list(controller.signal).then(({ items }) => {
      if (!controller.signal.aborted) setProjectCatalog({ scope: creationScope, items });
    }).catch(() => {});
    return () => controller.abort();
  }, [activeView, creationScope, databaseReady, fetchJson, projectsRevision]);
  const databaseInitializationRef = useRef<Promise<void> | null>(null);
  const routeDataCache = useMemo(() => createRouteDataCache<RouteDataKey>(30_000), [fetchJson, userEmail]);
  const agentPreferences = useAgentPreferences({
    fetchJson, userEmail, invalidateRouteData: routeDataCache.invalidate, setCapabilities, setModelUnavailable, setErrorMessage, setNoticeMessage,
    modelCatalogEnabled: databaseReady && (appRoute.section === "dashboard" || appRoute.section === "chat"
      || (appRoute.section === "settings" && appRoute.page === "model"))
  });
  const {
    modelSettingsScope, modelSettingsReady, modelSettingsLoadError, modelSettingsEditing, modelSaveUnknown,
    savedAgentSettings, agentSettingsBusy, modelCatalog, kernels, changeDefaultKernel,
    refreshAgentSettings, refreshModelMonitor, refreshModelCapabilities, refreshCapabilities, retryAgentSettings
  } = agentPreferences;
  const homeCreation = useHomeCreation({
    fetchJson, userEmail, creationScope, databaseReady, chatBusy, clearChatMessages: () => setChatMessages([]),
    webSearchAvailable, selectNewConversationWebSearch: (id, enabled, options) => options
      ? conversationWebSearch.setOptions(options, id) : conversationWebSearch.setEnabled(enabled, id),
    selectNewConversationSkill: (id, skillId) => setChatSkillSelection({ id: skillId, scope: skillSelectionScopeFor(id) }),
    setErrorMessage, setNoticeMessage, navigateRoute, currentConversationId, conversationBusy, setConversationBusy,
    invalidateConversationReads, setConversations, selectConversation
  });
  const selectHomeSkill = (skillId: string | null) => homeCreation.updateForm(form => ({ ...form, skillId }));
  const autoSendDraftRef = useRef(homeCreation.autoSendDraft);
  autoSendDraftRef.current = homeCreation.autoSendDraft;
  const conversationModels = useConversationModels({
    fetchJson, scope: modelSettingsScope, recentStorageScope: creationScope, conversation: currentConversation, currentConversationId, currentConversationIdRef,
    modelCatalog, capabilities, savedModelName: modelSettingsReady ? savedAgentSettings.model_name : "尚未配置",
    chatBusy, invalidateConversationReads, setConversations, setModelUnavailable, setNoticeMessage,
    draftSelection: appRoute.section === "dashboard" ? {
      profileId: homeCreation.preferences.modelProfileId,
      onChange: modelProfileId => homeCreation.updateForm(form => ({ ...form, modelProfileId })),
    } : undefined
  });
  const { activeModelProfiles } = conversationModels;
  const visionDefaultProfile = activeModelProfiles.find(profile => profile.id === modelCatalog.catalog.purpose_defaults?.vision && profile.supported_purposes?.includes("vision"))
    || activeModelProfiles.find(profile => profile.supported_purposes?.includes("vision"));
  const visionModelName = visionDefaultProfile?.model_name ?? null;
  const visionInputUnavailable = attachmentConfig?.vision_ready === false || (modelCatalog.loaded && !visionDefaultProfile);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      pagePrefetcher.prefetchWhenIdle(
        // Hover and keyboard focus already prefetch the destination page. On a
        // cold mobile connection, eagerly fetching every workspace competes
        // with the critical shell, styles, and authentication requests.
        ["chat"],
        (callback) => window.setTimeout(callback, 0)
      );
    }, 3000);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    window.localStorage.setItem(preferenceKey("tuantuan-view", userEmail), activeView);
  }, [activeView]);

  useEffect(() => {
    if (!errorMessage) {
      feedback.close("app-error");
      return;
    }
    feedback.add({ id: "app-error", title: errorMessage, type: "error", timeout: 0,
      onClose: () => setErrorMessage(current => current === errorMessage ? "" : current) });
  }, [errorMessage, feedback]);

  useEffect(() => {
    let objectUrl: string | null = null;
    let cancelled = false;
    if (!user.has_avatar) {
      setAvatarUrl(null);
      return;
    }
    void fetchWithTimeout(`${apiBase}/auth/me/avatar`, {
      headers: sessionHeaders(apiBase, accessToken)
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("avatar missing");
        const blob = await response.blob();
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setAvatarUrl(objectUrl);
      })
      .catch(() => {
        if (!cancelled) setAvatarUrl(null);
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [apiBase, accessToken, user.has_avatar, avatarEpoch]);

  useEffect(() => {
    if (activeView === "dashboard" || appRoute.section === "works") return;
    function focusComposer(event: KeyboardEvent) {
      if (event.defaultPrevented || document.querySelector('[role="dialog"]')) return;
      const target = event.target as HTMLElement | null;
      const isTyping = target?.matches("input, textarea, select, [contenteditable='true']");
      if (event.key === "/" && !isTyping && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        setActiveView("chat");
        window.setTimeout(() => chatInputRef.current?.focus(), 0);
      }
    }
    window.addEventListener("keydown", focusComposer);
    return () => window.removeEventListener("keydown", focusComposer);
  }, [activeView, setActiveView]);

  const toggleSidebar = useCallback(() => {
    const next = sidebarCollapsed ? "expanded" : "collapsed";
    setRailPreference(next);
    writeStorageItem(preferenceKey("tuantuan-sidebar", userEmail), next);
  }, [userEmail, sidebarCollapsed]);

  const hasLibrarySources = librarySources.some((source) => source.enabled && !source.trashed_at && source.parse_status === "ready");
  const readyLibrarySourceTitle = librarySources.find((source) => source.enabled && !source.trashed_at && source.parse_status === "ready")?.title ?? null;
  const sessionSourceLabel = hasLibrarySources ? (readyLibrarySourceTitle || "已保存资料") : null;
  const chatSessionContext = useMemo(
    () => ({ sourceLabel: sessionSourceLabel, analysisLabel: null }),
    [sessionSourceLabel]
  );
  const navigateRouteRef = useRef(navigateRoute);
  navigateRouteRef.current = navigateRoute;
  const handleOpenImageHistory = useCallback(() => {
    setAssistantOpen(false);
    navigateRouteRef.current({ section: "images" });
  }, []);
  const chatImageProposals = useMemo(
    () => ({ api: imageStudioApi, onOpenHistory: handleOpenImageHistory }),
    [imageStudioApi, handleOpenImageHistory]
  );
  const handleLoadAttachmentThumbnail = useCallback(async (attachment: ChatAttachment, signal?: AbortSignal) => {
    const response = await fetchWithTimeout(`${apiBase}/${attachment.origin === "generated" ? "chat-assets" : "attachments"}/${encodeURIComponent(attachment.id)}/thumbnail`, { signal, headers: sessionHeaders(apiBase, accessToken) });
    if (!response.ok) throw new Error("缩略图读取失败");
    return response.blob();
  }, [apiBase, accessToken]);
  const handleLoadWorkspaceFile = useCallback(async (conversationId: number, path: string) => {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    const response = await fetchWithTimeout(`${apiBase}/conversations/${conversationId}/files/${encoded}`, { headers: sessionHeaders(apiBase, accessToken), cache: "no-store" });
    if (!response.ok) throw new Error("文件读取失败");
    return response.blob();
  }, [apiBase, accessToken]);
  const handleLoadResults = useCallback((messageId: number, signal?: AbortSignal) => (
    fetchJson<ArtifactManifest>(`/chat/messages/${messageId}/artifacts`, { signal })
  ), [fetchJson]);
  const saveAttachmentToFilesRef = useRef(saveAttachmentToFiles);
  saveAttachmentToFilesRef.current = saveAttachmentToFiles;
  const handleSaveAttachmentToFiles = useCallback(async (attachment: ChatAttachment) => {
    try {
      await saveAttachmentToFilesRef.current(attachment.id);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "保存到我的文件失败");
    }
  }, []);
  const imageEdits = useImageEdits({ fetchJson, currentConversationId, currentConversationIdRef, refreshChat, refreshConversations, accountKey: userEmail });
  const displayedChatMessages = useMemo(() => {
    if (!imageEdits.messages.length) return chatMessages;
    const saved = new Set(chatMessages.map(message => message.id));
    return [...chatMessages, ...imageEdits.messages.filter(message => !saved.has(message.id))];
  }, [chatMessages, imageEdits.messages]);
  const localHiddenCount = Math.max(0, displayedChatMessages.length - visibleMessageCount);
  const hiddenMessageCount = localHiddenCount + olderMessageCount;
  const visibleChatMessages = useMemo(() => localHiddenCount ? displayedChatMessages.slice(localHiddenCount) : displayedChatMessages,
    [displayedChatMessages, localHiddenCount]);
  const latestAssistant = useMemo(() => {
    for (let i = chatMessages.length - 1; i >= 0; i--) {
      const message = chatMessages[i];
      if (message.role === "assistant" && message.payload?.agent) return message;
    }
  }, [chatMessages]);
  const latestAgent = useAssistantActivity(latestAssistant);
  const waitingForUser = latestAgent?.status === "waiting_user";

  async function refreshAttachmentConfig() {
    const next = await fetchJson<AttachmentConfig>("/attachments/config");
    setAttachmentConfig(next);
  }

  function handleNextStep() {
    navigateRoute({ section: "files" });
  }

  function handleSuggestedAction() {
    if (!waitingForUser) {
      handleNextStep();
      return;
    }
    void sendChatMessage("继续处理");
  }

  useEffect(() => {
    async function initializeDatabase() {
      const database = await fetchJson<{
        status: "uninitialized" | "requires_rebuild" | "requires_upgrade" | "ready";
        reason?: string;
      }>("/system/database-status");
      if (database.status === "requires_upgrade") {
        throw new Error(database.reason || "数据库来自更新版本，请升级应用后打开。");
      }
      if (database.status === "requires_rebuild") {
        const confirmed = window.confirm(
          "当前数据库格式无法自动升级。\n\n继续前会自动生成带时间戳的完整备份；备份可用于恢复原数据库。是否现在备份并重建？"
        );
        if (!confirmed) {
          throw new Error("已取消数据库重建。当前旧数据库保持不变，确认后才能进入团团。");
        }
        await fetchJson("/system/database-rebuild", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ confirmation: "确认重建团团数据库" })
        });
      }
      setDatabaseReady(true);
    }
    const initialization = databaseInitializationRef.current ?? initializeDatabase();
    databaseInitializationRef.current = initialization;
    initialization.catch((error: unknown) => {
      databaseInitializationRef.current = null;
      setErrorMessage(error instanceof Error ? error.message : "系统连接失败");
    });
  }, []);

  useEffect(() => {
    let active = true;
    fetchJson<{ enabled: boolean; title: string; body: string; level: "info" | "warning" | "danger" }>("/system/announcement")
      .then((data) => {
        if (active && data?.enabled) setAnnouncement(data);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [fetchJson]);

  useEffect(() => {
    if (!databaseReady) return;
    const loaders: Record<RouteDataKey, () => Promise<unknown>> = {
      attachmentConfig: refreshAttachmentConfig,
      agentSettings: refreshAgentSettings,
      library: refreshLibrary,
      capabilities: refreshCapabilities,
      conversations: loadInitialConversations,
      modelMonitor: refreshModelMonitor,
      modelCapabilities: () => refreshModelCapabilities(false),
    };
    void Promise.all(requiredDataForRoute(appRoute).map((key) => (
      routeDataCache.load(key, loaders[key])
    ))).catch((error: unknown) => {
      setErrorMessage(error instanceof Error ? error.message : "读取页面数据失败");
    });
  }, [appRoute, databaseReady, fetchJson, userEmail]);

  useAsyncPolling({
    enabled: databaseReady && appRoute.section === "settings" && appRoute.page === "model",
    intervalMs: 15_000,
    poll: refreshModelMonitor,
    onError: (_reason, failures) => {
      if (failures >= 3) setErrorMessage("设置状态连续刷新失败，当前仍显示上一次数据。");
    }
  });

  useEffect(() => {
    if (!currentConversationId) return;
    setRetryChatDraft(null);
    const conversationId = currentConversationId;
    const aroundTarget = pendingAroundRef.current?.conversationId === conversationId ? pendingAroundRef.current : null;
    if (aroundTarget) pendingAroundRef.current = null;
    setVisibleMessageCount(aroundTarget ? Number.MAX_SAFE_INTEGER : Number(pageMemory.get("chat.count." + currentConversationId) ?? 12));
    setChatMessages([]);
    if (branchSend.current?.id === conversationId) {
      const request = branchSend.current;
      branchSend.current = null;
      const branchWebOptions = request.webSearchOptions ?? conversationWebSearch.options;
      void sendChatMessage(
        request.content, [], [], branchWebOptions.enabled, undefined, undefined, conversationId,
        undefined, undefined, undefined, undefined, [], branchWebOptions
      );
      return;
    }
    const claimAutoSend = (sent: boolean) => {
      const draft = autoSendDraftRef.current;
      if (!draft || draft.conversationId !== conversationId || currentConversationIdRef.current !== conversationId) return null;
      homeCreation.claimAutoSendDraft(draft.id, sent);
      return draft;
    };
    // 首页直发刚创建空会话时无需等待空历史拉取，直接发送以消除额外 RTT。
    if (autoSendDraftRef.current?.conversationId === conversationId) {
      const draft = claimAutoSend(true);
      if (draft) {
        void sendChatMessage(draft.content, [], [], draft.webSearch, undefined, undefined, conversationId,
          undefined, undefined, undefined, undefined, undefined, draft.webSearchOptions);
        return;
      }
    }
    Promise.all([
      aroundTarget
        ? loadMessagesAround(conversationId, aroundTarget.messageId, () => currentConversationIdRef.current === conversationId)
        : refreshChat(conversationId, () => currentConversationIdRef.current === conversationId),
    ]).then(() => {
      // 工作台直接发送的消息要等历史加载完成后再发，否则会被这次刷新覆盖。
      const draft = claimAutoSend(true);
      if (draft) void sendChatMessage(draft.content, [], [], draft.webSearch, undefined, undefined, conversationId,
          undefined, undefined, undefined, undefined, undefined, draft.webSearchOptions);
    }).catch((error: unknown) => {
      claimAutoSend(false);
      setErrorMessage(error instanceof Error ? error.message : "切换对话失败");
    });
  }, [currentConversationId]);

  const routePageMeta = appRoute.section === "settings"
    ? {
      overview: pageMeta.settings,
      extensions: { title: "扩展中心", description: "管理技能、插件与 MCP，预览新的工作方式" },
      channels: { title: "消息渠道", description: "连接微信，在手机上向团团派任务" },
      appearance: { title: "外观", description: "统一设置所有模块的主题" },
      personalization: { title: "个性化", description: "调整对话里的界面细节，如图片生成中的动画" },
      account: { title: "账号与安全", description: "管理跟随登录账号的昵称、头像和密码" },
      model: { title: "模型设置", description: "填写服务地址、API Key，选择使用的模型" },
      agent: { title: "智能体设置", description: "设置新对话的执行内核，查看 Agent 任务、工具使用和异常原因" },
      memory: { title: "记忆与个性化", description: "跨会话记住你的事实与偏好，仅存本地" }
    }[appRoute.page]
    : pageMeta[appRoute.section];

  const weixinChannel = useWeixinStatus(fetchJson, databaseReady);
  const weixinBot = useWeixinBot({ fetchJson, enabled: databaseReady, channel: weixinChannel,
    activeConversationId: appRoute.section === 'chat' ? currentConversationId : null,
    chatBusy, onMessages: (messages) => {
      if (currentConversationIdRef.current) invalidateMessageCache(currentConversationIdRef.current);
      setChatMessages(messages);
    } });
  const weixinActive = !!weixinBot?.conversation_id && appRoute.section === 'chat' && currentConversationId === weixinBot.conversation_id;

  async function openWeixinConversation() {
    if (weixinBot?.conversation_id) {
      const intent = navigationIntent.current;
      try {
        await refreshConversations();
        // 会话列表刷新期间发生了其他导航时，保留用户新的位置。
        if (navigationIntent.current !== intent) return;
        navigateRoute({ section: "chat", conversationId: weixinBot.conversation_id });
      } catch {
        if (navigationIntent.current === intent) setErrorMessage("微信会话读取失败，请稍后重试");
      }
    } else navigateRoute({ section: "settings", page: "channels" });
  }

  const openWeixinRef = useRef(openWeixinConversation);
  openWeixinRef.current = openWeixinConversation;
  const handleOpenWeixin = useCallback(() => { void openWeixinRef.current(); }, []);
  const prefetchPage = useCallback((page: Parameters<typeof pagePrefetcher.prefetch>[0]) => {
    void pagePrefetcher.prefetch(page);
  }, []);
  const goHome = useCallback(() => {
    navigateRouteRef.current({ section: "dashboard" });
  }, []);
  const selectProductNav = useCallback((key: ProductNavKey) => {
    if (key === "chat") return navigateRouteRef.current({ section: "chat", conversationId: currentConversationIdRef.current ?? undefined });
    if (key === "settings") return navigateRouteRef.current({ section: "settings", page: "overview" });
    navigateRouteRef.current({ section: key });
  }, [currentConversationIdRef]);
  const openProjects = useCallback((projectId?: string, startProjectChat?: boolean) => {
    navigateRouteRef.current({ section: "chat", page: "projects", projectId, startProjectChat });
  }, []);

  const documentPageTitle = appRoute.section === "chat"
    ? currentConversation?.title || "新对话"
    : routePageMeta.title;
  const topbarTitle = appTopBarShowsTitle(appRoute) ? documentPageTitle : undefined;
  const topbarSection = topbarTitle ? topbarSectionForPage(appRoute.section, topbarTitle) : undefined;

  useEffect(() => {
    document.title = `${documentPageTitle}｜TuanTuan`;
  }, [documentPageTitle]);

  const openTasks = databaseReady ? () => setTaskCenter({ scope: creationScope, view: "tasks" }) : undefined;
  const openTask = databaseReady ? (jobId: string) => setTaskCenter({ scope: creationScope, view: "tasks", focusId: jobId }) : () => undefined;
  const openLibrarySource = databaseReady ? (id: number) => {
    setOpenLibraryResultId(id);
    navigateRoute({ section: "files" });
  } : () => undefined;
  const openSearch = databaseReady ? () => setSearchScope(creationScope) : undefined;
  useEffect(() => {
    if (!databaseReady) return;
    if (activeView === "chat" && currentConversationId) {
      const recent = (pageMemory.get("recent.chat") as number[] | undefined) ?? [];
      pageMemory.set("recent.chat", [currentConversationId, ...recent.filter(id => id !== currentConversationId)].slice(0, 5));
      return; // 当前对话的快捷键由 ChatWorkspace 接管，包含标签、多选等局部操作。
    }
    const open = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || !(event.ctrlKey || event.metaKey)
        || event.key.toLowerCase() !== "k" || document.querySelector('dialog[open], [aria-modal="true"]')) return;
      event.preventDefault();
      setSearchScope(creationScope);
    };
    window.addEventListener("keydown", open);
    return () => window.removeEventListener("keydown", open);
  }, [activeView, currentConversationId, databaseReady, creationScope, pageMemory]);
  useEffect(() => {
    // 作品、文件等页面不会预载对话；打开面板后才解析已保存的最近访问 ID。
    if (searchScope !== creationScope || !pageMemory.has("recent.chat") || conversations.length) return;
    void routeDataCache.load("conversations", loadInitialConversations).catch(() => setNoticeMessage("暂时无法读取最近对话"));
  }, [searchScope, creationScope, pageMemory, routeDataCache, conversations.length, setNoticeMessage]);
  const keyboardHints = useKeyboardHints();
  function renderWorkspaceActions(onSearch = openSearch) {
    if (!databaseReady) return null;
    return (
      <div className="workspace-actions" role="group" aria-label="工作区工具">
        <ActionButton variant="ghost" size="sm" aria-label="全局搜索" title={keyboardHints ? "全局搜索 · Ctrl / ⌘ K" : "全局搜索"} icon={<Search aria-hidden="true" size={17} />} onClick={onSearch}>搜索</ActionButton>
        <ActionButton variant="ghost" size="sm" aria-label="任务中心" title="任务中心" icon={<ListTodo aria-hidden="true" size={17} />} onClick={openTasks}>任务</ActionButton>
      </div>
    );
  }
  const workspaceActions = renderWorkspaceActions();

  const settingsPage = appRoute.section === "settings" ? appRoute.page : undefined;
  const identityMenu = useMemo(() => (
    <AppIdentityMenu
      userEmail={user.qq_only ? "QQ 登录" : userEmail}
      accountName={user.display_name || (user.qq_only ? "QQ 用户" : undefined)}
      avatarUrl={avatarUrl}
      activeView={activeView}
      settingsPage={settingsPage}
      onOpenFiles={() => navigateRouteRef.current({ section: "files" })}
      onOpenAccount={() => navigateRouteRef.current({ section: "settings", page: "account" })}
      onLogout={() => { clearMemory(); clearStudioBlobCache(); onLogout(); }}
      onPrefetchPage={prefetchPage}
    />
  ), [user.qq_only, userEmail, user.display_name, avatarUrl, activeView, settingsPage, onLogout, prefetchPage, pageMemory]);

  const recordNavigation = useRef(0);
  const recordClient = useRef(fetchJson);
  recordClient.current = fetchJson;

  function openProjectItem(item: ProjectItem) {
    if (item.kind === "image_work" || item.kind === "final_work") {
      navigateRoute({ section: "works", work: `${item.kind}:${item.source_id}` });
    } else if (item.kind === "library") {
      setOpenLibraryResultId(Number(item.source_id));
      navigateRoute({ section: "files" });
    } else {
      openCreationRecord({ kind: item.kind, id: item.source_id, conversation_id: item.conversation_id });
    }
  }

  function openCreationRecord(record: Pick<CreationRecord, "kind" | "id" | "conversation_id">) {
    const intent = ++recordNavigation.current;
    if (record.kind === "video") return navigateRoute({ section: "video", taskId: record.id });
    if (record.kind === "image") return navigateRoute({ section: "images", taskId: record.id });
    if (record.conversation_id !== null) {
      const conversationId = record.conversation_id;
      const origin = window.location.hash;
      const stillOpening = () => recordNavigation.current === intent && recordClient.current === fetchJson && window.location.hash === origin;
      void (async () => {
        const available = await refreshConversations();
        if (!stillOpening()) return;
        if (!available.some(item => item.id === conversationId)) {
          setErrorMessage("找不到这条记录的来源对话，请刷新创作记录后再试。");
          return;
        }
        selectConversation(conversationId);
      })().catch(() => { if (stillOpening()) setErrorMessage("暂时无法打开来源对话，请重试。"); });
    } else setErrorMessage("这条记录没有可打开的来源对话。");
  }

  function openTaskSource(source: TaskSource) {
    setTaskCenter(null);
    if (source.kind !== "chat") return openCreationRecord({ ...source, conversation_id: null });
    const conversationId = Number(source.id);
    if (Number.isSafeInteger(conversationId) && conversationId > 0) openCreationRecord({ ...source, conversation_id: conversationId });
  }

  function openTaskConfirmation(jobId: string) {
    setTaskCenter(null);
    navigateRoute({ section: "settings", page: "extensions", activityJobId: jobId });
  }

  function openSearchHit(hit: SearchHit) {
    setSearchScope(null);
    if (hit.kind === "project") openProjects(hit.id);
    else if (hit.kind === "image_work" || hit.kind === "final_work") {
      navigateRoute({ section: "works", work: `${hit.kind}:${hit.id}` });
    } else if (hit.kind === "knowledge") {
      const id = Number(hit.id);
      if (!Number.isSafeInteger(id) || id < 1) return;
      setOpenLibraryResultId(id);
      navigateRoute({ section: "files" });
    } else openCreationRecord({ kind: hit.kind, id: hit.id, conversation_id: hit.conversation_id });
  }

  async function useLibraryForChat(sourceIds: number[]) {
    const result = await fetchJson<{ conversation: Conversation; attachments: ChatAttachment[] }>("/library/conversations", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ source_ids: sourceIds }) });
    await refreshConversations();
    setLibraryAttachments({ conversationId: result.conversation.id, attachments: result.attachments });
    selectConversation(result.conversation.id);
    setNoticeMessage(`${result.attachments.length} 个文件已加入新对话，输入问题后发送`);
  }

  function openImageConversation(conversationId: number) {
    const routeAtClick = window.location.hash;
    const selectedAtClick = currentConversationIdRef.current;
    const stillOpening = () => window.location.hash === routeAtClick && currentConversationIdRef.current === selectedAtClick;
    void (async () => {
      await refreshConversations();
      if (!stillOpening()) return;
      // 上次打开的图片可能属于同一会话，重新选择该会话不会自动加载历史消息。
      if (currentConversationIdRef.current === conversationId && !chatAgentRef.current) {
        await refreshChat(conversationId, () => stillOpening() && !chatAgentRef.current);
      }
      if (!stillOpening()) return;
      selectConversation(conversationId);
    })().catch((error: unknown) => {
      if (stillOpening()) setErrorMessage(error instanceof Error ? error.message : "打开对话失败");
    });
  }

  async function loadLibraryAsset(sourceId: number, assetId: string, signal?: AbortSignal) {
    const response = await fetchWithTimeout(`${apiBase}/library/sources/${sourceId}/assets/${encodeURIComponent(assetId)}/file`, { signal, headers: sessionHeaders(apiBase, accessToken) });
    if (!response.ok) throw new Error("存档图片读取失败");
    return response.blob();
  }

  return (
    <ExtensionPreviewProvider key={JSON.stringify([apiBase, user.id ?? user.email])} apiBase={apiBase} accessToken={accessToken}>
    <LocalCitationProvider apiBase={apiBase} accessToken={accessToken}>
    <Feedback.Provider value={feedback}>
    <PageMemory.Provider key={creationScope} value={pageMemory}>
    <CommandContext.Provider value={{
      fetchJson, onOpen: openSearchHit, onFile: openLibrarySource,
      onSkill: id => homeCreation.openNewChatDraft("", "已选择技能，填写任务后发送", id),
      recent: ((pageMemory.get("recent.chat") as number[] | undefined) ?? []).flatMap(id => {
        const entry = conversations.find(c => c.id === id && c.status === "active");
        return entry && (activeView !== "chat" || id !== currentConversationId)
          ? [{ label: entry.title || "未命名对话", run: () => selectConversation(id) }] : [];
      }),
      commands: [
        { label: "新建对话", run: () => void createNewConversation() },
        { label: "打开我的文件", run: () => navigateRoute({ section: "files" }) },
        { label: "打开我的作品", run: () => selectProductNav("works") },
        { label: "打开视频创作", run: () => navigateRoute({ section: "video" }) },
        { label: "进入对话", run: () => selectProductNav("chat") },
        { label: "打开技能中心", run: () => selectProductNav("skills") },
        { label: "打开任务中心", run: () => openTasks?.() },
        { label: "返回首页", run: () => selectProductNav("dashboard") },
        { label: "打开设置", run: () => selectProductNav("settings") },
        { label: resolvedTheme === "dark" ? "切换为浅色模式" : "切换为深色模式", run: () => setPreference(resolvedTheme === "dark" ? "light" : "dark") },
        { label: "清除工作状态恢复记录", run: () => { clearMemory(); setNoticeMessage("已清除恢复记录，草稿已保留"); } }
      ]
    }}>
    <main className={`app-shell has-chat-dock shell-light${activeView === "chat" ? " chat-focused" : ""}${activeView === "dashboard" ? " developer-home-shell" : ""}${activeView === "chat" && homeCreation.creationComposer ? " home-chat-shell" : ""}`}>
      <AppSidebar
        widthKey={preferenceKey("tuantuan-sidebar-width", userEmail)}
        collapsed={sidebarCollapsed}
        activeView={activeView}
        onToggle={toggleSidebar}
        onGoHome={goHome}
        onPrefetchPage={prefetchPage}
        settingsPage={settingsPage}
        onSelectNav={selectProductNav}
        identity={identityMenu}
        weixinBot={weixinBot}
        weixinActive={weixinActive}
        onOpenWeixin={handleOpenWeixin}
      />

      <section ref={pageContent} data-direction={direction} data-page={activeView} className={`content${activeView === "chat" ? " chat-content is-chat-focus" : ""}${activeView === "dashboard" ? " home-content" : ""}${activeView === "files" ? " resources-host" : ""}${appRoute.section === "images" || appRoute.section === "works" || appRoute.section === "video" ? " image-studio-host" : ""}${appRoute.section === "works" ? " works-page-host" : ""}${topbarTitle ? "" : " is-titleless"}`}>
        {announcement?.enabled && !announcementDismissed && (announcement.title || announcement.body) ? (
          <div className={`feedback-banner announcement-banner announcement-${announcement.level}`} role="status">
            <span className="announcement-badge">{announcement.level === "danger" ? "紧急" : announcement.level === "warning" ? "提醒" : "公告"}</span>
            <div>
              {announcement.title ? <strong>{announcement.title}</strong> : null}
              {announcement.title && announcement.body ? " · " : ""}
              {announcement.body ? <span>{announcement.body}</span> : null}
            </div>
            <button type="button" aria-label="关闭公告" onClick={() => setAnnouncementDismissed(true)}>✕</button>
          </div>
        ) : null}
        {activeView !== "chat" && activeView !== "files" && activeView !== "works" && activeView !== "skills" && activeView !== "video" && <AppTopBar section={topbarSection} title={topbarTitle}>
          {workspaceActions}
          {appRoute.section === "dashboard" && databaseReady && <CreationRecordsPopover
            key={`${creationScope}:${appRoute.page ?? "home"}`} defaultOpen={appRoute.page === "records"}
            apiBase={apiBase} accessToken={accessToken} fetchJson={fetchJson} onOpen={openCreationRecord} />}
        </AppTopBar>}

        {activeView === "dashboard" ? (
          <Suspense fallback={<PageLoading label="正在加载首页…" />}>
            <HomePage
              key={creationScope}
              active={activeView === "dashboard"}
              fetchJson={fetchJson}
              accountName={user.display_name?.trim() || (user.qq_only ? "QQ 用户" : userEmail.split("@")[0])}
              accountKey={userEmail}
              creationEntry={<StoredCreationEntry
                accountKey={userEmail}
                draftStore={homeCreation.draftStore}
                files={homeCreation.homeFiles}
                onFiles={homeCreation.setHomeFiles}
                onOpen={homeCreation.openCreationWorkspace}
                imageOptions={imageStudioApi.options}
                selectedSkillId={homeCreation.preferences.skillId}
                onSelectSkill={selectHomeSkill}
                webSearchEnabled={homeCreation.preferences.webSearch}
                webSearchAvailable={webSearchAvailable}
                onWebSearchChange={enabled => homeCreation.updateForm(form => ({ ...form, webSearch: enabled,
                  webSearchOptions: form.webSearchOptions && { ...form.webSearchOptions, enabled } }))}
                webSearchStrategy={homeCreation.preferences.webSearchOptions?.strategy}
                modelPicker={<ComposerModelPicker
                  configured={capabilities?.configured !== false}
                  currentModelName={conversationModels.currentModelName}
                  defaultModelName={conversationModels.defaultModelName}
                  profiles={activeModelProfiles.map(profile => ({ ...profile, connection_name: modelCatalog.catalog.connections.find(connection => connection.id === profile.connection_id)?.name || "模型连接" }))}
                  serviceModels={conversationModels.serviceModels}
                  additionalServiceModels={conversationModels.additionalServiceModels}
                  onDiscover={conversationModels.discoverServiceModels}
                  onServiceChange={conversationModels.selectServiceModel}
                  selectedProfileId={conversationModels.selectedModelProfileId}
                  profileDisabled={conversationModels.modelProfileUnavailable}
                  serviceUnavailable={false}
                  busy={conversationModels.modelSelectionBusy}
                  canSelect={databaseReady && !conversationBusy && !chatBusy}
                  onChange={conversationModels.selectConversationModel}
                  onOpenSettings={() => navigateRoute({ section: "settings", page: "model" })}
                  modelSettings={conversationModels.composerModelSettings}
                  recentModels={conversationModels.recentModels}
                />}
                modelIssue={conversationModels.modelProfileUnavailable ? "所选模型不可用，请切换模型后发送。"
                  : conversationModels.modelSelectionFeedback?.kind === "error" ? conversationModels.modelSelectionFeedback.text : undefined}
                chatModelBlocked={conversationModels.modelProfileUnavailable}
                onOpenVideo={() => navigateRoute({ section: "video" })}
                onOpenSkills={() => navigateRoute({ section: "skills" })}
                onOpenWorks={() => navigateRoute({ section: "works" })}
                onOpenLibrary={() => navigateRoute({ section: "files" })}
                voiceInput={voiceInput}
                ready={databaseReady && (homeCreation.preferences.skillId === "imagegen" || !conversationModels.modelProfileUnavailable)}
                busy={conversationBusy || chatBusy || conversationModels.modelSelectionBusy}
              />}
              onAnalyze={homeCreation.analyzeHomeItem}
              onLibraryChanged={refreshLibrary}
              onOpenTask={openTask}
              onOpenTaskCenter={() => openTasks?.()}
              onOpenLibrarySource={openLibrarySource}
              onOpenSkill={skillId => homeCreation.openNewChatDraft("", "已选择技能，填写任务后发送", skillId)}
              weixinLive={weixinBot ? { connected: weixinBot.connected, unread_count: weixinBot.unread_count } : null}
            />
          </Suspense>
        ) : null}

        {appRoute.section === "chat" && appRoute.page === "projects" && <Dialog open onOpenChange={open => { if (!open) selectProductNav("chat"); }}>
          <DialogContent className="projects-dialog" backdropClassName="action-dialog-backdrop" aria-label="管理项目">
            <div className="projects-dialog-toolbar"><DialogClose render={<ActionButton size="sm" variant="ghost" aria-label="关闭项目" />}><X size={16} aria-hidden="true" /></DialogClose></div>
            {databaseReady ? <Suspense fallback={<PageLoading label="正在连接项目…" />}><ProjectsPage key={creationScope} id={appRoute.projectId} startChat={appRoute.startProjectChat} fetchJson={fetchJson}
            modelOptions={activeModelProfiles.filter(profile => profile.supported_purposes?.includes("chat")).map(profile => ({
              id: profile.id, label: `${profile.model_name} · ${modelCatalog.catalog.connections.find(connection => connection.id === profile.connection_id)?.name ?? "模型连接"}`,
            }))}
            modelLoading={modelCatalog.loading || (!modelCatalog.loaded && !modelCatalog.error)} modelError={modelCatalog.error}
            onRetryModels={() => { void modelCatalog.reload(); }} conversationBusy={conversationBusy || chatBusy}
            onProjectsChanged={() => { setProjectsRevision(revision => revision + 1); void refreshConversations(); }}
            onSelect={projectId => openProjects(projectId)} onOpen={openProjectItem}
            onOpenConversation={(create, signal) => homeCreation.openHomeConversation(create, "", "已新建项目对话", { ownerSignal: signal })} /></Suspense>
          : <PageLoading label="正在连接项目…" />}
          </DialogContent>
        </Dialog>}

        {appRoute.section === "skills" ? (databaseReady ? (
          <Suspense fallback={<PageLoading label="正在加载技能中心…" />}>
            <SkillsCenterPage key={creationScope} capabilities={capabilities} conversationBusy={conversationBusy || chatBusy}
              workspaceActions={workspaceActions}
              onOpenExtensions={() => navigateRoute({ section: "settings", page: "extensions" })}
              onOpenAgentSettings={() => navigateRoute({ section: "settings", page: "agent" })}
              onOpenModelSettings={() => navigateRoute({ section: "settings", page: "model" })}
              onOpenSkill={skillId => homeCreation.openNewChatDraft("", "已选择技能，填写任务后发送", skillId)} />
          </Suspense>
        ) : <PageLoading label="正在连接技能中心…" />) : null}

        {visitedImageWorkspace || appRoute.section === "images" ? <div hidden={appRoute.section !== "images"}>
          <Suspense fallback={<PageLoading label="正在加载图片工作台…" />}>
            <ImageWorkspacePage
              key={`${apiBase}:${userEmail}`}
              apiBase={apiBase}
              accessToken={accessToken}
              fetchJson={fetchJson}
              ready={databaseReady}
              active={appRoute.section === "images"}
              initialTaskId={appRoute.section === "images" ? appRoute.taskId : undefined}
              initialTaskEdit={appRoute.section === "images" && initialImageEdit}
              onCloseInitialTask={() => { setInitialImageEdit(false); navigateRoute({ section: "images" }, true); }}
              creationDraft={worksImageDraft}
              onCreationDraftConsumed={id => setWorksImageDraft(current => (current?.id === id ? undefined : current))}
              accountKey={userEmail}
              onOpenWorks={() => navigateRoute({ section: "works" })}
              refreshConversations={refreshConversations}
              onLibraryChanged={refreshLibrary}
              onOpenConversation={openImageConversation}
              onOpenSettings={() => navigateRoute({ section: "settings", page: "model", purpose: "image" })}
            />
          </Suspense>
        </div> : null}
        {appRoute.section === "video" ? <Suspense fallback={<PageLoading label="正在加载页面…" />}><VideoPage
          apiBase={apiBase}
          accessToken={accessToken}
          fetchJson={fetchJson}
          ready={databaseReady}
          active={appRoute.section === "video"}
          initialTaskId={appRoute.taskId}
          accountKey={userEmail}
          onOpenChat={() => navigateRoute({ section: "chat", conversationId: currentConversationId ?? undefined })}
          onOpenLibrary={() => navigateRoute({ section: "files" })}
          onOpenSettings={() => navigateRoute({ section: "settings", page: "model", purpose: "video" })}
          onOpenWorks={() => navigateRoute({ section: "works" })}
        /></Suspense> : null}
        {appRoute.section === "works" ? <Suspense fallback={<PageLoading label="正在加载作品…" layout="gallery" />}><WorksPage
          apiBase={apiBase}
          accessToken={accessToken}
          fetchJson={fetchJson}
          ready={databaseReady}
          active={appRoute.section === "works"}
          userScope={userEmail}
          linkedWork={appRoute.work}
          onCloseLinkedWork={() => navigateRoute({ section: "works" }, true)}
          onOpenImages={() => { setInitialImageEdit(false); navigateRoute({ section: "images" }); }}
          onOpenRecord={openCreationRecord}
          onReusePrompt={prompt => {
            setInitialImageEdit(false);
            setWorksImageDraft({ id: `works-${Date.now()}`, content: prompt });
            navigateRoute({ section: "images" });
          }}
          onEditTask={(taskId, editInitially) => {
            setInitialImageEdit(editInitially);
            navigateRoute({ section: "images", taskId });
          }}
          onOpenConversation={openImageConversation}
          onStartChatWithWork={(work, file, instruction) => {
            const prompt = work.kind === "presentation"
              ? `请结合附带的演示文稿《${work.title}》，协助我进一步完善、提炼要点或撰写演讲稿：`
              : `请结合附带的图片作品《${work.title}》${work.summary ? `（描述：${work.summary}）` : ""}协助我：`;
            const notice = file ? "已附带作品文件开启新对话" : "已带入作品开启新对话";
            void homeCreation.openNewChatDraft(instruction || prompt, notice, undefined, file ? [file] : undefined).catch(caught => {
              setErrorMessage(caught instanceof Error ? caught.message : "新建对话失败");
            });
          }}
          onProjectsChanged={() => { setProjectsRevision(revision => revision + 1); void refreshConversations(); }}
          workspaceActions={workspaceActions}
        /></Suspense> : null}
        {appRoute.section === "files" ? (
          <Suspense fallback={<PageLoading label="正在加载我的文件…" layout="rows" />}>
            <MyFilesView
              workspaceActions={workspaceActions}
              documentReviewService={documentReviewService}
              initialSourceId={openLibraryResultId}
              onInitialSourceConsumed={() => setOpenLibraryResultId(null)}
              editor={libraryEditor}
              sources={librarySources}
              folders={libraryFolders}
              busy={libraryBusy}
              sourceBusy={sourceImportBusy}
              enhancedParse={enhancedDocumentParse}
              onChange={(editor: LibraryEditor) => setLibraryEditor(editor)}
              onEnhancedParseChange={setEnhancedDocumentParse}
              onImportFiles={importLibraryFiles}
              onCreateText={createPastedSource}
              onLoadSource={(sourceId) => fetchJson<LibrarySourceDetail>(`/library/sources/${sourceId}`)}
              onLoadOriginal={loadLibraryOriginal}
              onLoadAsset={loadLibraryAsset}
              onUpdateSource={updateLibrarySource}
              onOrganizeSource={organizeLibrarySource}
              onCreateFolder={createLibraryFolder}
              onSearchSources={searchLibrarySources}
              onUseForChat={useLibraryForChat}
              onDownloadSource={downloadLibrarySource}
              onDeleteSource={deleteLibrarySource}
              onSave={async () => saveLibraryMetadata()}
            />
          </Suspense>
        ) : null}

        {appRoute.section === "settings" ? (
          <Suspense fallback={<PageLoading label="正在加载设置…" />}>
            <SettingsWorkspace
              page={appRoute.page}
              onBack={() => navigateRoute({ section: "settings", page: "overview" })}
            >
              {appRoute.page === "overview" ? (
                <SettingsOverview
                  webSearchSettings={{
                    enabled: homeCreation.preferences.webSearch,
                    options: homeCreation.preferences.webSearchOptions,
                    capabilities: capabilities?.web_research,
                    onChange: options => homeCreation.updateForm(form => ({ ...form, webSearch: options.enabled, webSearchOptions: options })),
                    conversation: currentConversationId ? { options: conversationWebSearch.options, onChange: conversationWebSearch.setOptions } : undefined,
                  }}
                  accountEmail={user.qq_only ? "QQ 登录" : user.email}
                  accountName={user.display_name}
                  modelName={savedAgentSettings.model_name}
                  apiKeyConfigured={savedAgentSettings.api_key_configured}
                  onOpen={(page) => navigateRoute({ section: "settings", page })}
                />
              ) : null}
              {appRoute.page === "appearance" ? <AppearanceSettingsPage /> : null}
              {appRoute.page === "personalization" ? <PersonalizationSettingsPage /> : null}
              {appRoute.page === "extensions" ? <ExtensionsPage key={appRoute.activityJobId} activityJobId={appRoute.activityJobId} /> : null}
              {appRoute.page === "channels" ? <WeixinSettingsPage key={`${apiBase}:${user.id}`} apiBase={apiBase} accessToken={accessToken} channel={weixinChannel} /> : null}
              {appRoute.page === "account" ? (
                <AccountSettingsPage
                  apiBase={apiBase}
                  accessToken={accessToken}
                  account={user}
                  avatarUrl={avatarUrl}
                  onAccountChange={(next) => {
                    updateSession(accessToken, next);
                    if (next.has_avatar) setAvatarEpoch((value) => value + 1);
                  }}
                  onPasswordChanged={updateSession}
                />
              ) : null}
              {appRoute.page === "memory" ? <MemorySettingsPage fetchJson={fetchJson} /> : null}
              {appRoute.page === "model" ? (
                <ModelSettingsRoute preferences={agentPreferences} fetchJson={fetchJson} userEmail={userEmail} purpose={appRoute.purpose} errorMessage={errorMessage} onStartChat={() => void createNewConversation()} />
              ) : null}
              {appRoute.page === "agent" ? <>
                {modelSettingsReady ? <AgentKernelSettings
                  choices={kernels.catalog?.choices ?? []}
                  defaultKernel={savedAgentSettings.default_kernel}
                  busy={agentSettingsBusy || modelSettingsEditing || Boolean(modelSaveUnknown) || kernels.busy}
                  onChange={kernel => { void changeDefaultKernel(kernel); }}
                /> : modelSettingsLoadError ? <section className="settings-card" role="alert">
                  <h3>无法读取智能体配置</h3><p>读取成功前不会修改默认内核。</p>
                  <button type="button" onClick={retryAgentSettings}>重新读取</button>
                </section> : <PageLoading label="正在读取智能体配置…" />}
                <Suspense fallback={<PageLoading label="正在加载 Agent 运行记录…" />}>
                  {databaseReady ? (
                    <AgentOperationsDashboard
                      key={JSON.stringify([apiBase, user.id ?? user.email])}
                      fetchJson={fetchJson}
                      onOpenConversation={openAgentRunConversation}
                      theme={resolvedTheme}
                    />
                  ) : <PageLoading label="正在连接本地数据…" />}
                </Suspense>
              </> : null}
            </SettingsWorkspace>
          </Suspense>
        ) : null}

      </section>

      <AssistantSurface page={activeView === "chat"} open={assistantOpen} busy={chatBusy} onClose={() => setAssistantOpen(false)} onExpand={() => { setAssistantOpen(false); navigateRoute({ section: "chat", conversationId: currentConversationId ?? undefined }); }}>

        <AIWorkspaceModules active={activeView === "chat"}>
        {hasOpenedChat ? (
        <Suspense fallback={<PageLoading label="正在加载对话…" />}>
          <ChatWorkspace
            readingScope={creationScope}
            onListDraftAttachments={(id, signal) => fetchJson<ChatAttachment[]>(`/conversations/${id}/attachments`, { signal, cache: "no-store" })}
            contextOptions={contextOptions}
            contextPreferences={contextPreferences}
            onRetryCompact={retryCompact}
            onContextChange={onContextChange}
            onPreviewContext={({ once: _once, ...options }, content, attachments, vision, signal) => fetchJson<ContextPreview>("/chat/context/preview", {
              signal, method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ conversation_id: currentConversationId, context_options: options, content,
                model_profile_id: currentConversation?.model_profile_id ?? null, attachment_ids: attachments, vision_attachment_ids: vision })
            })}
            onStartFromSummary={async draft => Boolean(await createNewConversation({ onlyIfUnchanged: true,
              beforeActivate: id => composerDrafts.set(id, draft)
            }))}
            onLoadMemory={() => fetchJson<import("../types").MemoryOverview>("/memory")}
            onEditMemory={async (id, summary) => { await fetchJson(`/memory/items/${id}`, {
              method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ summary })
            }); }}
            onDeleteMemory={async id => { await fetchJson(`/memory/items/${id}`, { method: "DELETE" }); }}
            visible={activeView === "chat" || assistantOpen}
            documentReviewService={documentReviewService}
            density={activeView === "chat" ? "page" : "dock"}
            renderWorkspaceActions={activeView === "chat" ? renderWorkspaceActions : undefined}
            focused={activeView === "chat"}
            creationComposer={homeCreation.creationComposer}
            conversationTitle={currentConversation?.title}
            currentModelName={conversationModels.currentModelName}
            defaultModelName={conversationModels.defaultModelName}
            modelProfiles={activeModelProfiles.map(profile => ({ id: profile.id, model_name: profile.model_name, connection_id: profile.connection_id, capabilities: profile.capabilities, supported_purposes: profile.supported_purposes, connection_name: modelCatalog.catalog.connections.find(connection => connection.id === profile.connection_id)?.name || "模型连接" }))}
            serviceModels={conversationModels.serviceModels}
            additionalServiceModels={conversationModels.additionalServiceModels}
            onDiscoverServiceModels={conversationModels.discoverServiceModels}
            onServiceModelChange={conversationModels.selectServiceModel}
            selectedModelProfileId={conversationModels.selectedModelProfileId}
            modelSettings={conversationModels.composerModelSettings}
            recentModels={conversationModels.recentModels}
            modelSelectionBusy={conversationModels.modelSelectionBusy}
            modelSelectionFeedback={conversationModels.modelSelectionFeedback}
            onDismissModelSelectionFeedback={conversationModels.dismissModelSelectionFeedback}
            modelProfileUnavailable={conversationModels.modelProfileUnavailable}
            visionModelName={visionModelName}
            visionInputUnavailable={visionInputUnavailable}
            modelConfigured={capabilities ? capabilities.configured !== false : undefined}
            onModelProfileChange={conversationModels.selectConversationModel}
            messages={visibleChatMessages}
            selectedSkillId={selectedSkillId}
            onSelectSkill={(id) => setChatSkillSelection({ scope: skillSelectionScope, id })}
            hiddenMessageCount={hiddenMessageCount}
            chatBusy={chatBusy}
            modelUnavailable={modelUnavailable}
            sendError={sendError}
            onOpenModelSettings={() => navigateRoute({ section: "settings", page: "model" })}
            currentConversationId={currentConversationId}
            webSearchEnabled={webSearchEnabled}
            webSearchAvailable={webSearchAvailable}
            onWebSearchChange={conversationWebSearch.setEnabled}
            webSearchOptions={conversationWebSearch.options}
            libraryAttachments={libraryAttachments}
            onLibraryAttachmentsConsumed={() => setLibraryAttachments(null)}
            composerDraft={homeCreation.conversationDraft}
            draftFiles={homeCreation.conversationDraftFiles}
            onDraftFilesChange={homeCreation.setConversationDraftFiles}
            composerDrafts={composerDrafts}
            draftConversationIds={draftConversationIds}
            onComposerDraftConsumed={homeCreation.consumeConversationDraft}
            conversations={conversations}
            conversationRunStatuses={conversationRunStatuses}
            projects={projects}
            onOpenProjects={openProjects}
            conversationBusy={conversationBusy}
            waitingForUser={waitingForUser}
            latestAgent={latestAgent}
            taskCancelBusy={taskCancelBusy}
            retryDraft={retryChatDraft}
            chatEndRef={chatEndRef}
            chatInputRef={chatInputRef}
            sessionContext={chatSessionContext}
            onLoadMore={() => {
              const nextCount = visibleMessageCount + 12;
              if (currentConversationId) pageMemory.set("chat.count." + currentConversationId, nextCount);
              setVisibleMessageCount(nextCount);
              if (localHiddenCount <= 12 && olderMessageCount > 0) void loadOlderMessages?.();
            }}
            onLoadAllHistory={hiddenMessageCount > 0 ? async () => {
              setVisibleMessageCount(Number.MAX_SAFE_INTEGER);
              if (olderMessageCount > 0) await loadAllOlderMessages?.();
            } : undefined}
            onSelectConversation={handleSelectConversation}
            onPrefetchConversation={prefetchConversation}
            revealMessageId={revealTarget?.conversationId === currentConversationId ? revealTarget.messageId : null}
            onRevealedMessage={handleRevealedMessage}
            onCreateConversation={() => void createNewConversation()}
            onEnsurePresentationConversation={ensurePresentationConversation}
            onRenameConversation={(conversation) => setConversationDialog({ kind: "rename", conversation })}
            onArchiveConversation={(conversation) => void archiveConversation(conversation)}
            onRemoveConversation={(conversation) => setConversationDialog({ kind: "delete", conversation })}
            attachmentBusy={chatAttachmentBusy}
            attachmentConfig={attachmentConfig}
            onUploadAttachment={uploadChatAttachment}
            voiceInput={voiceInput}
            onEditGeneratedImage={imageEdits.editImage}
            imageProposals={chatImageProposals}
            onLoadAttachment={loadChatAttachment}
            onLoadAttachmentThumbnail={handleLoadAttachmentThumbnail}
            onLoadWorkspaceFile={handleLoadWorkspaceFile}
            resultFolders={libraryFolders}
            onLoadResults={handleLoadResults}
            onSaveResult={async (messageId, request, signal) => {
              const result = await fetchJson<{ source: LibrarySourceDetail; reused: boolean }>(`/chat/messages/${messageId}/save-to-library`, { method: "POST", signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify(request) });
              void refreshLibrary();
              return result;
            }}
            onOpenSavedResult={sourceId => { setOpenLibraryResultId(sourceId); navigateRoute({ section: "files" }); }}
            onSaveAttachmentToFiles={handleSaveAttachmentToFiles}
            onRemoveAttachment={removeChatAttachment}
            onAttachmentInvalid={setErrorMessage}
            onSuggestedAction={handleSuggestedAction}
            onCancelTask={() => void cancelCurrentTask()}
            onSend={(content, attachments, vision, enabled, topic, preference, options) => sendChatMessage(
              content, attachments, vision, enabled, topic, preference, undefined, undefined, undefined, undefined, undefined, undefined, options)}
            onRetry={retryChatMessage}
            onStop={stopChatGeneration}
            onEdit={(id, text) => branch(id, text, true)}
            onRegenerate={id => branch(id, undefined, true)}
            revisions={currentConversationId ? {
              current: currentConversationId, groups: versions, messages: chatMessages, branch, retryAttachment, select: selectConversation,
              load: id => fetchJson<VersionMessage[]>("/chat/messages?conversation_id=" + id),
              save: async text => {
                try { await createPastedSource(text.slice(0, 30), text, "redacted"); }
                catch { setErrorMessage("保存选区失败，请重试。"); }
              }
            } : undefined}
            libraryReferences={librarySources.filter(item => !item.trashed_at && item.parse_status === "ready")}
            loadReference={async id => {
              const source = await fetchJson<LibrarySourceDetail>("/library/sources/" + id);
              return source.privacy_mode === "original" ? source.content : source.redacted_content;
            }}
            otherConversations={conversations.filter(item => item.id !== currentConversationId && item.status === "active")}
            onDeleteTurn={deleteChatTurn}
            onExportConversation={() => {
              const title = currentConversation?.title || "对话";
              if (!olderMessageCount || !currentConversationId) {
                downloadConversationMarkdown(title, chatMessages);
                return;
              }
              void fetchJson<typeof chatMessages>(`/chat/messages?conversation_id=${currentConversationId}`)
                .then((allMessages) => downloadConversationMarkdown(title, allMessages))
                .catch(() => downloadConversationMarkdown(title, chatMessages));
            }}
            onSearchConversations={searchConversations}
            pinnedConversationIds={pinnedConversationIds}
            onTogglePinConversation={togglePinnedConversation}
            conversationFolders={conversationFolders}
            conversationFolderAssignments={conversationFolderAssignments}
            onCreateConversationFolder={createConversationFolder}
            onRenameConversationFolder={renameConversationFolder}
            onRemoveConversationFolder={removeConversationFolder}
            onAssignConversationFolder={assignConversationFolder}
            onPersistComposerDrafts={persistComposerDrafts}
            onOpenLibrary={() => navigateRoute({ section: "files" })}
          />
        </Suspense>
        ) : null}
        </AIWorkspaceModules>
      </AssistantSurface>

      <Toast.Provider toastManager={feedback} limit={4}>
        <FeedbackViewport />
      </Toast.Provider>
      {databaseReady && taskCenter?.scope === creationScope && <Suspense fallback={null}><TaskCenter key={creationScope} view={taskCenter.view} focusKey={taskCenter.focusId} fetchJson={fetchJson}
        onClose={() => setTaskCenter(null)} onChange={view => setTaskCenter({ scope: creationScope, view })}
        onOpenSource={openTaskSource} onOpenConfirmation={openTaskConfirmation} /></Suspense>}
      {databaseReady && searchScope === creationScope && <Suspense fallback={null}><GlobalSearch key={creationScope} onClose={() => setSearchScope(null)} /></Suspense>}
      {conversationDialog ? (
        <Suspense fallback={null}>
          <ConversationDialog
            dialog={conversationDialog}
            busy={conversationBusy}
            onClose={() => setConversationDialog(null)}
            onRename={(conversation, title) => void renameConversation(conversation, title)}
            onDelete={(conversation) => void removeConversation(conversation)}
          />
        </Suspense>
      ) : null}
    </main>
    </CommandContext.Provider>
    </PageMemory.Provider>
    </Feedback.Provider>
    </LocalCitationProvider>
    </ExtensionPreviewProvider>
  );
}

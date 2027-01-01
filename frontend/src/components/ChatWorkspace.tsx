import { fromMarkdown } from "mdast-util-from-markdown";
import { toString } from "mdast-util-to-string";
import { continuationPrefix } from "../durable-agent-run";
import { ChatCommands } from "../features/chat/ChatCommands";
import { readStorageItem, writeStorageItem } from "../storage";
import { ChatWorkbench } from "../features/chat/ChatWorkbench";
import { documentItem, WorkbenchContext, type WorkItem } from "../features/chat/workbench";
import { ConversationFiles } from "../features/chat/AttachmentReadings";
import { RevisionContext } from "../features/chat/AnswerVersions";
import { AssistantRuntimeProvider, ThreadPrimitive, type ThreadMessageLike, useExternalStoreRuntime } from "@assistant-ui/react";
import { CheckCircle2, Download, History, MoreHorizontal, PanelsTopLeft, Pencil, Plus, TriangleAlert, X } from "lucide-react";
import { PageMemory } from "../app/pageMemory";
import { useContext, useLayoutEffect, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AttachmentPreviewContext, AttachmentPreviewDialog } from "../features/chat/AttachmentPreviewDialog";
import { DocumentReviewPanel } from "../features/chat/DocumentReviewPanel";
import { AssetOriginalContext, LatestGeneratedImageContext, ProposalGalleryContext } from "../features/chat/GeneratedImage";
import { AttachmentThumbnailContext } from "../features/chat/HistoryAttachment";
import { WorkspaceFileLoaderContext } from "../features/chat/WorkspaceFiles";
import { clarificationQuestion, DeleteTurnContext, QuoteSelectionContext, ReadingScope, ResearchPanel, ResearchPanelActionsContext, RunDiagnosticsContext, textFromAppendMessage } from "../features/chat/MessagePresentation";
import { QuickReplyContext } from "../features/chat/ChatMarkdown";
import { ResultDialog } from "../features/chat/ResultDialog";
import { ResultActionsContext } from "../features/chat/result-types";
import type { AgentRunResult, AttachmentTransferActions, ChatAttachment, ChatClarification, ChatClarificationOption, ChatMessage, ChatWorkspaceProps } from "../features/chat/types";
import { PresentationChat } from "../features/extensions/PresentationChat";
import { ChatActionHints } from "./chat-workspace/ChatActionHints";
import { ChatComposer } from "./chat-workspace/ChatComposer";
import { ChatComposerStatus } from "./chat-workspace/ChatComposerStatus";
import { ChatShortcutHelpDialog } from "./chat-workspace/ChatShortcutHelpDialog";
import { ChatThread } from "./chat-workspace/ChatThread";
import { useComposerAttachments } from "./chat-workspace/useComposerAttachments";
import { useConversationAttachments } from "./chat-workspace/useConversationAttachments";
import { useConversationComposer } from "./chat-workspace/useConversationComposer";
import { useQuickPresentationComposer } from "./chat-workspace/useQuickPresentationComposer";
import { useWorkspacePanels } from "./chat-workspace/useWorkspacePanels";
import { ConversationHistoryPanel } from "./ConversationHistoryPanel";
import { DropdownMenu, DropdownMenuContent } from "./ui/DropdownMenu";
import "./ChatWorkspace.css";
import "./ChatComposer.css";
import "./chat-workspace/chat-v4.css";
import "./ChatModelSelection.css";

function asClarificationOption(value: unknown, index: number): ChatClarificationOption | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const label = typeof record.label === "string" ? record.label.trim() : "";
  if (!label) return null;
  const id = typeof record.id === "string" && record.id.trim() ? record.id.trim() : `opt_${index + 1}`;
  const send = typeof record.send === "string" && record.send.trim() ? record.send.trim() : label;
  return { id, label, send };
}

export function clarificationFromAgent(run?: AgentRunResult): ChatClarification | null {
  if (!run || run.status !== "waiting_user") return null;
  for (const event of [...run.events].reverse()) {
    const raw = event.data?.clarification;
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    const question = clarificationQuestion(raw);
    const options = Array.isArray(record.options)
      ? record.options.flatMap((item, index) => {
        const option = asClarificationOption(item, index);
        return option ? [option] : [];
      })
      : [];
    if (!question && !options.length) continue;
    return { question, options, allowCustom: record.allow_custom !== false };
  }
  return null;
}

type ChatWorkspaceContentProps = ChatWorkspaceProps & {
  attachments: Pick<ReturnType<typeof useConversationAttachments>,
    "pendingAttachments" | "previewUrls" | "localFiles" | "restoringDraft" | "draftRecovery" | "removingAttachmentId"
    | "removePendingAttachment" | "clearSubmittedAttachments" | "visionAttachmentIds"
  >;
  attachmentInput: ReturnType<typeof useComposerAttachments>;
  webSearchActive: boolean;
};

function ChatWorkspaceContent({ attachments, attachmentInput, webSearchActive, ...props }: ChatWorkspaceContentProps) {
  const { pendingAttachments, previewUrls, localFiles, removingAttachmentId } = attachments;
  const attachmentBusy = props.attachmentBusy || attachments.restoringDraft || Boolean(removingAttachmentId);
  const conversationId = props.currentConversationId;
  const workspaceRef = useRef<HTMLElement>(null);
  const scope = JSON.stringify([props.readingScope, conversationId]);
  const enabled = props.density === "page" && !!conversationId;
  const [commands, setCommands] = useState(false);
  const openCommands = () => setCommands(true);
  const headings = useMemo(() => !commands ? [] : props.messages.flatMap(message => {
    if (message.role !== "assistant" || !/^ {0,3}(?:#{1,4}\s|(?:=+|-+)\s*$)/m.test(message.content)) return [];
    return fromMarkdown(message.content).children.filter(node => node.type === "heading").filter(node => node.depth <= 4)
      .map((node, index) => ({ id: message.id, label: toString(node), index }));
  }), [commands, props.messages]);
  const [dense, setDense] = useState(() => readStorageItem("tuantuan:compact-chat") === "1");
  const [closed, setClosed] = useState<{ scope: string; tabs: WorkItem[] }>();
  const recent = closed?.scope === scope ? closed.tabs : [];
  type Desk = { scope: string; item: WorkItem; items: WorkItem[]; visible: boolean };
  const memory = useContext(PageMemory);
  const liveKey = "live.desk." + scope;
  const tabsKey = "desk.tabs." + scope;
  function restoreDesk() {
    const live = memory?.get(liveKey) as Desk | undefined;
    if (live) return live;
    const saved = memory?.get(tabsKey) as { items: WorkItem[]; current: string; visible: boolean } | undefined;
    if (!Array.isArray(saved?.items)) return;
    const items = saved.items.filter(t => t && typeof t === "object" && "text" in t && typeof t.id === "string" && typeof t.title === "string" && typeof t.text === "string" && ["code", "document", "table"].includes(t.kind));
    const item = items.find(t => t.id === saved.current) ?? items[0];
    if (item) return { scope, items, item, visible: saved.visible };
  }
  const [desk, setDesk] = useState<Desk | undefined>(restoreDesk);
  const [loadedScope, setLoadedScope] = useState(scope);
  if (scope !== loadedScope) {
    setLoadedScope(scope);
    setDesk(restoreDesk());
  }
  const active = desk?.scope === scope ? desk : undefined;
  useLayoutEffect(() => {
    if (!memory || !enabled) return;
    if (!active) {
      memory.delete(liveKey);
      memory.delete(tabsKey);
      return;
    }
    memory.set(liveKey, active);
    // 媒体地址和服务对象仅在本次运行期间保留。刷新时只重建可编辑副本。
    const items = active.items.filter(t => "text" in t);
    memory.set(tabsKey, { items, current: active.item.id, visible: active.visible && "text" in active.item });
  }, [memory, liveKey, tabsKey, active, enabled]);
  const showDesk = enabled && active?.visible;
  const openWorkbench = useCallback((item: WorkItem) => {
    setClosed(previous => previous?.scope === scope ? { scope, tabs: previous.tabs.filter(t => t.id !== item.id) } : undefined);
    setDesk(previous => {
      const items = previous?.scope === scope ? previous.items : [];
      const existing = items.find(tab => tab.id === item.id);
      return { scope, item: existing ?? item, items: existing ? items : [...items, item], visible: true };
    });
  }, [scope]);
  const [presentationContent, setPresentationContent] = useState<{ conversationId: number; hasContent: boolean } | null>(null);
  const [threadSearchOpen, setThreadSearchOpen] = useState(false);
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const handlePresentationContentChange = useCallback((conversationId: number, hasContent: boolean) => {
    setPresentationContent(previous => previous?.conversationId === conversationId && previous.hasContent === hasContent ? previous : { conversationId, hasContent });
  }, []);
  const hasConversationContent = props.creationComposer === true || props.messages.length > 0 || (presentationContent?.conversationId === conversationId && presentationContent.hasContent);
  const composer = useConversationComposer(props);
  const quickPresentation = useQuickPresentationComposer({ ...props, attachmentBusy: attachmentInput.sendBlocked, pendingAttachments, onClearSubmittedAttachments: attachments.clearSubmittedAttachments }, composer);
  const { presentationService, pptSelected, quickMode, modelScope, submittedJob, reuseQuickPpt } = quickPresentation;
  const {
    expandedPreview, setExpandedPreview, gallery, registerProposalGallery, resultSelection, setResultSelection,
    conversationListOpen, setConversationListOpen, researchPanelOpen, activeResearch,
    scrolling, openResearchDetails, closeResearchDetails,
  } = useWorkspacePanels({ ...props, pendingAttachments });
  const openResearchDetailsRef = useRef(openResearchDetails);
  openResearchDetailsRef.current = openResearchDetails;
  const researchPanelActions = useMemo(
    () => ({ openDetails: (...args: Parameters<typeof openResearchDetails>) => openResearchDetailsRef.current(...args) }),
    []
  );
  const latestGeneratedImageId = useMemo(
    () => props.messages.flatMap(message => message.payload?.agent?.assets ?? []).at(-1)?.id,
    [props.messages]
  );
  const onDeleteTurnRef = useRef(props.onDeleteTurn);
  onDeleteTurnRef.current = props.onDeleteTurn;
  const hasDeleteTurn = Boolean(props.onDeleteTurn);
  const deleteTurn = useMemo(
    () => (hasDeleteTurn ? (userMessageId: number) => onDeleteTurnRef.current!(userMessageId) : null),
    [hasDeleteTurn]
  );
  const onLoadAttachmentRef = useRef(props.onLoadAttachment);
  onLoadAttachmentRef.current = props.onLoadAttachment;
  const hasLoadAttachment = Boolean(props.onLoadAttachment);
  const assetOriginalLoader = useMemo(
    () => (hasLoadAttachment
      ? (attachment: ChatAttachment, signal?: AbortSignal) => onLoadAttachmentRef.current!(attachment, signal)
      : undefined),
    [hasLoadAttachment]
  );
  const onLoadAttachmentThumbnailRef = useRef(props.onLoadAttachmentThumbnail);
  onLoadAttachmentThumbnailRef.current = props.onLoadAttachmentThumbnail;
  const hasLoadAttachmentThumbnail = Boolean(props.onLoadAttachmentThumbnail);
  const attachmentThumbnailLoader = useMemo(
    () => (hasLoadAttachmentThumbnail
      ? (attachment: ChatAttachment, signal?: AbortSignal) => onLoadAttachmentThumbnailRef.current!(attachment, signal)
      : undefined),
    [hasLoadAttachmentThumbnail]
  );
  const onLoadWorkspaceFileRef = useRef(props.onLoadWorkspaceFile);
  onLoadWorkspaceFileRef.current = props.onLoadWorkspaceFile;
  const hasLoadWorkspaceFile = Boolean(props.onLoadWorkspaceFile);
  const workspaceFileLoader = useMemo(
    () => (hasLoadWorkspaceFile && conversationId
      ? (path: string) => onLoadWorkspaceFileRef.current!(conversationId, path)
      : null),
    [hasLoadWorkspaceFile, conversationId]
  );
  const onLoadRunDiagnosticsRef = useRef(props.onLoadRunDiagnostics);
  onLoadRunDiagnosticsRef.current = props.onLoadRunDiagnostics;
  const hasLoadRunDiagnostics = Boolean(props.onLoadRunDiagnostics);
  const runDiagnosticsLoader = useMemo(
    () => (hasLoadRunDiagnostics ? (messageId: number) => onLoadRunDiagnosticsRef.current!(messageId) : null),
    [hasLoadRunDiagnostics]
  );
  const hasLoadResults = Boolean(props.onLoadResults);
  const resultActions = useMemo(
    () => (hasLoadResults ? (messageId: number, selector?: string, saving?: boolean) => setResultSelection({ messageId, selector, saving }) : null),
    [hasLoadResults]
  );
  const currentConversation = props.conversations.find(conversation => conversation.id === conversationId);
  const projectContext = currentConversation?.project_context;
  // 最近的助手消息可能属于上一轮，只有会话末条消息可以请求确认。
  const lastMessage = props.messages.at(-1);
  const waiting = !props.chatBusy && lastMessage?.role === "assistant" && lastMessage.payload?.agent?.status === "waiting_user";
  const clarification = waiting ? clarificationFromAgent(lastMessage.payload?.agent) : null;
  const onOpenModelSettingsRef = useRef(props.onOpenModelSettings);
  onOpenModelSettingsRef.current = props.onOpenModelSettings;
  const handleOpenModelSettings = useCallback(() => { onOpenModelSettingsRef.current?.(); }, []);
  const onSendRef = useRef(props.onSend);
  onSendRef.current = props.onSend;
  const webSearchActiveRef = useRef(webSearchActive);
  webSearchActiveRef.current = webSearchActive;
  const handleQuickReply = useCallback((text: string) => {
    if (!attachmentInput.sendBlocked) void onSendRef.current(text, [], [], webSearchActiveRef.current);
  }, [attachmentInput.sendBlocked]);
  const { getText, setText } = composer;

  const draftFollowUp = useCallback((text: string) => {
    const current = getText();
    if (!current.split("\n").includes(text)) setText(current ? `${current}\n${text}` : text);
    props.chatInputRef.current?.focus();
  }, [getText, setText, props.chatInputRef]);
  const quickReplyValue = useMemo(
    () => ({ send: handleQuickReply, draft: draftFollowUp, busy: props.chatBusy || attachmentInput.sendBlocked }),
    [handleQuickReply, draftFollowUp, props.chatBusy, attachmentInput.sendBlocked]
  );
  const closeConversationList = useCallback(() => { setConversationListOpen(false); }, []);
  useEffect(() => {
    setCommands(false);
    setThreadSearchOpen(false);
  }, [conversationId]);

  useEffect(() => {
    if (props.visible === false) return;
    function isEditableTarget(target: EventTarget | null): boolean {
      if (!(target instanceof HTMLElement)) return false;
      return target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable;
    }
    function onWindowKeyDown(event: KeyboardEvent) {
      if (enabled && !event.isComposing && (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "k" && !event.defaultPrevented && !document.querySelector('dialog[open], [aria-modal="true"]')) {
        event.preventDefault();
        setCommands(true);
        return;
      }
      if (event.isComposing || (event.target instanceof Element && event.target.closest(".desk")) || document.querySelector(".chat-reader, .chat-history-sheet")) return;
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "o") {
        if (props.conversationBusy) return;
        event.preventDefault();
        props.onCreateConversation();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "f") {
        if (!props.messages.length) return;
        event.preventDefault();
        setThreadSearchOpen(true);
        return;
      }
      if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (isEditableTarget(event.target) || document.querySelector('[role="dialog"]')) return;
        event.preventDefault();
        props.chatInputRef.current?.focus();
        return;
      }
      if (event.key === "?" && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (isEditableTarget(event.target) || document.querySelector('[role="dialog"]')) return;
        event.preventDefault();
        setShortcutHelpOpen((open) => !open);
        return;
      }
      if (event.key === "Escape") {
        if (!props.chatBusy || props.taskCancelBusy) return;
        if (threadSearchOpen || shortcutHelpOpen || conversationListOpen || researchPanelOpen || expandedPreview || resultSelection) return;
        if (document.querySelector('[role="dialog"]')) return;
        props.onStop();
      }
    }
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [
    props.visible,
    props.conversationBusy,
    props.onCreateConversation,
    props.messages.length,
    props.chatInputRef,
    props.chatBusy,
    props.taskCancelBusy,
    props.onStop,
    enabled, threadSearchOpen,
    shortcutHelpOpen,
    conversationListOpen,
    researchPanelOpen,
    expandedPreview,
    resultSelection
  ]);
  const presentationRefreshSignal = useMemo(() => (
    props.messages.reduce(
      (count, message) => count + (message.payload?.agent?.events?.filter(
        event => event.tool_name === "create_presentation" && event.status === "done"
      ).length ?? 0),
      0,
    )
  ), [props.messages]);
  const attachmentTransferActions = useMemo<AttachmentTransferActions | null>(() => {
    if (!props.onSaveAttachmentToFiles) return null;
    return {
      onSaveToFiles: async (attachment) => {
        await props.onSaveAttachmentToFiles?.(attachment);
      }
    };
  }, [props.onSaveAttachmentToFiles]);
  const historyMessages = props.revisions?.messages ?? props.messages;
  const previousFiles = useRef(new Map<string, ChatAttachment>());
  const conversationFiles = useMemo(() => {
    const files = new Map<string, ChatAttachment>();
    for (const message of historyMessages) {
      for (const file of message.payload?.attachments ?? []) files.set(file.id, file);
    }
    // 流式增量会替换消息列表，附件不变时保持上下文引用，避免重绘历史回答。
    const previous = previousFiles.current;
    return previous.size === files.size && [...files].every(([id, file]) => previous.get(id) === file) ? previous : files;
  }, [historyMessages]);
  useLayoutEffect(() => { previousFiles.current = conversationFiles; }, [conversationFiles]);
  const modelFeedback = props.modelSelectionFeedback ? (
    <div className={`composer-model-feedback ${props.modelSelectionFeedback.kind}`} role={props.modelSelectionFeedback.kind === "error" ? "alert" : "status"}>
      {props.modelSelectionFeedback.kind === "error" ? <TriangleAlert size={16} aria-hidden="true" /> : <CheckCircle2 size={16} aria-hidden="true" />}
      <span>{props.modelSelectionFeedback.text}</span>
      <button type="button" aria-label="关闭模型切换提示" onClick={props.onDismissModelSelectionFeedback}><X size={14} /></button>
    </div>
  ) : null;

  return (
    <section ref={workspaceRef} data-spacing={dense ? "compact" : "comfortable"} data-input-state={clarification ? "waiting" : props.chatBusy ? "busy" : "idle"} className={`chat-workspace ${props.density === "dock" ? "is-dock" : "is-page"} ${props.creationComposer ? "is-creation-chat" : ""} ${props.focused ? "is-focused" : ""} ${hasConversationContent ? "has-history" : "is-empty"} ${props.chatBusy ? "is-running" : ""} ${researchPanelOpen ? "has-research-panel" : ""}`}>
      <ChatActionHints key={conversationId} root={workspaceRef} />
      <ResearchPanelActionsContext.Provider value={researchPanelActions}>
      <RevisionContext.Provider value={props.chatBusy ? undefined : props.revisions}>
      <ReadingScope.Provider value={scope}>
      <QuoteSelectionContext.Provider value={composer.applyQuote}>
      <DeleteTurnContext.Provider value={deleteTurn}>
      <ConversationFiles.Provider value={conversationFiles}>
      <AttachmentPreviewContext.Provider value={setExpandedPreview}>
      <LatestGeneratedImageContext.Provider value={latestGeneratedImageId}>
      <ProposalGalleryContext.Provider value={registerProposalGallery}>
      <AssetOriginalContext.Provider value={assetOriginalLoader}>
      <AttachmentThumbnailContext.Provider value={attachmentThumbnailLoader}>
      <WorkspaceFileLoaderContext.Provider value={workspaceFileLoader}>
      <RunDiagnosticsContext.Provider value={runDiagnosticsLoader}>
      <ResultActionsContext.Provider value={resultActions}>
      <QuickReplyContext.Provider value={quickReplyValue}>
      <WorkbenchContext.Provider value={enabled ? openWorkbench : null}>
      <ThreadPrimitive.Root className="chat-main"
        onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
        onDrop={event => {
          if (event.defaultPrevented || !event.dataTransfer.files.length) return;
          event.preventDefault();
          attachmentInput.selectAttachments(Array.from(event.dataTransfer.files), quickMode);
        }}>
        <header className="chat-session-header" aria-label="对话操作栏">
          {/* 对话记录抽屉从左侧打开，入口放在标题前，与抽屉同侧。 */}
          <button
            className={`chat-session-tool chat-history-toggle${conversationListOpen ? " is-open" : ""}`}
            type="button"
            onClick={() => setConversationListOpen((open) => !open)}
            aria-label="对话记录"
            aria-expanded={conversationListOpen}
            aria-controls="conversation-history-drawer"
            title="对话记录"
          >
            <History size={16} /><span>记录</span>
          </button>
          {enabled && currentConversation && !projectContext && <button type="button" className="chat-name"
            title={currentConversation.title + " · 重命名"} aria-label={"重命名对话：" + currentConversation.title}
            disabled={props.conversationBusy} onClick={() => props.onRenameConversation(currentConversation)}>
            <span>{currentConversation.title}</span><Pencil size={13} aria-hidden="true" />
          </button>}
          {projectContext && <details key={conversationId} className="chat-project-scope">
            <summary><span title={projectContext.name}>项目：{projectContext.name}</span><span className="chat-project-count">{projectContext.sources.length} 项资料</span></summary>
            <div className="chat-project-sources">
              <strong>本对话的项目资料范围</strong>
              <p>项目：{projectContext.name}</p>
              {projectContext.sources.length ? <ul>{projectContext.sources.map(source => <li key={source.id}>{source.title}</li>)}</ul> : <p>未选择项目资料</p>}
            </div>
          </details>}
          <div className="chat-session-tools" role="toolbar" aria-label="对话操作">
            {/* 与左侧导航的“工作台”首页区分：这里打开对话旁的分屏编辑面板。 */}
            {enabled && <button type="button" className="chat-session-tool desk-toggle" aria-label="分屏编辑" title="分屏编辑" aria-expanded={!!showDesk}
              onClick={() => {
                if (active) return setDesk({ ...active, visible: !showDesk });
                const last = props.messages.filter(m => m.role === "assistant").at(-1);
                openWorkbench(documentItem(last?.id ?? 0, last?.content ?? ""));
              }}><PanelsTopLeft size={16} /><span>分屏编辑</span></button>}
            <button
              className="chat-session-tool chat-session-new"
              type="button"
              onClick={props.onCreateConversation}
              disabled={props.conversationBusy}
              aria-label="新建对话"
              title="新建对话"
            >
              <Plus size={16} /><span>新建</span>
            </button>
            {/* 低频操作收进菜单，顶栏只保留常用入口。 */}
            <DropdownMenu.Root modal={false}>
              <DropdownMenu.Trigger className="chat-session-tool" aria-label="更多操作" title="更多操作">
                <MoreHorizontal size={16} aria-hidden="true" />
              </DropdownMenu.Trigger>
              <DropdownMenuContent className="conversation-history-menu" aria-label="更多对话操作" align="end">
                {enabled && currentConversation && !projectContext && (
                  <DropdownMenu.Item disabled={props.conversationBusy} onClick={() => props.onRenameConversation(currentConversation)}>
                    <Pencil size={13} aria-hidden="true" />重命名对话
                  </DropdownMenu.Item>
                )}
                <DropdownMenu.Item
                  disabled={!props.onExportConversation || (!props.messages.some((message) => message.id > 0) && props.hiddenMessageCount === 0)}
                  onClick={() => props.onExportConversation?.()}
                >
                  <Download size={13} aria-hidden="true" />导出对话
                </DropdownMenu.Item>
              </DropdownMenuContent>
            </DropdownMenu.Root>
          </div>
          {props.renderWorkspaceActions?.(enabled ? openCommands : undefined)}
        </header>
        <ChatThread
          conversationId={conversationId}
          onFollowUp={quickMode ? null : draftFollowUp}
          messages={props.messages}
          chatBusy={props.chatBusy}
          taskCancelBusy={props.taskCancelBusy}
          density={props.density}
          hiddenMessageCount={props.hiddenMessageCount}
          onLoadMore={props.onLoadMore}
          onLoadAllHistory={props.onLoadAllHistory}
          chatEndRef={props.chatEndRef}
          scrolling={scrolling}
          modelFeedback={hasConversationContent ? modelFeedback : null}
          searchOpen={threadSearchOpen}
          commandsOpen={commands}
          onCloseSearch={() => setThreadSearchOpen(false)}
          revealMessageId={props.revealMessageId}
          onRevealedMessage={props.onRevealedMessage}
          imageProposals={props.imageProposals}
        >
          {presentationService && conversationId ? <PresentationChat service={presentationService} conversationId={conversationId} request={pptSelected && !quickMode ? 1 : 0} refreshSignal={presentationRefreshSignal} visible={props.visible ?? true} hideStoredForm={quickMode} modelScope={modelScope} disabled={Boolean(props.modelSelectionBusy)} submittedJob={submittedJob} onReuseQuick={reuseQuickPpt} onContentChange={handlePresentationContentChange} onOpenModelSettings={handleOpenModelSettings} /> : null}
        </ChatThread>
        <ChatComposer
          {...props}
          composer={composer}
          attachmentInput={attachmentInput}
          quickPresentation={quickPresentation}
          pendingAttachments={pendingAttachments}
          visionAttachmentIds={attachments.visionAttachmentIds}
          attachmentBusy={attachmentBusy}
          restoringDraft={attachments.restoringDraft}
          removingAttachmentId={removingAttachmentId}
          previewUrls={previewUrls}
          onPreviewAttachment={setExpandedPreview}
          onRemovePendingAttachment={attachments.removePendingAttachment}
          hasConversationContent={hasConversationContent}
          hasMessages={props.messages.length > 0}
          hasClarification={Boolean(clarification)}
          webSearchActive={webSearchActive}
          modelFeedback={hasConversationContent ? null : modelFeedback}
          notices={<>{attachments.draftRecovery}<ChatComposerStatus
            key={waiting ? `${props.currentConversationId}:${lastMessage.id}` : undefined}
            {...props} waitingForUser={waiting && props.waitingForUser} clarification={clarification} webSearchActive={webSearchActive}
            onRefineQuestion={(text, reselect) => {
              const current = getText();
              if (current !== text && !current.endsWith(`\n${text}`)) setText(current ? `${current}\n${text}` : text);
              props.chatInputRef.current?.focus();
              if (reselect) attachmentInput.attachmentInputRef.current?.click();
            }} /></>}
          onOpenThreadSearch={() => setThreadSearchOpen((open) => !open)}
          onOpenShortcuts={() => setShortcutHelpOpen(true)}
          attachmentPreview={expandedPreview ? (
            <AttachmentPreviewDialog
              attachment={expandedPreview}
              localFile={localFiles[expandedPreview.id]}
              loadOriginal={props.onLoadAttachment}
              onEditGeneratedImage={props.onEditGeneratedImage}
              gallery={gallery}
              onNavigate={setExpandedPreview}
              transferActions={expandedPreview.origin !== "generated" ? attachmentTransferActions ?? undefined : undefined}
              libraryFooter={props.documentReviewService && conversationId && expandedPreview.kind === "document" ? (
                <DocumentReviewPanel service={props.documentReviewService} conversationId={conversationId} attachment={expandedPreview} />
              ) : undefined}
              onClose={() => setExpandedPreview(null)}
            />
          ) : null}
        />
        <ConversationHistoryPanel
          conversations={props.conversations}
          runStatuses={props.conversationRunStatuses}
          draftConversationIds={props.draftConversationIds}
          currentConversationId={conversationId}
          busy={props.conversationBusy}
          open={conversationListOpen}
          onClose={closeConversationList}
          onSelect={props.onSelectConversation}
          onPrefetch={props.onPrefetchConversation}
          onCreate={props.onCreateConversation}
          onRename={props.onRenameConversation}
          onArchive={props.onArchiveConversation}
          onRemove={props.onRemoveConversation}
          onSearch={props.onSearchConversations}
          projects={props.projects}
          onOpenProjects={props.onOpenProjects}
          pinnedIds={props.pinnedConversationIds}
          onTogglePin={props.onTogglePinConversation}
          folders={props.conversationFolders}
          folderAssignments={props.conversationFolderAssignments}
          onCreateFolder={props.onCreateConversationFolder}
          onRenameFolder={props.onRenameConversationFolder}
          onRemoveFolder={props.onRemoveConversationFolder}
          onAssignFolder={props.onAssignConversationFolder}
        />
        {conversationListOpen ? <button className="conversation-history-backdrop" type="button" tabIndex={-1} aria-label="关闭对话记录" onClick={() => setConversationListOpen(false)} /> : null}
      </ThreadPrimitive.Root>
      </WorkbenchContext.Provider>
      {enabled && commands && <ChatCommands messages={props.messages} close={() => setCommands(false)}
        insert={value => { if (active) setDesk({ ...active, visible: false }); draftFollowUp(value); }}
        commands={[
          { label: "查找对话内容", run: () => { if (active) setDesk({ ...active, visible: false }); setThreadSearchOpen(true); } },
          { label: dense ? "切换为舒适布局" : "切换为紧凑布局", run: () => { setDense(!dense); writeStorageItem("tuantuan:compact-chat", dense ? "0" : "1"); } },
          { label: "打开对话笔记", run: () => openWorkbench(documentItem(0, "")) },
          ...recent.slice(0, 1).map(t => ({ label: "恢复关闭的标签 · " + t.title, run: () => openWorkbench(t) })),
          ...headings.map(node => ({
            label: "跳到章节 · " + node.label, run: () => {
              if (active) setDesk({ ...active, visible: false });
              requestAnimationFrame(() => scrolling.reveal(node.id, row => {
                row.focus({ preventScroll: true });
                const heading = row.querySelectorAll(".message-markdown :is(h1,h2,h3,h4)")[node.index];
                (heading ?? row).scrollIntoView({ block: "start" });
              }));
            }
          })),
          ...(active?.items ?? []).map(t => ({ label: "切换标签 · " + t.title, run: () => openWorkbench(t) }))
        ]} />}
      {enabled && active && <ChatWorkbench onCommands={openCommands} key={scope} scope={scope} item={active.item} items={active.items} visible={!!showDesk}
        onDismiss={id => {
          setClosed({ scope, tabs: [active.items.find(t => t.id === id)!, ...recent.slice(0, 7)] });
          const index = active.items.findIndex(tab => tab.id === id);
          const items = active.items.filter(tab => tab.id !== id);
          const item = active.item.id === id ? items[Math.min(index, items.length - 1)] : active.item;
          setDesk(item ? { ...active, items, item } : undefined);
        }}
        onClose={() => setDesk({ ...active, visible: false })} onOpen={openWorkbench} services={props} insert={draftFollowUp} />}
      </QuickReplyContext.Provider>
      <ResearchPanel
        open={researchPanelOpen}
        agent={activeResearch.agent}
        sources={activeResearch.sources}
        selectedSource={activeResearch.selectedSource}
        streaming={props.chatBusy && activeResearch.agent === props.latestAgent}
        onClose={() => closeResearchDetails()}
      />
      {resultSelection ? <ResultDialog key={resultSelection.messageId} {...resultSelection} services={props} onClose={() => setResultSelection(null)} /> : null}
      </ResultActionsContext.Provider>
      </RunDiagnosticsContext.Provider>
      </WorkspaceFileLoaderContext.Provider>
      </AttachmentThumbnailContext.Provider>
      </AssetOriginalContext.Provider>
      </ProposalGalleryContext.Provider>
      </LatestGeneratedImageContext.Provider>
      </AttachmentPreviewContext.Provider>
      </ConversationFiles.Provider>
      </DeleteTurnContext.Provider>
      </QuoteSelectionContext.Provider>
      </ReadingScope.Provider>
      </RevisionContext.Provider>
      </ResearchPanelActionsContext.Provider>
      {researchPanelOpen ? <button className="research-panel-backdrop" type="button" aria-label="关闭来源详情" onClick={() => closeResearchDetails()} /> : null}
      {shortcutHelpOpen ? <ChatShortcutHelpDialog onClose={() => setShortcutHelpOpen(false)} /> : null}
    </section>
  );
}

/** 渲染当前会话，自动续写的断点只用于请求，保留原消息供重试。 */
export function ChatWorkspace(props: ChatWorkspaceProps) {
  const messages = useMemo(() => props.messages.map(message =>
    message.role === "user" && message.content.startsWith(continuationPrefix)
      ? { ...message, content: "继续写" } : message), [props.messages]);
  const attachments = useConversationAttachments(props);
  const attachmentInput = useComposerAttachments({
    ...props, pendingAttachments: attachments.pendingAttachments, onUpload: attachments.uploadAttachment,
    attachmentBusy: props.attachmentBusy || attachments.restoringDraft || Boolean(attachments.removingAttachmentId),
  });
  const webSearchActive = props.webSearchAvailable !== false && props.webSearchEnabled === true;
  const convertMessage = useCallback((message: ChatMessage): ThreadMessageLike => ({
    id: String(message.id),
    role: message.role,
    content: [{ type: "text", text: message.content }],
    createdAt: new Date(message.created_at),
    metadata: { custom: { source: message } }
  }), []);

  const runtime = useExternalStoreRuntime({
    messages,
    convertMessage,
    isRunning: props.chatBusy,
    isDisabled: !props.currentConversationId,
    onNew: async (message) => {
      if (attachmentInput.sendBlocked) return;
      const content = textFromAppendMessage(message);
      if (content) {
        const sent = await props.onSend(
          content,
          attachments.pendingAttachments.map((attachment) => attachment.id),
          attachments.visionAttachmentIds,
          webSearchActive,
        );
        if (sent === false) return;
        // 失败的发送由 retryDraft 保存正文和附件，避免重试成功后还留一份待发附件。
        attachments.clearSentAttachments();
      }
    },
    onEdit: async (message) => {
      const content = textFromAppendMessage(message);
      const sourceId = Number(message.sourceId);
      if (content && Number.isSafeInteger(sourceId)) await props.onEdit(sourceId, content);
    },
    onReload: async (parentId) => {
      // 原附件重试后前一条可能是失败回答，重新生成仍定位到同一轮提问。
      const index = props.messages.findIndex(item => item.id === Number(parentId));
      const question = props.messages.slice(0, index + 1).reverse().find(item => item.role === "user");
      if (question) await props.onRegenerate(question.id);
    },
    onCancel: props.onStop
  });

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ChatWorkspaceContent {...props} messages={messages} attachmentInput={attachmentInput} attachments={attachments} webSearchActive={webSearchActive} />
    </AssistantRuntimeProvider>
  );
}

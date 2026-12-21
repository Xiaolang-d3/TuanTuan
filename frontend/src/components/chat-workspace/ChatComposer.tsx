import { useAui, useAuiState } from "@assistant-ui/store";
import { flushTapSync } from "@assistant-ui/tap";
import { Expand, Shrink, ListPlus, FileText, ImagePlus, Keyboard, LoaderCircle, Plug, Search, X, MapPin, GitCompare, Workflow, Brain } from "lucide-react";
import { useState, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { CHAT_ATTACHMENT_ACCEPT, DOCUMENT_ATTACHMENT_ACCEPT, chatAttachmentKind } from "../../features/chat/attachment-formats";
import { ComposerModelPicker } from "../../features/chat/ComposerModelPicker";
import { DocumentAttachmentButton } from "../../features/chat/DocumentAttachmentButton";
import { AnswerContextPanel } from "./AnswerContextPanel";
import { ChatContextChips } from "../../features/chat/MessagePresentation";
import type { ChatAttachment, ChatWorkspaceProps, WebSearchOptions } from "../../features/chat/types";
import { useImageMode } from "../../features/extensions/SkillPicker";
import { ComposerResources } from "../ComposerResources";
import { PromptComposer } from "../PromptComposer";
import { useKeyboardHints } from "../../hooks/useKeyboardHints";
import type { SlashCommand } from "./ComposerSlashMenu";
import { ActionButton } from "../ui/ActionButton";
import type { useComposerAttachments } from "./useComposerAttachments";
import type { useConversationComposer } from "./useConversationComposer";
import type { useQuickPresentationComposer } from "./useQuickPresentationComposer";

const WELCOME_STARTERS = [
  {
    id: "trip",
    icon: MapPin,
    title: "出行攻略规划",
    tag: "时间轴 + 对比",
    description: "按时间节点规划一日游动线并附避坑要点",
    prompt: "帮我规划一份上海迪士尼亲子一日高效游玩攻略，优先用时间轴和对比卡片整理。"
  },
  {
    id: "compare",
    icon: GitCompare,
    title: "多方案对比",
    tag: "对比卡片 + 图表",
    description: "结构化拆解优缺点、预算与适用场景",
    prompt: "请用对比卡片和数据图表帮我对比几个主流云原生部署方案的成本与适用场景。"
  },
  {
    id: "flow",
    icon: Workflow,
    title: "系统架构流程图",
    tag: "流程图",
    description: "梳理业务链路、异常处理与关键节点",
    prompt: "请画一张清晰的流程图说明用户下单到支付回调的完整异步状态流转。"
  },
  {
    id: "mindmap",
    icon: Brain,
    title: "知识体系梳理",
    tag: "思维导图",
    description: "分层展开核心概念与学习路径",
    prompt: "请用思维导图梳理前端性能优化的核心方向与落地指标。"
  }
];

type QueuedPrompt = { text: string; web: boolean; options?: WebSearchOptions };

type ChatComposerProps = Pick<ChatWorkspaceProps,
  "imageProposals" | "onSend" | "onAttachmentInvalid" | "revisions" | "libraryReferences" | "loadReference" | "otherConversations" | "onSelectConversation" | "contextOptions" | "onContextChange" | "onPreviewContext" | "onStartFromSummary" | "messages" | "sendError" | "latestAgent" | "onLoadMemory" | "additionalServiceModels" | "attachmentBusy" | "chatBusy" | "chatInputRef" | "currentConversationId"
  | "currentModelName" | "defaultModelName" | "density" | "modelConfigured" | "modelProfiles" | "modelProfileUnavailable" | "visionModelName" | "visionInputUnavailable"
  | "recentModels" | "modelSelectionBusy" | "modelSettings" | "modelUnavailable" | "onComposerDraftConsumed" | "onDiscoverServiceModels"
  | "onDraftFilesChange" | "onModelProfileChange" | "onOpenLibrary" | "onOpenModelSettings" | "onSelectSkill"
  | "onServiceModelChange" | "onWebSearchChange" | "selectedModelProfileId" | "selectedSkillId" | "serviceModels"
  | "contextPreferences" | "onEditMemory" | "onDeleteMemory" | "visible"
  | "sessionContext" | "taskCancelBusy" | "webSearchAvailable" | "webSearchOptions"
> & {
  composer: Pick<ReturnType<typeof useConversationComposer>,
    "voiceListening" | "voiceError" | "voiceIconRef" | "toggleVoice" | "hasIncomingDraft" | "importIncomingDraft" | "setText"
  >;
  attachmentInput: ReturnType<typeof useComposerAttachments>;
  quickPresentation: Pick<ReturnType<typeof useQuickPresentationComposer>,
    "presentationService" | "quickMode" | "quickStatus" | "quickBusy" | "quickBaseDisabled" | "quickError"
    | "pptAttachmentProblem" | "submitQuickPpt" | "retryQuickCheck"
  >;
  pendingAttachments: ChatAttachment[];
  visionAttachmentIds: string[];
  previewUrls: Record<string, string>;
  onPreviewAttachment: (attachment: ChatAttachment) => void;
  restoringDraft?: boolean;
  removingAttachmentId?: string;
  onRemovePendingAttachment: (attachmentId: string) => Promise<boolean>;
  hasConversationContent: boolean;
  hasMessages: boolean;
  hasClarification: boolean;
  webSearchActive: boolean;
  modelFeedback: ReactNode;
  notices: ReactNode;
  attachmentPreview: ReactNode;
  onOpenThreadSearch?: () => void;
  onOpenShortcuts?: () => void;
};

/** 渲染对话页欢迎区、附件状态与共用输入框。 */
export function ChatComposer(props: ChatComposerProps) {
  const { composer, attachmentInput, quickPresentation, currentConversationId: conversationId, webSearchActive, onPreviewContext } = props;
  const aui = useAui();
  const composerText = useAuiState((state) => state.composer.text);
  const [expanded, setExpanded] = useState(false);
  const [selectedStarter, setSelectedStarter] = useState<string | null>(null);
  const [queuesByConversation, setQueuesByConversation] = useState<Record<number, QueuedPrompt[]>>({});
  const queueKey = conversationId ?? 0;
  const queue = queuesByConversation[queueKey] ?? [];
  function updateQueue(updater: (items: QueuedPrompt[]) => QueuedPrompt[]) {
    setQueuesByConversation((map) => {
      const next = updater(map[queueKey] ?? []);
      if (!next.length) {
        const { [queueKey]: _, ...rest } = map;
        return rest;
      }
      return { ...map, [queueKey]: next };
    });
  }
  const [removed, setRemoved] = useState<QueuedPrompt>();
  useEffect(() => {
    if (!removed) return;
    const timer = window.setTimeout(() => setRemoved(undefined), 5000);
    return () => window.clearTimeout(timer);
  }, [removed]);
  const [loading, setLoading] = useState(false);
  const current = useRef(conversationId);
  current.current = conversationId;
  const running = useRef(false);
  const wasBusy = useRef(props.chatBusy);
  const interruptSendRef = useRef<{ conversationId: number | null; item: QueuedPrompt } | null>(null);
  function dispatchQueuedPrompt(next: QueuedPrompt) {
    running.current = true;
    const sending = next.options ? props.onSend(next.text, [], [], next.web, undefined, undefined, next.options)
      : props.onSend(next.text, [], [], next.web);
    void sending.then(sent => {
      if (sent === false && current.current === conversationId) {
        setQueuesByConversation((map) => ({ ...map, [queueKey]: [next, ...(map[queueKey] ?? [])] }));
      }
    }).finally(() => { running.current = false; });
  }
  useLayoutEffect(() => {
    wasBusy.current = props.chatBusy;
    setRemoved(undefined);
    setExpanded(false);
    setSelectedStarter(null);
  }, [conversationId]);
  useEffect(() => {
    const finished = wasBusy.current && !props.chatBusy;
    wasBusy.current = props.chatBusy;
    if (!finished || attachmentInput.sendBlocked || running.current) return;
    const urgent = interruptSendRef.current;
    if (urgent && urgent.conversationId === conversationId) {
      interruptSendRef.current = null;
      dispatchQueuedPrompt(urgent.item);
      return;
    }
    // 仅在本轮正常完成后出队，失败、取消、待确认均保留待发文字供编辑。
    if (!queue.length || props.sendError || props.messages.at(-1)?.payload?.agent?.status !== "done") return;
    const [next, ...rest] = queue;
    updateQueue(() => rest);
    dispatchQueuedPrompt(next);
  }, [props.chatBusy, props.messages, props.onSend, props.sendError, queue, conversationId, attachmentInput.sendBlocked]);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const threadDisabled = useAuiState((state) => state.thread.isDisabled);
  const { voiceListening, voiceError, voiceIconRef, toggleVoice } = composer;
  const { attachmentInputRef, draftFiles, hasDraftFiles, uploads, selectAttachments, sendBlocked } = attachmentInput;
  const uploading = uploads.some(job => !job.error);
  const draftBusy = props.attachmentBusy || uploads.some(job => job.draftIndex !== undefined);
  const { presentationService, quickMode, quickStatus, quickBusy, quickBaseDisabled, quickError, pptAttachmentProblem, submitQuickPpt, retryQuickCheck } = quickPresentation;
  const [mentionIndex, setMentionIndex] = useState(0);
  const mention = quickMode ? null : /(?:^|\s)@([^\s@]*)$/.exec(composerText);
  const query = mention?.[1].toLowerCase();
  const references = query === undefined ? [] : [
    ...props.messages.filter(item => item.id > 0).slice(-12).reverse().map(item => ({
      label: item.content, kind: item.role === "user" ? "提问" : "回答", load: async () => item.content
    })),
    ...(props.libraryReferences ?? []).map(file => ({
      label: file.title, kind: "资料库", load: async () => file.title + "\n" + await props.loadReference!(file.id)
    })),
    ...(props.otherConversations ?? []).map(chat => ({
      label: chat.title, kind: "其他对话", load: async () => (await props.revisions!.load(chat.id))
        .slice(-6).map(item => (item.role === "user" ? "提问" : "回答") + "：" + item.content).join("\n")
    }))
  ].filter(item => item.label.toLowerCase().includes(query)).slice(0, 40);
  const selectedReference = Math.min(mentionIndex, references.length - 1);
  async function insertReference(index: number) {
    const item = references[index];
    setLoading(true);
    try {
      const value = await item.load();
      if (current.current !== conversationId || props.chatInputRef.current?.value !== composerText) return;
      const prefix = composerText.slice(0, composerText.lastIndexOf("@"));
      const block = value.slice(0, 6000).replace(/\n/g, "\n> ");
      applyWelcomeStarter(prefix + "> " + block + (value.length > 6000 ? "…（已截取前 6000 字）" : "") + "\n\n");
    } catch {
      props.onAttachmentInvalid("引用读取失败，请重新选择。");
    } finally { setLoading(false); }
  }

  const pptProblem = pptAttachmentProblem
    || (quickMode && [...composerText.trim()].length > 16_000 ? "主题或粘贴内容最多 16,000 字，请精简后发送。" : "");
  const quickDisabled = quickBaseDisabled || Boolean(pptProblem) || (!composerText.trim() && !props.pendingAttachments.length);
  const imageMode = useImageMode({
    selectedSkillId: quickMode ? null : props.selectedSkillId,
    imageOptions: props.imageProposals?.api.options,
  });
  const hasImageAttachments = props.pendingAttachments.some(attachment => attachment.kind === "image");
  const visionInputUnavailable = hasImageAttachments && props.visionInputUnavailable === true;
  const normalSendDisabled = threadDisabled
    || sendBlocked
    || Boolean(props.modelSelectionBusy)
    || imageMode.blocked || visionInputUnavailable || (!imageMode.active && Boolean(props.modelProfileUnavailable))
    || !composerText.trim();

  const sendTitle = hasDraftFiles ? "请先上传或移除草稿附件"
    : props.removingAttachmentId ? "附件移除后即可发送"
    : attachmentInput.limitError ? attachmentInput.limitError
    : uploads.some(job => job.error) ? "请先处理失败的附件"
    : props.attachmentBusy || uploading ? "资料处理完成后即可发送"
    : props.modelSelectionBusy ? "模型选择保存后即可发送"
    : visionInputUnavailable ? "当前没有可用的视觉模型，请切换模型或移除图片"
    : !imageMode.active && props.modelProfileUnavailable ? "当前模型已停用，请切换模型"
    : quickMode ? (quickBusy ? "正在提交 PPT" : pptProblem || quickStatus?.reason || "生成 PPT")
    : composerText.trim() ? "发送消息" : "找不到发送的内容";

  function applyWelcomeStarter(template: string, starterId?: string) {
    setSelectedStarter(starterId ?? null);
    composer.setText(template);
    requestAnimationFrame(() => {
      const input = props.chatInputRef.current;
      if (!input) return;
      input.focus();
      const cursor = template.length;
      input.setSelectionRange(cursor, cursor);
    });
  }

  const modelPicker = <ComposerModelPicker
    configured={props.modelConfigured !== false}
    modelSettings={props.modelSettings}
    recentModels={props.recentModels}
    currentModelName={props.currentModelName}
    defaultModelName={props.defaultModelName}
    profiles={props.modelProfiles ?? []}
    serviceModels={props.serviceModels}
    additionalServiceModels={props.additionalServiceModels}
    onDiscover={props.onDiscoverServiceModels}
    onServiceChange={props.onServiceModelChange}
    selectedProfileId={props.selectedModelProfileId ?? null}
    profileDisabled={Boolean(props.modelProfileUnavailable)}
    serviceUnavailable={Boolean(props.modelUnavailable)}
    busy={Boolean(props.modelSelectionBusy)}
    canSelect={!props.chatBusy && Boolean(conversationId)}
    onChange={(profileId) => props.onModelProfileChange?.(profileId)}
    onOpenSettings={props.onOpenModelSettings}
  />;

  async function removeAttachment(button: HTMLButtonElement, attachmentId: string) {
    const hadFocus = document.activeElement === button;
    if (!await props.onRemovePendingAttachment(attachmentId)) return;
    if (hadFocus && (document.activeElement === button || document.activeElement === document.body)) {
      props.chatInputRef.current?.focus({ preventScroll: true });
    }
  }

  const pendingImages = props.pendingAttachments.filter(attachment => attachment.kind === "image");
  const pendingDocuments = props.pendingAttachments.filter(attachment => attachment.kind === "document");

  function renderDraftAttachments(kind: "image" | "document") {
    if (conversationId === null || !hasDraftFiles) return null;
    const tiles = draftFiles.map((file, index) => {
      const isImage = chatAttachmentKind(file.name) === "image";
      if (isImage !== (kind === "image")) return null;
      return (
        <article key={index} className="composer-file-attachment composer-draft-file">
          <span className="composer-draft-file-name">{file.name}</span>
          {quickMode && chatAttachmentKind(file.name) !== "document" ? <small>PPT 不支持此附件</small>
            : <ActionButton size="sm" disabled={Boolean(draftBusy || props.chatBusy || quickBusy)} onClick={() => selectAttachments([file], quickMode, index)} aria-label={`上传 ${file.name}`}>上传附件</ActionButton>}
          <ActionButton size="sm" disabled={Boolean(draftBusy || quickBusy)} onClick={() => props.onDraftFilesChange?.(conversationId, draftFiles.filter((_, itemIndex) => itemIndex !== index))} aria-label={`移除草稿附件 ${file.name}`}>移除</ActionButton>
        </article>
      );
    }).filter(tile => tile !== null);
    if (!tiles.length) return null;
    return <div className="composer-attachments" role="group" aria-label={kind === "image" ? "尚未上传的草稿图片" : "尚未上传的草稿附件"}>{tiles}</div>;
  }

  function renderRemoveAttachment(attachment: ChatAttachment) {
    const removing = attachment.id === props.removingAttachmentId;
    return <button className="composer-attachment-remove" type="button" disabled={quickBusy || (props.attachmentBusy && !removing)}
      aria-busy={removing || undefined} aria-disabled={removing || undefined}
      onClick={event => { if (!removing) void removeAttachment(event.currentTarget, attachment.id); }}
      aria-label={`移除 ${attachment.original_filename}`} title={removing ? "正在移除附件" : "移除附件"}>
      {removing ? <LoaderCircle size={11} className="spinning" aria-hidden="true" /> : <X size={11} aria-hidden="true" />}
    </button>;
  }

  const composerHeader = (
    <>
      {renderDraftAttachments("image")}
      {hasImageAttachments && !visionInputUnavailable && props.visionModelName ? (
        <p className="composer-input-hint">图片将自动发送给视觉模型：{props.visionModelName}</p>
      ) : null}
      {visionInputUnavailable ? (
        <p className="composer-input-hint" role="alert">当前没有可用的视觉模型，请切换模型后再发送图片。</p>
      ) : null}
      {pendingImages.length || uploads.some(job => job.preview) ? (
        <div className="composer-attachments composer-image-strip" role="group" aria-label="待发送图片">
          {pendingImages.map(attachment => (
            <article key={attachment.id} className="composer-image-attachment">
              <button type="button" className="composer-attachment-preview-button" onClick={() => props.onPreviewAttachment(attachment)}
                aria-label={`${props.previewUrls[attachment.id] ? "查看" : "预览"} ${attachment.original_filename}`} title={attachment.original_filename}>
                {props.previewUrls[attachment.id] ? (
                  <img className="composer-attachment-preview" src={props.previewUrls[attachment.id]} alt={`${attachment.original_filename} 预览`} />
                ) : <span className="composer-image-placeholder"><ImagePlus size={19} aria-hidden="true" /></span>}
              </button>
              {renderRemoveAttachment(attachment)}
            </article>
          ))}
          {uploads.map(job => job.preview && (
            <article key={job.id} className="composer-image-attachment uploading" aria-label="正在处理的附件" aria-busy={!job.error}>
              <img className="composer-attachment-preview" src={job.preview} alt={`${job.file.name} 预览`} />
            </article>
          ))}
        </div>
      ) : null}
      {attachmentInput.limitError && <p role="alert">{attachmentInput.limitError}</p>}
      {uploads.length > 0 && <div className="composer-upload-list" role="group" aria-label="附件处理进度">
        {uploads.map(job => (
          <div className="composer-attachment-status" key={job.id}>
            <span title={job.file.name}>{job.file.name}</span>
            <span role={job.error ? "alert" : "status"}>{job.error || (job.phase === "queued" ? "等待上传" : job.phase === "parsing" ? "解析中" : "上传中")}</span>
            {job.phase === "failed" && <ActionButton size="sm" aria-label={`重试 ${job.file.name}`} onClick={() => attachmentInput.retryUpload(job.id)}>重试</ActionButton>}
            <ActionButton size="sm" aria-label={`${job.error ? "移除" : "取消"} ${job.file.name}`} onClick={() => attachmentInput.cancelUpload(job.id)}>{job.error ? "移除" : "取消"}</ActionButton>
          </div>
        ))}
      </div>}
      {uploading || (props.attachmentBusy && !props.restoringDraft && !props.removingAttachmentId) ? (
        <div className="composer-attachment-status" role="status"><LoaderCircle size={13} className="spinning" aria-hidden="true" />正在添加附件…</div>
      ) : null}
      {hasDraftFiles && conversationId !== null ? <p className="composer-draft-file-hint">请先上传或移除草稿附件，再发送消息。</p> : null}
      {quickMode ? (
        <div className="composer-ppt-status">
          <strong>制作 PPT</strong>
          <span role="status">{!presentationService ? "PPT 制作服务未连接。" : !quickStatus ? "正在检查制作条件…" : quickStatus.available ? "输入主题、粘贴内容，或只上传资料。发送后自动制作，无需确认。" : quickStatus.reason}</span>
          {quickStatus && !quickStatus.available ? <button type="button" onClick={quickStatus.code === "model_unavailable" ? props.onOpenModelSettings : retryQuickCheck}>{quickStatus.code === "model_unavailable" ? "模型设置" : "重新检查"}</button> : null}
          {pptProblem || quickError?.conversationId === conversationId ? <p role="alert">{pptProblem || quickError?.message}</p> : null}
        </div>
      ) : null}
    </>
  );

  const keyboardHints = useKeyboardHints();
  const openThreadSearch = props.onOpenThreadSearch;
  const openShortcuts = props.onOpenShortcuts;
  const extraSlashCommands = useMemo<SlashCommand[]>(() => {
    const items: SlashCommand[] = [
      {
        id: "tool:extensions",
        group: "tool",
        command: "/外部连接",
        label: "外部连接",
        aliases: ["extensions", "mcp", "plugins", "plugin", "waibulianjie", "lianjie", "chajian", "技能管理", "管理技能", "插件", "连接"],
        description: "管理技能、插件与 MCP 外部连接",
        icon: Plug,
        onExecute: () => {
          window.location.hash = "#/settings/extensions";
        },
      },
    ];
    if (props.hasMessages && openThreadSearch) {
      items.push({
        id: "tool:search",
        group: "tool",
        command: "/查找",
        label: "对话内查找",
        aliases: ["search", "find", "chazhao", "sousuo", "搜索", "查找"],
        description: keyboardHints ? "在当前对话中查找内容 (Ctrl+F)" : "在当前对话中查找内容",
        icon: Search,
        onExecute: () => openThreadSearch(),
      });
    }
    if (keyboardHints && openShortcuts) {
      items.push({
        id: "tool:shortcuts",
        group: "tool",
        command: "/快捷键",
        label: "键盘快捷键",
        aliases: ["shortcuts", "keys", "hotkey", "help", "kuaijiejian", "bangzhu", "帮助", "快捷键"],
        description: "查看键盘快捷键速查 (Shift+?)",
        icon: Keyboard,
        onExecute: () => openShortcuts(),
      });
    }
    return items;
  }, [props.hasMessages, openThreadSearch, openShortcuts, keyboardHints]);

  return (
    <div className="chat-composer" data-expanded={expanded} data-glow={props.chatBusy
      ? props.latestAgent?.events.some(event => event.status === "running" && !event.tool_name.startsWith("agent_")) ? "working" : "thinking"
      : props.sendError || props.latestAgent?.status === "failed" ? "error" : "idle"}>
      {!props.hasConversationContent && props.density !== "dock" ? (
        <div className="chat-welcome">
          <h2>今天，想完成什么？</h2>
          <p>提问、查资料，或描述你想生成的图片。</p>
        </div>
      ) : null}
      {props.modelFeedback}
      {props.notices}
      {composer.hasIncomingDraft ? (
        <section className="chat-retry-prompt" aria-label="资讯分析草稿">
          <FileText size={14} />
          <span>资讯分析草稿已准备，当前输入已保留。</span>
          <button type="button" disabled={props.chatBusy} onClick={composer.importIncomingDraft}>替换为资讯草稿</button>
          <button type="button" onClick={props.onComposerDraftConsumed}>保留当前输入</button>
        </section>
      ) : null}

      {removed && <div role="status" className="pending-prompts">已取消排队
        <button type="button" onClick={() => {
          updateQueue(items => [...items, removed]);
          setRemoved(undefined);
        }}>撤销</button></div>}
      {queue.length > 0 && <div className="pending-prompts" aria-label="待发消息">
        <small>{props.chatBusy ? "完成后依次发送" : "队列已暂停，编辑后可重发"} · 各对话独立保留</small>
        {queue.map((item, index) => <div key={index}>
          <span>{index + 1}. {item.text}</span>
          <button type="button" onClick={() => {
            updateQueue(items => items.filter((_, i) => i !== index));
            if (!props.chatBusy) {
              dispatchQueuedPrompt(item);
              return;
            }
            interruptSendRef.current = { conversationId, item };
            aui.thread().cancelRun();
          }}>立即发送</button>
          <button type="button" onClick={() => {
            applyWelcomeStarter([composerText, item.text].filter(Boolean).join("\n"));
            updateQueue(items => items.filter((_, i) => i !== index));
          }}>编辑</button>
          <button type="button" onClick={() => { setRemoved(item); updateQueue(items => items.filter((_, i) => i !== index)); }}>取消排队</button>
        </div>)}
      </div>}
      <PromptComposer
        expanded={expanded}
        convertLongPaste={!quickMode}
        dropHint={quickMode ? "松开添加演示文稿资料" : "松开添加图片或文档"}
        inputMenu={<>
          {mention && dismissed !== composerText && <div className="composer-slash-menu reference-menu" aria-label="引用内容">
            <strong>引用到草稿</strong>
            {loading && <span role="status">正在读取…</span>}
            {!references.length && <p>没有匹配的内容</p>}
            {references.map((item, index) => <button type="button" className={"composer-slash-item" + (index === selectedReference ? " is-active" : "")} key={index}
              disabled={loading} onMouseEnter={() => setMentionIndex(index)} onMouseDown={event => event.preventDefault()} onClick={() => void insertReference(index)}>
              <small>{item.kind}</small><span>{item.label.replace(/^[#>*\s]+/, "").replaceAll("**", "").slice(0, 80)}</span>
            </button>)}
            <button type="button" className="composer-slash-item" onClick={props.onOpenLibrary}>浏览我的文件</button>
          </div>}
        </>}
                onInputKeyDownCapture={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (mention && references.length && dismissed !== composerText && ["ArrowDown", "ArrowUp"].includes(event.key)) {
                    event.preventDefault();
                    const index = (selectedReference + (event.key === "ArrowDown" ? 1 : -1) + references.length) % references.length;
                    setMentionIndex(index);
                    event.currentTarget.closest(".composer-slash-anchor")?.querySelectorAll(".reference-menu button")[index]?.scrollIntoView({ block: "nearest" });
                    return;
                  }
                  if (mention && dismissed !== composerText && ["Enter", "Escape"].includes(event.key)) {
                    event.preventDefault();
                    event.stopPropagation();
                    if (event.key === "Escape") setDismissed(composerText);
                    if (event.key === "Enter" && references.length && !loading) void insertReference(selectedReference);
                    return;
                  }
                  if (event.key === "ArrowUp" && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
                    && !event.currentTarget.value && !quickMode && !props.chatBusy && !voiceListening && !props.hasClarification) {
                    const previous = props.messages.filter(m => m.role === "user" && m.id > 0 && m.content.trim()).at(-1);
                    if (!previous) return;
                    event.preventDefault();
                    event.stopPropagation();
                    applyWelcomeStarter(previous.content);
                    return;
                  }
                }}
        value={composerText}
        onChange={(next) => { setSelectedStarter(null); setDismissed(null); setMentionIndex(0); flushTapSync(() => aui.composer().setText(next)); }}
        onSubmit={() => {
          if (quickMode) {
            if (!props.chatBusy && !quickDisabled) void submitQuickPpt();
            return;
          }
          if (!normalSendDisabled) aui.composer().send();
        }}
        inputRef={props.chatInputRef}
        ariaLabel="输入消息"
        hintId="composer-input-hint"
        placeholder={imageMode.active ? "描述要生成的画面，或上传参考图并说明修改要求…" : quickMode ? "例如：智能体架构设计讲解" : props.hasClarification ? "回答上面的问题，或直接说下一件…" : "说说你想做什么，或描述想要的画面…"}
        slashEnabled={!quickMode && !props.chatBusy}
        selectedSkillId={props.selectedSkillId}
        onSelectSkill={props.onSelectSkill}
        skillDisabled={props.chatBusy || quickBusy}
        extraSlashCommands={extraSlashCommands}
        fileInputRef={attachmentInputRef}
        fileAccept={quickMode ? DOCUMENT_ATTACHMENT_ACCEPT : CHAT_ATTACHMENT_ACCEPT}
        dropDisabled={Boolean(props.attachmentBusy)}
        reportUnsupportedFiles
        onSelectFiles={files => selectAttachments(files, quickMode)}
        header={composerHeader}
        inputHeader={<>
          {renderDraftAttachments("document")}
          {pendingDocuments.length ? (
            <div className="composer-attachments" role="group" aria-label="待发送附件">
              {pendingDocuments.map(attachment => (
                <article key={attachment.id} className="composer-document-attachment">
                  <DocumentAttachmentButton filename={attachment.original_filename} onPreview={() => props.onPreviewAttachment(attachment)} />
                  {renderRemoveAttachment(attachment)}
                </article>
              ))}
            </div>
          ) : null}
        </>}
        leadingTools={
          <ComposerResources
            key={conversationId}
            busy={props.attachmentBusy}
            documentsOnly={quickMode}
            onUpload={() => attachmentInputRef.current?.click()}
            onOpenLibrary={props.onOpenLibrary}
          />
        }
        webSearch={!quickMode && props.onWebSearchChange ? {
          enabled: webSearchActive,
          strategy: props.webSearchOptions?.strategy,
          available: props.webSearchAvailable !== false,
          disabled: !conversationId || props.webSearchAvailable === false,
          title: props.webSearchAvailable === false ? "联网搜索服务未启用" : "允许当前对话接下来的回复按需联网搜索",
          onChange: (enabled) => props.onWebSearchChange?.(enabled),
        } : undefined}
        actionTools={<>
              {(expanded || composerText.length > 120 || composerText.includes("\n")) && <button className="compose-expand" type="button"
                aria-label={expanded ? "收起编辑器" : "展开编辑器"} onClick={() => { setExpanded(!expanded); props.chatInputRef.current?.focus(); }}>
                {expanded ? <Shrink size={16} /> : <Expand size={16} />}
              </button>}
              {props.chatBusy && !quickMode && !imageMode.active && composerText.trim() && <button type="button" className="queue-send"
                disabled={!!props.pendingAttachments.length || sendBlocked}
                title="本轮完成后发送这条文字" aria-label="加入发送队列" onClick={() => {
                  updateQueue(items => [...items, { text: composerText, web: webSearchActive, options: props.webSearchOptions }]);
                  composer.setText("");
                }}><ListPlus size={17} /></button>}
              {!quickMode && !props.chatBusy && (props.hasMessages && props.latestAgent || conversationId && onPreviewContext) &&
                <AnswerContextPanel key={conversationId} agent={props.latestAgent} revisions={props.revisions} onLoadMemory={props.onLoadMemory}
                  conversationId={conversationId ?? undefined} contextPreferences={props.contextPreferences}
                  otherConversations={props.otherConversations} onEditMemory={props.onEditMemory} onDeleteMemory={props.onDeleteMemory}
                  editing={Boolean(composerText.trim() || props.pendingAttachments.length || !props.latestAgent)}
                  draftKey={props.visible === false ? undefined : JSON.stringify([props.pendingAttachments.map(file => file.id),
                    props.visionAttachmentIds, props.selectedModelProfileId, props.currentModelName, props.messages.at(-1)?.id])}
                  draftText={composerText}
                  onPreviewContext={onPreviewContext && conversationId ? ((options, signal) => onPreviewContext(options, composerText,
                    props.pendingAttachments.map(file => file.id), props.visionAttachmentIds, signal)) : undefined}
                  onStartFromSummary={props.onStartFromSummary}
                  messages={props.messages} contextOptions={props.contextOptions} onContextChange={props.onContextChange} />}
        </>}
        modelPicker={!imageMode.active && modelPicker}
        voice={{
          listening: voiceListening,
          disabled: props.chatBusy,
          error: voiceError,
          iconRef: voiceIconRef,
          onToggle: toggleVoice,
        }}
        submit={props.chatBusy ? {
          mode: "cancel",
          disabled: props.taskCancelBusy,
          label: props.taskCancelBusy ? "正在停止生成" : "停止生成",
          onCancel: () => aui.thread().cancelRun(),
        } : quickMode ? {
          mode: "send",
          disabled: quickDisabled,
          loading: quickBusy,
          label: "生成 PPT",
          title: sendTitle,
        } : {
          mode: "send",
          disabled: normalSendDisabled,
          label: "发送",
          title: sendTitle,
        }}
      >
        <ChatContextChips context={props.sessionContext} />
        {imageMode.issue}
      </PromptComposer>
      {!quickMode && !props.hasConversationContent && props.density !== "dock" ? (
        <section className="chat-welcome-support" aria-label="继续工作与快速开始">
          {props.otherConversations?.length ? (
            <div className="chat-recent-work">
              <div className="chat-welcome-support-head"><strong>继续工作</strong><span>最近对话</span></div>
              <div className="chat-recent-work-list">
                {props.otherConversations.slice(0, 3).map((chat) => (
                  <button key={chat.id} type="button" className="chat-recent-work-item" onClick={() => props.onSelectConversation?.(chat.id)}>
                    <span>{chat.title || "未命名对话"}</span><small>打开</small>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          {selectedStarter ? <p className="chat-starter-selection" role="status">已选择：{WELCOME_STARTERS.find((starter) => starter.id === selectedStarter)?.title}</p> : null}
          <div className="chat-welcome-support-head"><strong>快速开始</strong><span>选一个方向，输入框会自动填充</span></div>
          <div className="chat-welcome-starters" role="group" aria-label="快速体验场景">
            {WELCOME_STARTERS.map((starter) => (
              <button
                key={starter.id}
                type="button"
                className={`chat-welcome-starter${selectedStarter === starter.id ? " is-selected" : ""}`}
                onClick={() => applyWelcomeStarter(starter.prompt, starter.id)}
              >
                <span className="chat-welcome-starter-head"><span className="chat-welcome-starter-title"><starter.icon size={16} aria-hidden="true" /><strong>{starter.title}</strong></span><small>{starter.tag}</small></span>
                <span className="chat-welcome-starter-desc">{starter.description}</span>
              </button>
            ))}
          </div>
        </section>
      ) : null}
      {props.attachmentPreview}
    </div>
  );
}

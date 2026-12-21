import { useAui, useAuiState } from "@assistant-ui/store";
import { flushTapSync } from "@assistant-ui/tap";
import { Expand, Shrink, ListPlus, FileText, ImagePlus, Keyboard, Plug, Search, X } from "lucide-react";
import { useState, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { CHAT_ATTACHMENT_ACCEPT, DOCUMENT_ATTACHMENT_ACCEPT, chatAttachmentKind } from "../../features/chat/attachment-formats";
import { ComposerModelPicker } from "../../features/chat/ComposerModelPicker";
import { AnswerContextPanel } from "./AnswerContextPanel";
import { ChatContextChips } from "../../features/chat/MessagePresentation";
import type { ChatAttachment, ChatWorkspaceProps } from "../../features/chat/types";
import { SkillPicker } from "../../features/extensions/SkillPicker";
import { ComposerResources } from "../ComposerResources";
import { PromptComposer } from "../PromptComposer";
import { ActionButton } from "../ui/ActionButton";
import type { useComposerAttachments } from "./useComposerAttachments";
import type { useConversationComposer } from "./useConversationComposer";
import type { useQuickPresentationComposer } from "./useQuickPresentationComposer";

const WELCOME_STARTERS = [
  {
    id: "trip",
    title: "出行攻略规划",
    tag: "时间轴 + 对比",
    description: "按时间节点规划一日游动线并附避坑要点",
    prompt: "帮我规划一份上海迪士尼亲子一日高效游玩攻略，优先用时间轴和对比卡片整理。"
  },
  {
    id: "compare",
    title: "多方案对比",
    tag: "对比卡片 + 图表",
    description: "结构化拆解优缺点、预算与适用场景",
    prompt: "请用对比卡片和数据图表帮我对比几个主流云原生部署方案的成本与适用场景。"
  },
  {
    id: "flow",
    title: "系统架构流程图",
    tag: "流程图",
    description: "梳理业务链路、异常处理与关键节点",
    prompt: "请画一张清晰的流程图说明用户下单到支付回调的完整异步状态流转。"
  },
  {
    id: "mindmap",
    title: "知识体系梳理",
    tag: "思维导图",
    description: "分层展开核心概念与学习路径",
    prompt: "请用思维导图梳理前端性能优化的核心方向与落地指标。"
  }
];

type ChatComposerProps = Pick<ChatWorkspaceProps,
  "onSend" | "onAttachmentInvalid" | "revisions" | "libraryReferences" | "loadReference" | "otherConversations" | "contextOptions" | "onContextChange" | "messages" | "sendError" | "latestAgent" | "onLoadMemory" | "additionalServiceModels" | "attachmentBusy" | "chatBusy" | "chatInputRef" | "currentConversationId"
  | "currentModelName" | "defaultModelName" | "density" | "modelConfigured" | "modelProfiles" | "modelProfileUnavailable" | "visionModelName" | "visionInputUnavailable"
  | "recentModels" | "modelSelectionBusy" | "modelSettings" | "modelUnavailable" | "onComposerDraftConsumed" | "onDiscoverServiceModels"
  | "onDraftFilesChange" | "onModelProfileChange" | "onOpenLibrary" | "onOpenModelSettings" | "onSelectSkill"
  | "onServiceModelChange" | "onWebSearchChange" | "selectedModelProfileId" | "selectedSkillId" | "serviceModels"
  | "sessionContext" | "taskCancelBusy" | "webSearchAvailable"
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
  previewUrls: Record<string, string>;
  uploadingPreview: { filename: string; url: string } | null;
  onPreviewAttachment: (attachment: ChatAttachment) => void;
  onRemovePendingAttachment: (attachmentId: string) => Promise<void>;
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

/** 渲染对话页欢迎区、附件状态、共用输入框与工具底栏。 */
export function ChatComposer(props: ChatComposerProps) {
  const { composer, attachmentInput, quickPresentation, currentConversationId: conversationId, webSearchActive } = props;
  const aui = useAui();
  const composerText = useAuiState((state) => state.composer.text);
  const [expanded, setExpanded] = useState(false);
  const [queue, setQueue] = useState<{ text: string; web: boolean }[]>([]);
  const [removed, setRemoved] = useState<{ text: string; web: boolean }>();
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
  useLayoutEffect(() => {
    wasBusy.current = props.chatBusy;
    setQueue([]);
    setRemoved(undefined);
    setExpanded(false);
  }, [conversationId]);
  useEffect(() => {
    const finished = wasBusy.current && !props.chatBusy;
    wasBusy.current = props.chatBusy;
    // 仅在本轮正常完成后出队，失败、取消、待确认均保留待发文字供编辑。
    if (!finished || !queue.length || running.current || props.sendError ||
        props.messages.at(-1)?.payload?.agent?.status !== "done") return;
    const [next, ...rest] = queue;
    running.current = true;
    setQueue(rest);
    void props.onSend(next.text, [], [], next.web).then(sent => {
      if (sent === false && current.current === conversationId) setQueue(items => [next, ...items]);
    }).finally(() => { running.current = false; });
  }, [props.chatBusy, props.messages, props.onSend, props.sendError, queue, conversationId]);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const threadDisabled = useAuiState((state) => state.thread.isDisabled);
  const { voiceListening, voiceError, voiceIconRef, toggleVoice } = composer;
  const { attachmentInputRef, draftFiles, hasDraftFiles, uploadDraftFile, selectAttachments } = attachmentInput;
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
  const hasImageAttachments = props.pendingAttachments.some(attachment => attachment.kind === "image");
  const visionInputUnavailable = hasImageAttachments && props.visionInputUnavailable === true;
  const normalSendDisabled = threadDisabled
    || hasDraftFiles
    || Boolean(props.attachmentBusy)
    || Boolean(props.modelSelectionBusy)
    || Boolean(props.modelProfileUnavailable)
    || visionInputUnavailable
    || !composerText.trim();

  const sendTitle = hasDraftFiles ? "请先上传或移除草稿附件"
    : props.attachmentBusy ? "资料处理完成后即可发送"
    : props.modelSelectionBusy ? "模型选择保存后即可发送"
    : props.modelProfileUnavailable ? "当前模型已停用，请切换模型"
    : visionInputUnavailable ? "当前没有可用的视觉模型，请切换模型或移除图片"
    : quickMode ? (quickBusy ? "正在提交 PPT" : pptProblem || quickStatus?.reason || "生成 PPT")
    : composerText.trim() ? "发送消息" : "找不到发送的内容";

  function applyWelcomeStarter(template: string) {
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

  function removeAttachment(button: HTMLButtonElement, remove: () => void) {
    const tile = button.closest("article")!;
    if (tile.animate && window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches) {
      tile.animate([{ opacity: 1 }, { opacity: .4, scale: ".96" }], { duration: 130, easing: "ease-out" });
    }
    remove();
  }

  const composerHeader = (
    <>
      {hasDraftFiles && conversationId !== null && (
        <div className="composer-attachments" aria-label="尚未上传的草稿附件">
          {draftFiles.map((file, index) => (
            <article key={index} className="composer-file-attachment composer-draft-file">
              <span className="composer-draft-file-name">{file.name}</span>
              {quickMode && chatAttachmentKind(file.name) !== "document" ? <small>PPT 不支持此附件</small>
                : <ActionButton size="sm" disabled={Boolean(props.attachmentBusy || props.chatBusy || quickBusy)} onClick={() => void uploadDraftFile(index)} aria-label={`上传 ${file.name}`}>上传附件</ActionButton>}
              <ActionButton size="sm" disabled={Boolean(props.attachmentBusy || quickBusy)} onClick={() => props.onDraftFilesChange?.(conversationId, draftFiles.filter((_, itemIndex) => itemIndex !== index))} aria-label={`移除草稿附件 ${file.name}`}>移除</ActionButton>
            </article>
          ))}
          <p className="composer-draft-file-hint">请先上传或移除草稿附件，再发送消息。</p>
        </div>
      )}
      {props.uploadingPreview ? (
        <div className="composer-attachments" aria-label="正在处理的附件">
          <article className="composer-image-attachment uploading">
            <img className="composer-attachment-preview" src={props.uploadingPreview.url} alt={`${props.uploadingPreview.filename} 预览`} />
          </article>
        </div>
      ) : null}
      {hasImageAttachments && !visionInputUnavailable && props.visionModelName ? (
        <p className="composer-input-hint">图片将自动发送给视觉模型：{props.visionModelName}</p>
      ) : null}
      {visionInputUnavailable ? (
        <p className="composer-input-hint" role="alert">当前没有可用的视觉模型，请切换模型后再发送图片。</p>
      ) : null}
      {props.pendingAttachments.length ? (
        <div className="composer-attachments" aria-label="待发送附件">
          {props.pendingAttachments.map((attachment) => (
            <article key={attachment.id} className={attachment.kind === "image" ? "composer-image-attachment" : "composer-file-attachment"}>
              {attachment.kind === "image" && props.previewUrls[attachment.id]
                ? <button
                  type="button"
                  className="composer-attachment-preview-button"
                  onClick={() => props.onPreviewAttachment(attachment)}
                  aria-label={`查看 ${attachment.original_filename}`}
                ><img className="composer-attachment-preview" src={props.previewUrls[attachment.id]} alt={`${attachment.original_filename} 预览`} /></button>
                : <button type="button" className="composer-file-preview-button" onClick={() => props.onPreviewAttachment(attachment)} aria-label={`预览 ${attachment.original_filename}`} title={`预览 ${attachment.original_filename}`}>
                  <span className="composer-attachment-icon">{attachment.kind === "document" ? <FileText size={15} /> : <ImagePlus size={15} />}</span>
                  <span><strong>{attachment.original_filename}</strong><small>点击预览 · 随本轮发送</small></span>
                </button>}
              <button className="composer-attachment-remove" type="button" disabled={quickBusy} onClick={event => removeAttachment(event.currentTarget, () => void props.onRemovePendingAttachment(attachment.id))} aria-label={`移除 ${attachment.original_filename}`}>
                <X size={14} />
              </button>
            </article>
          ))}
        </div>
      ) : null}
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

  return (
    <div className="chat-composer" data-expanded={expanded} data-glow={props.chatBusy
      ? props.latestAgent?.events.some(event => event.status === "running" && !event.tool_name.startsWith("agent_")) ? "working" : "thinking"
      : props.sendError || props.latestAgent?.status === "failed" ? "error" : "idle"}>
      {!props.hasConversationContent && props.density !== "dock" ? (
        <div className="chat-welcome">
          <h2>今天，想完成什么？</h2>
          <p>提问、查资料，或描述你想生成的图片。</p>
          {!quickMode ? (
            <div className="chat-welcome-starters" role="group" aria-label="快速体验场景">
              {WELCOME_STARTERS.map((starter) => (
                <button
                  key={starter.id}
                  type="button"
                  className="chat-welcome-starter"
                  onClick={() => applyWelcomeStarter(starter.prompt)}
                >
                  <span className="chat-welcome-starter-head">
                    <strong>{starter.title}</strong>
                    <small>{starter.tag}</small>
                  </span>
                  <span className="chat-welcome-starter-desc">{starter.description}</span>
                </button>
              ))}
            </div>
          ) : null}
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
          setQueue(items => [...items, removed]);
          setRemoved(undefined);
        }}>撤销</button></div>}
      {queue.length > 0 && <div className="pending-prompts" aria-label="待发消息">
        <small>{props.chatBusy ? "完成后依次发送" : "队列已暂停，编辑后可重发"} · 切换对话后清空</small>
        {queue.map((item, index) => <div key={index}>
          <span>{index + 1}. {item.text}</span>
          <button type="button" onClick={() => {
            applyWelcomeStarter([composerText, item.text].filter(Boolean).join("\n"));
            setQueue(items => items.filter((_, i) => i !== index));
          }}>编辑</button>
          <button type="button" onClick={() => { setRemoved(item); setQueue(items => items.filter((_, i) => i !== index)); }}>取消排队</button>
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
        onChange={(next) => { setDismissed(null); setMentionIndex(0); flushTapSync(() => aui.composer().setText(next)); }}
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
        placeholder={quickMode ? "例如：智能体架构设计讲解" : props.hasClarification ? "回答上面的问题，或直接说下一件…" : "说说你想做什么，或描述想要的画面…"}
        slashEnabled={!quickMode && !props.chatBusy}
        fileInputRef={attachmentInputRef}
        fileAccept={quickMode ? DOCUMENT_ATTACHMENT_ACCEPT : CHAT_ATTACHMENT_ACCEPT}
        dropDisabled={Boolean(props.attachmentBusy)}
        onSelectFiles={(files) => { void selectAttachments(files); }}
        header={composerHeader}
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
              {props.chatBusy && !quickMode && composerText.trim() && <button type="button" className="queue-send"
                disabled={!!props.pendingAttachments.length || hasDraftFiles || props.attachmentBusy}
                title="本轮完成后发送这条文字" aria-label="加入发送队列" onClick={() => {
                  setQueue(items => [...items, { text: composerText, web: webSearchActive }]);
                  composer.setText("");
                }}><ListPlus size={17} /></button>}
              {!quickMode && props.hasMessages && !props.chatBusy && props.latestAgent &&
                <AnswerContextPanel key={conversationId} agent={props.latestAgent} revisions={props.revisions} onLoadMemory={props.onLoadMemory}
                  messages={props.messages} contextOptions={props.contextOptions} onContextChange={props.onContextChange} />}
        </>}
        modelPicker={modelPicker}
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
        keepHintVisible={!props.chatBusy && !props.hasMessages && props.density !== "dock"}
        footerTools={
          <>
            <SkillPicker selectedSkillId={props.selectedSkillId} onSelectSkill={props.onSelectSkill} />
            <a className="composer-tool composer-connections-tool" href="#/settings/extensions" aria-label="外部连接" title="管理插件与 MCP 外部连接">
              <Plug size={16} aria-hidden="true" /><span>外部连接</span>
            </a>
            {props.hasMessages && props.onOpenThreadSearch ? (
              <button
                type="button"
                className="composer-tool composer-search-tool"
                aria-label="对话内查找"
                title="在当前对话中查找 (Ctrl+F)"
                onClick={props.onOpenThreadSearch}
              >
                <Search size={15} aria-hidden="true" /><span>查找</span>
              </button>
            ) : null}
            {props.onOpenShortcuts ? (
              <button
                type="button"
                className="composer-tool composer-shortcuts-tool"
                aria-label="键盘快捷键"
                title="键盘快捷键速查 (Shift+?)"
                onClick={props.onOpenShortcuts}
              >
                <Keyboard size={15} aria-hidden="true" /><span>快捷键</span>
              </button>
            ) : null}
          </>
        }
      >
        <ChatContextChips context={props.sessionContext} />
      </PromptComposer>
      {props.attachmentPreview}
    </div>
  );
}

import { useAui, useAuiState } from "@assistant-ui/store";
import { flushTapSync } from "@assistant-ui/tap";
import { FileText, ImagePlus, Keyboard, Plug, Search, X } from "lucide-react";
import type { ReactNode } from "react";
import { CHAT_ATTACHMENT_ACCEPT, DOCUMENT_ATTACHMENT_ACCEPT, chatAttachmentKind } from "../../features/chat/attachment-formats";
import { ComposerModelPicker } from "../../features/chat/ComposerModelPicker";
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
  "additionalServiceModels" | "attachmentBusy" | "chatBusy" | "chatInputRef" | "currentConversationId"
  | "currentModelName" | "defaultModelName" | "density" | "modelConfigured" | "modelProfiles" | "modelProfileUnavailable"
  | "modelSelectionBusy" | "modelSettings" | "modelUnavailable" | "onComposerDraftConsumed" | "onDiscoverServiceModels"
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
  const threadDisabled = useAuiState((state) => state.thread.isDisabled);
  const { voiceListening, voiceError, voiceIconRef, toggleVoice } = composer;
  const { attachmentInputRef, draftFiles, hasDraftFiles, uploadDraftFile, selectAttachments } = attachmentInput;
  const { presentationService, quickMode, quickStatus, quickBusy, quickBaseDisabled, quickError, pptAttachmentProblem, submitQuickPpt, retryQuickCheck } = quickPresentation;

  const pptProblem = pptAttachmentProblem
    || ([...composerText.trim()].length > 16_000 ? "主题或粘贴内容最多 16,000 字，请精简后发送。" : "");
  const quickDisabled = quickBaseDisabled || Boolean(pptProblem) || (!composerText.trim() && !props.pendingAttachments.length);
  const normalSendDisabled = threadDisabled
    || hasDraftFiles
    || Boolean(props.attachmentBusy)
    || Boolean(props.modelSelectionBusy)
    || Boolean(props.modelProfileUnavailable)
    || !composerText.trim();

  const sendTitle = hasDraftFiles ? "请先上传或移除草稿附件"
    : props.attachmentBusy ? "资料处理完成后即可发送"
    : props.modelSelectionBusy ? "模型选择保存后即可发送"
    : props.modelProfileUnavailable ? "当前模型已停用，请切换模型"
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
              <button className="composer-attachment-remove" type="button" disabled={quickBusy} onClick={() => void props.onRemovePendingAttachment(attachment.id)} aria-label={`移除 ${attachment.original_filename}`}>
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
    <div className="chat-composer">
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

      <PromptComposer
        value={composerText}
        onChange={(next) => flushTapSync(() => aui.composer().setText(next))}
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

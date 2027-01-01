import type { ReactNode, RefObject } from "react";
import type { AgentCapabilities, Conversation, ModelCatalogEntry, ModelProtocol } from "../../types";
import type { ResultServices } from "./result-types";
import type { ComposerModelSettings } from "./ComposerModelParameters";
import type { AgentPlanRisk } from "./agent-plan-risk.generated";
import type { ImageStudioApi } from "../product/imageStudioApi";

export type WebSearchTopic = "auto" | "general" | "news" | "finance";
export type WebSearchSourcePreference = "none" | "technical";
export type WebSearchOptions = {
  version: 1;
  enabled: boolean;
  topic: WebSearchTopic;
  source_preference: WebSearchSourcePreference;
  strategy?: "auto" | "required";
  time_range?: "day" | "week" | "month" | "year" | null;
  include_domains?: string[];
  provider?: string;
};

/** 设置页编辑首页与新对话的联网条件。 */
export type WebSearchSettings = {
  enabled: boolean;
  options?: WebSearchOptions;
  capabilities?: AgentCapabilities["web_research"];
  onChange: (options: WebSearchOptions) => void;
};

export type ModelSelection = {
  profile_id: string;
  connection_id: string;
  profile_revision: number;
  connection_revision: number;
  model_name: string;
  model_base_url?: string;
  model_protocol?: string;
  policy_version?: number;
  selection_reason?: string;
  capability_status?: string;
  stage_selections?: Record<string, { model_name?: string; profile_id?: string; profile_revision?: number; connection_revision?: number; selection_reason?: string; capability_status?: string }>;
  /** A LiteLLM router fallback model answered (part of) this turn. */
  fallback_used?: boolean;
  answered_profile_id?: string;
  answered_model_name?: string;
};

/** 执行记录及任务计划，兼容缺少步骤关联和预期结果的历史记录。 */
/** 服务端保存的公开阶段。同一运行只接受较大的 revision。 */
export type RunProgress = {
  version: 1;
  run_id: string;
  stage: string;
  revision: number;
  message: string;
};

export type AgentRunResult = {
  answer_context?: {
    input_tokens: number | null;
    context_limit: number | null;
    history_count: number;
    memory_ids: number[];
    /** 请求中可分类的文本字符数，不能直接换算为模型上报的 Token。 */
    breakdown?: Record<string, number> | null;
  } | null;
  progress?: RunProgress;
  evidence?: import("./local-evidence").LocalEvidence[];
  attachment_readings?: Array<{
    attachment_id: string; source_revision: string; status: "full" | "partial" | "unavailable";
    excerpt_count: number; page_count?: number; incomplete?: boolean;
  }>;
  citations?: Array<{ citation_id: string; status: "verified" | "unverified" }>;
  image_generation_prompt?: string | null;
  assets?: ChatAttachment[];
  output_blocks?: Array<{ type: "text"; text: string } | { type: "image"; asset_id: string }>;
  model_selection?: ModelSelection;
  provider: string;
  platform: string;
  rounds: number;
  status: "done" | "failed" | "waiting_user" | "cancelled";
  stop_reason?: string;
  started_at?: string | null;
  completed_at?: string | null;
  duration_ms?: number | null;
  error?: { code: string; message: string; retryable: boolean } | null;
  events: Array<{
    round: number;
    tool_call_id: string;
    tool_name: string;
    status: string;
    message: string;
    started_at?: string | null;
    completed_at?: string | null;
    duration_ms?: number | null;
    data?: Record<string, unknown> & { step_id?: string };
  }>;
  plan?: {
    goal: string;
    route: string;
    requires_confirmation: boolean;
    steps: Array<{
      id: string;
      title: string;
      tool_name: string;
      risk: AgentPlanRisk;
      expected_result?: string;
      depends_on?: string[];
      status: "pending" | "running" | "done" | "failed" | "blocked";
    }>;
  } | null;
};

export type ChatImageProposal = Readonly<{ request_id: string; prompt: string }>;
export type ChatImageProposalServices = {
  api: Pick<ImageStudioApi, "task"> & Partial<Pick<ImageStudioApi, "options">>;
  onOpenHistory: () => void;
};

export type ChatMessage = {
  id: number;
  role: "user" | "assistant";
  content: string;
  created_at: string;
  payload?: {
    skill_binding?: { id: string; auto_selected?: boolean };
    image_edit_pending?: boolean;
    image_proposal?: ChatImageProposal;
    agent?: AgentRunResult;
    model_selection?: ModelSelection;
    attachments?: ChatAttachment[];
    web_search?: boolean;
    web_search_strategy?: WebSearchOptions["strategy"];
    web_search_time_range?: WebSearchOptions["time_range"];
    web_search_include_domains?: string[];
    web_search_topic?: WebSearchTopic;
    web_search_source_preference?: WebSearchSourcePreference;
    web_search_options?: WebSearchOptions;
    web_search_mode?: WebSearchMode;
  };
};

export type ChatAttachment = {
  id: string;
  origin?: "generated";
  width?: number;
  height?: number;
  model_name?: string;
  kind: "image" | "document";
  original_filename: string;
  parse_status: "pending" | "parsed" | "failed";
  content_type?: string;
  size_bytes?: number;
  vision_status?: "not_requested" | "consented" | "failed";
  parsed_text?: string;
  redacted_text?: string;
  evidence?: Array<{ excerpt?: string; locator?: string }>;
  source_revision?: string | null;
  metadata?: { character_count?: number; privacy_findings?: Array<{ entity_type: string; preview: string }> };
};

/** 对话附件在预览弹窗中的保存回调。 */
export type AttachmentTransferActions = {
  onSaveToFiles: (attachment: ChatAttachment) => Promise<void>;
};

export type AttachmentConfig = {
  storage: "local" | "minio" | "cos";
  vision_enabled: boolean;
  vision_ready: boolean;
  vision_url_ttl_seconds: number;
  requires_public_endpoint: boolean;
  checks?: Array<{
    key: string;
    label: string;
    status: "ok" | "warning" | "disabled";
    message: string;
  }>;
};

export type ChatRetryDraft = {
  content: string;
  modelProfileId?: string | null;
  attachmentIds: string[];
  visionAttachmentIds: string[];
  webSearch?: boolean;
  webSearchTopic?: WebSearchTopic;
  webSearchSourcePreference?: WebSearchSourcePreference;
  webSearchProvider?: string;
  webSearchOptions?: WebSearchOptions;
  partialContent?: string;
  syncOnly?: boolean;
  runId?: string;
  runAcknowledged?: boolean;
  rewindMessageId?: number;
  attachmentRetry?: { assistantId: number; skillId: string | null; compact?: boolean };
  progress?: RunProgress;
  reason?: "send_failed" | "interrupted";
};

export type WebSearchMode = "auto" | "technical" | "general";

export type ChatClarificationOption = {
  id: string;
  label: string;
  send: string;
};

export type ChatClarification = {
  question: string;
  options: ChatClarificationOption[];
  allowCustom: boolean;
};

export type ChatSessionContext = {
  sourceLabel?: string | null;
  analysisLabel?: string | null;
};

export type ChatComposerDraft = {
  id: string;
  conversationId: number;
  content: string;
};

export type ServiceModelCatalog = {
  connection_id: string;
  connection_name: string;
  revision: number;
  model_protocol?: ModelProtocol;
  models: string[];
  entries?: ModelCatalogEntry[];
  busy: boolean;
  error: string;
  source?: "cache" | "live";
  savedOnly?: string[];
  discoveredAt?: string;
};

/** 下轮引用的定位信息，由后端重新确认访问范围及正文。 */
export type ContextReference = {
  kind: "web" | "document" | "turn";
  conversation_id: number;
  message_id: number;
  source_id: string;
};

/** 按当前选择组装历史，对比压缩效果并返回可编辑的摘要草稿。 */
export type ContextPreview = {
  before_chars: number;
  after_chars: number;
  changes: { message_id: number; role: "user" | "assistant"; before: string; after: string }[];
  summary: string;
  estimated_tokens?: number;
  context_limit?: number | null;
  items?: { kind: "history" | "memory" | "attachment" | "reference" | "summary"; label: string; included: boolean; reason: string }[];
  suggestions?: { kind: "topic" | "conflict"; reason: string; turn_ids: number[]; memory_ids: number[] }[];
  warnings?: string[];
};

/** 服务端分别限制每类上下文排除列表的长度。 */
export const contextExcludeLimit = 500;

/** 按会话管理发送给本地内核的历史和记忆偏好。 */
export type ChatContextOptions = {
  /** 已合并进排除列表，服务端接收本轮后从偏好中移除。 */
  once?: { turn_ids: number[]; memory_ids: number[] };
  auto_compact?: boolean;
  retry_compact?: boolean;
  history_until?: number | null;
  snapshot_summary?: string;
  references?: ContextReference[];
  pause_memory: boolean;
  compact: boolean;
  pinned_turns?: number[];
  excluded_memories?: number[];
  excluded_turns: number[];
  excluded_attachments: string[];
};

export type ChatWorkspaceProps = ResultServices & {
  readingScope?: string;
  /** 仅在本地有草稿引用时，按会话重新校验附件。 */
  onListDraftAttachments?: (id: number, signal: AbortSignal) => Promise<ChatAttachment[]>;
  revisions?: import("./AnswerVersions").RevisionActions;
  libraryReferences?: { id: number; title: string }[];
  loadReference?: (id: number) => Promise<string>;
  otherConversations?: { id: number; title: string }[];
  contextOptions?: ChatContextOptions;
  onContextChange?: (options: ChatContextOptions) => void;
  contextPreferences?: ReturnType<typeof import("./useContextPreferences").useContextPreferences>;
  onRetryCompact?: (question: ChatMessage, assistantId: number) => Promise<void>;
  onEditMemory?: (id: number, summary: string) => Promise<void>;
  onDeleteMemory?: (id: number) => Promise<void>;
  onPreviewContext?: (options: ChatContextOptions, content: string, attachments: string[], vision?: string[], signal?: AbortSignal) => Promise<ContextPreview>;
  onStartFromSummary?: (draft: string) => Promise<boolean>;
  onLoadMemory?: () => Promise<import("../../types").MemoryOverview>;
  /** 渲染共享工作区工具，可指定打开包含当前对话操作的搜索面板。 */
  renderWorkspaceActions?: (openSearch?: () => void) => ReactNode;
  imageProposals?: ChatImageProposalServices;
  documentReviewService?: import("./document-review-service").DocumentReviewService;
  selectedSkillId?: string | null;
  onSelectSkill?: (id: string | null) => void;
  voiceInput?: import("./voiceInput").VoiceInputService;
  conversationTitle?: string;
  currentModelName?: string;
  modelProfiles?: Array<{ id: string; model_name: string; connection_name: string; connection_id?: string; capabilities?: Record<string, unknown> | null; supported_purposes?: import("../../types").ModelProfile["supported_purposes"] }>;
  modelSettings?: ComposerModelSettings;
  serviceModels?: ServiceModelCatalog;
  additionalServiceModels?: ServiceModelCatalog[];
  onDiscoverServiceModels?: (refresh?: boolean, connectionId?: string) => Promise<void>;
  onServiceModelChange?: (modelName: string, connectionId?: string) => Promise<void>;
  selectedModelProfileId?: string | null;
  defaultModelName?: string;
  recentModels?: readonly import("./recent-models").RecentModel[];
  modelSelectionBusy?: boolean;
  modelSelectionFeedback?: { kind: "success" | "error"; text: string } | null;
  onDismissModelSelectionFeedback?: () => void;
  modelProfileUnavailable?: boolean;
  /** 当前存在可用于图片输入的视觉模型时，图片请求会自动切换到该模型。 */
  visionModelName?: string | null;
  /** true 表示当前没有可用的图片处理路径，发送图片前应阻止请求。 */
  visionInputUnavailable?: boolean;
  /** false 表示没有任何可用模型连接，输入框会提示去设置。 */
  modelConfigured?: boolean;
  onModelProfileChange?: (profileId: string | null) => Promise<void>;
  modelChecking?: boolean;
  modelUnavailable?: string | null;
  sendError?: string | null;
  onOpenModelSettings?: () => void;
  messages: ChatMessage[];
  hiddenMessageCount: number;
  chatBusy: boolean;
  currentConversationId: number | null;
  webSearchEnabled?: boolean;
  webSearchAvailable?: boolean;
  webSearchOptions?: WebSearchOptions;
  onWebSearchChange?: (enabled: boolean) => void;
  libraryAttachments?: { conversationId: number; attachments: ChatAttachment[] } | null;
  onLibraryAttachmentsConsumed?: () => void;
  composerDraft?: ChatComposerDraft | null;
  draftFiles?: File[];
  onDraftFilesChange?: (conversationId: number, files: File[]) => void;
  composerDrafts?: Map<number, string>;
  draftConversationIds?: ReadonlySet<number>;
  onComposerDraftConsumed?: () => void;
  conversations: Conversation[];
  conversationRunStatuses?: Record<number, "running" | "unread">;
  conversationBusy: boolean;
  waitingForUser: boolean;
  latestAgent?: AgentRunResult;
  taskCancelBusy: boolean;
  retryDraft: ChatRetryDraft | null;
  chatEndRef: RefObject<HTMLDivElement | null>;
  chatInputRef: RefObject<HTMLTextAreaElement | null>;
  onLoadMore: () => void;
  onLoadAllHistory?: () => Promise<unknown> | void;
  onSelectConversation: (conversationId: number, targetMessageId?: number | null) => void;
  onPrefetchConversation?: (conversationId: number) => void;
  revealMessageId?: number | null;
  onRevealedMessage?: () => void;
  onCreateConversation: () => void;
  onEnsurePresentationConversation?: () => Promise<number>;
  onRenameConversation: (conversation: Conversation) => void;
  onArchiveConversation: (conversation: Conversation) => void;
  onRemoveConversation: (conversation: Conversation) => void;
  attachmentBusy: boolean;
  attachmentConfig: AttachmentConfig | null;
  onUploadAttachment: (file: File, signal?: AbortSignal, onParsing?: () => void) => Promise<ChatAttachment>;
  onEditGeneratedImage?: import("./ImageEditor").EditGeneratedImage;
  onLoadAttachment?: (attachment: ChatAttachment, signal?: AbortSignal) => Promise<{ file: Blob; parsedText?: string }>;
  onLoadAttachmentThumbnail?: (attachment: ChatAttachment, signal?: AbortSignal) => Promise<Blob>;
  /** 下载智能体写入对话文件工作区的文件，path 为工作区内的相对路径。 */
  onLoadWorkspaceFile?: (conversationId: number, path: string) => Promise<Blob>;
  /** 读取助手消息所绑定运行的诊断记录，只含步骤状态、耗时、错误码、检索词和来源域名。 */
  onLoadRunDiagnostics?: (messageId: number) => Promise<unknown>;
  onSaveAttachmentToFiles?: (attachment: ChatAttachment) => Promise<void>;
  onRemoveAttachment: (attachmentId: string) => Promise<void>;
  onAttachmentInvalid: (message: string) => void;
  onSuggestedAction: () => void;
  onCancelTask: () => void;
  onSend: (content: string, attachmentIds?: string[], visionAttachmentIds?: string[], webSearch?: boolean, webSearchTopic?: WebSearchTopic, webSearchSourcePreference?: WebSearchSourcePreference, webSearchOptions?: WebSearchOptions) => Promise<void | boolean>;
  onRetry?: (draft: ChatRetryDraft) => Promise<void | boolean>;
  onStop: () => Promise<void>;
  onEdit: (userMessageId: number, content: string) => Promise<void>;
  onRegenerate: (userMessageId: number) => Promise<void>;
  onDeleteTurn?: (userMessageId: number) => Promise<void>;
  onExportConversation?: () => void;
  onSearchConversations?: (query: string) => Promise<Conversation[] | null>;
  projects?: Array<{ id: string; name: string; status: "active" | "archived" }>;
  onOpenProjects?: (id?: string, startChat?: boolean) => void;
  pinnedConversationIds?: number[];
  onTogglePinConversation?: (conversation: Conversation) => void;
  conversationFolders?: Array<{ id: string; name: string }>;
  conversationFolderAssignments?: Record<number, string>;
  onCreateConversationFolder?: (name: string) => void;
  onRenameConversationFolder?: (folderId: string, name: string) => void;
  onRemoveConversationFolder?: (folderId: string) => void;
  onAssignConversationFolder?: (conversation: Conversation, folderId: string | null) => void;
  onPersistComposerDrafts?: () => void;
  sessionContext?: ChatSessionContext;
  onOpenLibrary?: () => void;
  density?: "page" | "dock";
  focused?: boolean;
  /** 工作区是否可见；隐藏时暂停轮询等后台活动。 */
  visible?: boolean;
  /** 从工作台发起时，输入框沿用首页布局并始终停靠底部。 */
  creationComposer?: boolean;
};

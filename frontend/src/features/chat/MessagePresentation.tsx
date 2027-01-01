import { WorkbenchContext, documentItem } from "./workbench";
import { AnswerVersions, RevisionContext } from "./AnswerVersions";
import "./run-process.css";
import "./research-sources.css";
import "./web-research.css";
import { WebAnswerLinks, citedWebLinks } from "./WebAnswerLinks";
import { webSourceLabel } from "./webSourceLabel";
import { canonicalCitationUrl, MarkdownContent, SourceFavicon, sourceDomain, sourcePreview, type WebSource } from "./ChatMarkdown";
export type { WebSource } from "./ChatMarkdown";
import type { AgentRunResult, ChatAttachment, ChatClarification, ChatImageProposalServices, ChatMessage, ChatSessionContext } from "./types";
import type { LocalEvidence } from "./local-evidence";
import { ImageProposal } from "./ImageProposal";
import { createContext, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type SyntheticEvent } from "react";
import { Trace, TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon, TraceLine, TraceTitle } from "../../components/ui/Trace";
import { searchMetadataFromAgent, type SearchMetadata } from "./searchMetadata";
import { webSearchTopicLabels } from "./webSearchOptions";
import { AttachmentReadings, ConversationFiles } from "./AttachmentReadings";
import { AttachmentPreviewContext } from "./AttachmentPreviewDialog";
import { ResultActionsContext } from "./result-types";
import { AttachmentThumbnailContext, HistoryAttachment } from "./HistoryAttachment";
import { WorkspaceFiles } from "./WorkspaceFiles";
import { GeneratedImage, GeneratedImageActions, ProposalGalleryContext } from "./GeneratedImage";
import { ImageGenerationProgress } from "./ImageGenerationProgress";
import { copyMessageText, MessageCopyInProgressError } from "./messageCopy";
import { formatRichBlocksForCopy } from "./rich-copy";
import { downloadText } from "./result-files";
import { SelectionQuoteToolbar, type SelectionAnchorRect } from "./SelectionQuoteToolbar";
import { Popover, PopoverContent } from "../../components/ui/Popover";
import { ActionBarPrimitive, ComposerPrimitive, MessagePrimitive, type AppendMessage, type ThreadPrimitive } from "@assistant-ui/react";
import { ArrowUp, BookOpen, Check, CheckCircle2, ChevronRight, Circle, CircleAlert, CircleDot, CircleHelp, Copy, FolderPlus, Image as ImageIcon, ListChecks, Minus, Pencil, RefreshCw, Search, ShieldCheck, Sparkles, Trash2, X, PanelRightOpen } from "lucide-react";
import { AnswerFollowUps, FollowUpContext } from "../../components/ChatWorkspaceChoices";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "../../components/ui/Dialog";
import { readStorageItem, writeStorageItem } from "../../storage";
import { BookMarked, List, SlidersHorizontal, Star } from "lucide-react";
import "./chat-reading.css";
import "./approval-card.css";

import { useAssistantMessage } from "./assistantStream";
import { useFirstTextFrame } from "./first-text-timing";

function resultOnlyContent(content: string, hasThoughtSummary: boolean): string {
  if (!hasThoughtSummary) return content;
  const answerMarker = content.indexOf("可以。");
  if (/^(?:我先|我会先|我将先)/.test(content) && answerMarker > 0 && answerMarker < 220) {
    return content.slice(answerMarker).trim();
  }
  const withoutProcessLead = content.replace(
    /^(?:我先|我会先|我将先)(?:读取|检查|确认|分析|检索|查看|整理|调用)[^。！？]*[。！？]\s*/,
    ""
  ).trim();
  return withoutProcessLead || content;
}

export function textFromAppendMessage(message: AppendMessage): string {
  return message.content
    .filter((part): part is Extract<(typeof message.content)[number], { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function isUncertainWrite(run?: AgentRunResult) {
  return run?.status === "failed" && run.error?.code === "tool_execution_uncertain";
}

function uncertainWriteAnswer(run: AgentRunResult, content: string): string {
  // Archived turns from before the recovery guidance ended with a generic retry suggestion.
  const legacyError = "上次本地写工具执行被中断，结果状态不确定，系统不会自动重放";
  const answer = content.trim();
  if (answer && answer !== legacyError && answer !== `${legacyError}。本次执行已终止，请处理后重新提问。`) return content;
  const error = run.error?.message.trim();
  if (error && error !== legacyError) return error;
  const knowledgeWrite = run.events.some(event => event.status === "blocked" && event.tool_name === "propose_library_knowledge");
  const destination = knowledgeWrite ? "知识库中的待确认和已确认知识" : "本次操作的目标位置";
  return `上次写入中断，结果尚未确认。为避免重复写入，系统已停止自动执行。请先检查${destination}。如果已经写入，无需再次提交；只有确认缺失时，才单独提交缺失的内容。`;
}

/** 从工具事件的确认数据读取卡片原文，缺少问题时返回空字符串。 */
export function clarificationQuestion(raw: unknown): string {
  return raw && typeof raw === "object" && "question" in raw && typeof raw.question === "string"
    ? raw.question.trim() : "";
}

function RunErrorNote({ run, content }: { run?: AgentRunResult; content: string }) {
  if (!run) return null;
  const failed = run.status === "failed";
  if (!failed || isUncertainWrite(run)) return null;
  const errorMessage = run.error?.message?.trim();
  const errorAlreadyShown = errorMessage && content.replace(/\s+/g, " ").includes(errorMessage.replace(/\s+/g, " "));
  if (!errorMessage || errorAlreadyShown) return null;
  if (run.error?.code === "citation_validation_failed") {
    if (content.includes("来源引用校验未完成")) return null;
    return <p className="run-process-error">回答草稿已保留，引用尚未核验。展开执行节点可查看原因。</p>;
  }
  return <p className="run-process-error">{errorMessage}</p>;
}

/** 按检索顺序返回有效来源，同一链接后续读取到原文时保留首次编号。 */
export function webSourcesFromAgent(agent?: AgentRunResult): WebSource[] {
  const sources = agent?.events
    .filter((event) => ["search_public_web", "research_company"].includes(event.tool_name))
    .flatMap((event) => Array.isArray(event.data?.sources) ? event.data.sources : [])
    .filter((item): item is WebSource => {
      if (!item || typeof item !== "object") return false;
      const candidate = item as Partial<WebSource>;
      return typeof candidate.title === "string"
        && typeof candidate.url === "string"
        && /^https?:\/\//.test(candidate.url) && URL.canParse(candidate.url);
    }) ?? [];
  const unique = new Map<string, WebSource>();
  for (const source of sources) {
    const key = canonicalCitationUrl(source.url) + new URL(source.url).hash;
    const previous = unique.get(key);
    if (!previous || (!previous.evidence_excerpt && source.evidence_excerpt)) unique.set(key, source);
  }
  return [...unique.values()];
}

type ResearchPanelActions = {
  openDetails: (agent: AgentRunResult | undefined, sources: WebSource[], selectedSource?: number) => void;
};

export const ResearchPanelActionsContext = createContext<ResearchPanelActions | null>(null);
/** 每个账号和会话使用独立的本地阅读位置及收藏记录。 */
export const ReadingScope = createContext("local");
/** 引用选区，按需附加用户选择的编辑指令。 */
export const QuoteSelectionContext = createContext<((quote: string, action?: string) => void) | null>(null);
export const DeleteTurnContext = createContext<((userMessageId: number) => Promise<void>) | null>(null);
/** 按助手消息 ID 读取运行诊断记录，未提供时执行过程面板不显示导出入口。 */
export const RunDiagnosticsContext = createContext<((messageId: number) => Promise<unknown>) | null>(null);

/** 渲染历史消息的行内编辑框，使用当前消息的编辑会话处理取消与发送。 */
export function EditMessageComposer() {
  return (
    <MessagePrimitive.Root className="message user message-editing">
      <ComposerPrimitive.Root className="message-edit-composer">
        <ComposerPrimitive.Input rows={3} maxLength={200_000} aria-label="编辑消息" autoFocus />
        <ComposerPrimitive.Cancel aria-label="取消"><X size={17} aria-hidden="true" /></ComposerPrimitive.Cancel>
        <ComposerPrimitive.Send className="message-edit-send" aria-label="保存并重新生成"><ArrowUp size={17} aria-hidden="true" /></ComposerPrimitive.Send>
      </ComposerPrimitive.Root>
    </MessagePrimitive.Root>
  );
}

const GENERIC_TASK_MESSAGE = /^(?:正在执行(?:\s+\S+)?|running|in progress)$/i;

const TOOL_ACTIVITY_LABELS: Record<string, string> = {
  search_public_web: "正在检索公开资料",
  web_evidence_check: "正在核对检索证据",
  task_evidence_check: "正在核对任务结果",
  image_generation: "正在生成图片",
  image_review: "正在检查图片",
  get_library_context: "正在读取知识库",
  search_library: "正在检索资料",
  propose_library_knowledge: "正在添加待确认知识",
  agent_thinking: "正在思考",
  agent_planner: "正在规划步骤",
  model_provider: "正在生成回答",
  completion_validator: "正在补齐必要步骤",
  citation_validator: "正在核对引用",
  agent_loop_guard: "正在纠正重复步骤",
  agent_finalizer: "正在整理已有信息",
  agent_delivery_review: "正在核对回复与来源",
  agent_run_state: "正在同步任务状态",
  ask_user: "需要你确认",
  agent_tool: "正在执行任务"
};

function truncateTask(text: string, max = 36): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized;
}

function isGenericTaskMessage(message: string, toolName: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return true;
  if (GENERIC_TASK_MESSAGE.test(trimmed)) return true;
  return trimmed === toolName || trimmed === `正在执行 ${toolName}`;
}

type PlanStep = NonNullable<AgentRunResult["plan"]>["steps"][number];
type TaskStep = Omit<PlanStep, "id" | "risk" | "status"> & { id?: string; status: string };

function stepIndexForEvent(steps: TaskStep[], event: AgentRunResult["events"][number], stepId = event.data?.step_id): number {
  return stepId ? steps.findIndex((step) => step.id === stepId)
    : steps.findIndex((step) => step.tool_name === event.tool_name);
}

function eventPlanSteps(event: AgentRunResult["events"][number]): TaskStep[] | undefined {
  const plan = event.data?.plan;
  if (!plan || typeof plan !== "object" || !("steps" in plan) || !Array.isArray(plan.steps)) return;
  return plan.steps.flatMap((step) => {
    if (!step || typeof step !== "object") return [];
    const record = step as Record<string, unknown>;
    if (typeof record.title !== "string" || typeof record.tool_name !== "string") return [];
    return [{
      id: typeof record.id === "string" ? record.id : undefined,
      title: record.title,
      tool_name: record.tool_name,
      status: typeof record.status === "string" ? record.status : "unknown",
      expected_result: typeof record.expected_result === "string" ? record.expected_result : undefined,
      depends_on: Array.isArray(record.depends_on) ? record.depends_on.filter((id): id is string => typeof id === "string") : undefined
    }];
  });
}

function planStepsFromAgent(agent: AgentRunResult | undefined, streaming: boolean): TaskStep[] {
  if (!agent) return [];
  if (!streaming && agent.plan) return agent.plan.steps;
  const planner = [...agent.events].reverse().find((event) => event.tool_name === "agent_planner" && event.status === "done" && event.data?.plan != null);
  const steps = (planner && eventPlanSteps(planner)) ?? agent.plan?.steps ?? [];
  if (!streaming || !steps.length) return steps;

  // 重规划前的调用属于旧计划。同一次调用的状态更新共用已知的步骤 ID。
  const planEvents = planner ? agent.events.slice(agent.events.indexOf(planner) + 1) : agent.events;
  const stepIds = new Map<string, string>();
  const liveStatuses = new Map<number, string>();
  for (const event of planEvents) {
    if (event.data?.step_id) stepIds.set(event.tool_call_id, event.data.step_id);
  }
  for (const event of planEvents) {
    // 证据检查可以引用步骤，但不会改变该步骤的执行状态。
    if (EVIDENCE_CHECK_TOOLS.includes(event.tool_name)) continue;
    const status = event.status === "waiting_approval" ? "blocked" : event.status;
    if (!["running", "done", "failed", "blocked"].includes(status)) continue;
    const index = stepIndexForEvent(steps, event, stepIds.get(event.tool_call_id));
    if (index >= 0) liveStatuses.set(index, status);
  }
  return steps.map((step, index) => {
    const status = liveStatuses.get(index);
    return status ? { ...step, status } : step;
  });
}

function eventArguments(event: AgentRunResult["events"][number]): Record<string, unknown> {
  const data = event.data;
  if (!data || typeof data !== "object") return {};
  const nested = data.arguments;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    return nested as Record<string, unknown>;
  }
  return data;
}

function hostnameFromUnknown(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const parsed = new URL(value.includes("://") ? value : `https://${value}`);
    return parsed.hostname.replace(/^www\./i, "");
  } catch {
    return value.replace(/^https?:\/\//i, "").split("/")[0]?.replace(/^www\./i, "") || "";
  }
}

function workLineFromEvent(
  event: AgentRunResult["events"][number],
  steps: TaskStep[]
): string {
  if (event.tool_name === "agent_thinking") return "";
  if (!isGenericTaskMessage(event.message, event.tool_name)) {
    return event.message.trim();
  }
  if (EVIDENCE_CHECK_TOOLS.includes(event.tool_name)) return TOOL_ACTIVITY_LABELS[event.tool_name];
  const args = eventArguments(event);
  const company = typeof args.company_name === "string" ? args.company_name.trim() : "";
  const query = typeof args.query === "string" ? args.query.trim() : "";
  const host = hostnameFromUnknown(args.url || args.official_website);
  if (company) return `正在检索：${company}`;
  if (query) return `正在检索：${query}`;
  if (host) return `正在阅读 ${host}`;
  const step = steps[stepIndexForEvent(steps, event)];
  if (step?.title.trim()) {
    if (event.status === "running") return `正在进行：${step.title.trim()}`;
    if (event.status === "done") return `已完成：${step.title.trim()}`;
    if (event.status === "failed") return `失败：${step.title.trim()}`;
    return step.title.trim();
  }
  return TOOL_ACTIVITY_LABELS[event.tool_name] || "";
}

function latestEvents(agent?: AgentRunResult) {
  const merged = new Map<string, AgentRunResult["events"][number]>();
  for (const event of agent?.events ?? []) {
    // Older saved runs used a new call ID for each citation repair round.
    const key = event.tool_name === "citation_validator" ? "citation-validator" : event.tool_call_id;
    const previous = merged.get(key);
    const validationReason = event.tool_name === "citation_validator" && previous?.status === "running"
      ? previous.data?.validation_reason ?? previous.message.replace(/，正在自动修正$/, "") : undefined;
    merged.set(key, { ...previous, ...event, tool_call_id: previous?.tool_call_id ?? event.tool_call_id,
      data: { ...previous?.data, ...(validationReason ? { validation_reason: validationReason } : {}), ...event.data } });
  }
  return [...merged.values()];
}

/** 根据运行记录返回当前活动及短说明。运行中缺少活动时返回空对象，历史记录使用固定标题。 */
export function thinkingHeaderCopy(agent: AgentRunResult | undefined, streaming: boolean): { title?: string; currentTask?: string } {
  if (!streaming) return { title: "思考过程" };

  const events = latestEvents(agent);
  const steps = planStepsFromAgent(agent, streaming);
  const runningEvent = [...events].reverse().find((event) => event.status === "running");
  const runningStep = runningEvent ? steps[stepIndexForEvent(steps, runningEvent)]
    : [...steps].reverse().find((step) => step.status === "running");
  const currentTool = runningEvent?.tool_name || runningStep?.tool_name;
  if (!currentTool) return {};
  const title = TOOL_ACTIVITY_LABELS[currentTool] ?? "正在执行任务";

  const eventForTask = runningEvent && runningEvent.tool_name !== "agent_thinking" ? runningEvent : undefined;
  const liveWork = eventForTask ? workLineFromEvent(eventForTask, steps) : "";
  const usefulEventMessage = liveWork && liveWork !== title ? truncateTask(liveWork) : "";
  const stepTitle = (runningStep?.title || "").trim();
  const currentTask = [usefulEventMessage, stepTitle].find((value) => value && value !== title);
  return currentTask ? { title, currentTask } : { title };
}

const COMPLETED_ACTIVITY_LABELS: Record<string, string> = {
  image_generation: "已生成图片",
  image_review: "已检查图片",
  search_public_web: "已检索公开资料", web_evidence_check: "已核对检索证据", task_evidence_check: "已核对任务证据",
  get_library_context: "已读取知识库",
  search_library: "已检索资料", propose_library_knowledge: "已提交待确认知识",
  agent_planner: "已规划步骤", model_provider: "已生成回答",
  completion_validator: "已核对执行步骤", citation_validator: "已核对引用",
  agent_loop_guard: "已处理重复请求", agent_finalizer: "已整理已有信息", agent_run_state: "已同步任务状态",
  ask_user: "等待你的确认", agent_tool: "已执行工具"
};

const EVIDENCE_CHECK_TOOLS = ["web_evidence_check", "task_evidence_check"];
const TASK_EVIDENCE_DECISIONS = new Map([
  ["continue", "继续执行以补齐证据"],
  ["replan", "根据证据调整计划"],
  ["deliver", "证据已覆盖目标，准备交付"],
  ["partial", "证据不足，准备交付部分结果"]
]);

function runPhase(event: AgentRunResult["events"][number]) {
  if (event.tool_name === "agent_thinking" && typeof event.data?.route === "string") return "分析任务";
  if (event.data?.stage === "classify" && event.tool_name === "agent_run_state") return "分析任务";
  if (event.tool_name === "agent_planner" || (event.tool_name === "agent_run_state" && event.data?.stage === "plan")) return "规划步骤";
  if (EVIDENCE_CHECK_TOOLS.includes(event.tool_name) || ["agent_finalizer", "agent_delivery_review", "delivery_validator", "citation_validator", "image_review"].includes(event.tool_name)) return "核对与交付";
  return "执行任务";
}

function searchProgress(text: string, event: AgentRunResult["events"][number], total?: number) {
  const query = eventArguments(event).query ?? event.data?.query;
  const count = total ?? event.data?.source_count ?? (Array.isArray(event.data?.sources) ? event.data.sources.length : undefined);
  const keyword = typeof query === "string" && !text.includes(query.trim()) ? query.trim() : "";
  // 兼容已在结果消息中写明数量的公开资料和公司检索记录。
  const quantity = typeof count === "number" && !text.includes(`${count} 个来源`) && !text.includes(`${count} 条公开`)
    ? `${count} 个来源` : "";
  return [text, keyword, quantity].filter(Boolean).join(" · ");
}

function processEntries(agent: AgentRunResult | undefined, streaming: boolean, steps: TaskStep[]) {
  const events = latestEvents(agent);
  return events.flatMap((event) => {
    // Surface verifiable actions and results, not the provider's raw reasoning.
    if (event.tool_name === "agent_thinking" && typeof event.data?.route !== "string") return [];
    if (event.tool_name === "agent_run_state" && !["classify", "plan", "execute"].includes(String(event.data?.stage))) return [];
    if (event.tool_name === "agent_planner" && event.data?.evidence_replan !== true
        && events.some(item => item.tool_name === "agent_run_state" && item.data?.stage === "plan")) return [];
    const isRunning = streaming && event.status === "running";
    const neutral = (TOOL_ACTIVITY_LABELS[event.tool_name] || "执行任务").replace(/^正在/, "");
    let text = isGenericTaskMessage(event.message, event.tool_name)
      ? isRunning ? workLineFromEvent(event, steps)
        : event.status === "done" ? COMPLETED_ACTIVITY_LABELS[event.tool_name] || neutral : neutral
      : event.message.trim();
    if (!streaming && event.status === "running") text = text.replace(/^正在/, "");
    if (event.tool_name === "agent_planner" && event.status === "done" && event.data?.evidence_replan !== true) {
      const count = eventPlanSteps(event)?.length;
      text = count ? `已规划 ${count} 个步骤` : "已规划步骤";
    }
    if (event.tool_name === "task_evidence_check" && event.status === "done" && typeof event.data?.decision === "string") {
      text = TASK_EVIDENCE_DECISIONS.get(event.data.decision) ?? text;
    }
    if (event.tool_name === "agent_delivery_review") {
      text = event.status === "done" ? "回复已核对"
        : event.status === "failed" ? event.message : isRunning ? TOOL_ACTIVITY_LABELS.agent_delivery_review : "回复核对未完成";
    }
    if (event.tool_name === "citation_validator") {
      text = event.status === "failed" ? "核对引用未通过" : event.status === "done" ? "已核对引用" : isRunning ? "正在核对引用" : "核对引用未完成";
    }
    return text ? [{ id: event.tool_call_id, text, status: event.status, tool: event.tool_name, event }] : [];
  });
}

function isImagePending(agent: AgentRunResult | undefined, streaming: boolean, stopping: boolean) {
  return streaming && !stopping && !agent?.assets?.length
    && latestEvents(agent).some((event) => event.tool_name === "image_generation" && event.status === "running");
}

const taskStatusLabels: Record<string, string> = {
  pending: "待执行", running: "进行中", done: "已完成", failed: "失败", blocked: "受阻"
};

const traceToolIcons = new Map([
  ["search_public_web", Search], ["search_library", BookOpen], ["get_library_context", BookOpen],
  ["agent_planner", ListChecks], ["image_generation", ImageIcon], ["ask_user", CircleHelp],
  ["web_evidence_check", ShieldCheck], ["task_evidence_check", ShieldCheck],
  ["citation_validator", ShieldCheck], ["agent_delivery_review", ShieldCheck], ["delivery_validator", ShieldCheck]
]);

function RunTraceLine({ title, status, summary, elapsed, children, tool, smooth }: {
  title: string; smooth?: boolean; status: string; summary?: boolean; elapsed?: string; children?: ReactNode; tool?: string;
}) {
  const failed = status === "failed" || status === "blocked";
  const toolIcon = tool && traceToolIcons.get(tool);
  const Icon = failed || status === "partial" ? CircleAlert : status === "cancelled" ? Minus
    : toolIcon || (status === "running" ? (summary ? Sparkles : CircleDot) : status === "done" ? CheckCircle2 : Circle);
  const label = status === "unknown" ? "未完成" : status === "cancelled" ? "已停止" : taskStatusLabels[status];
  return <TraceLine status={failed ? "error" : status === "running" || status === "pending" ? status : undefined} role={summary ? "status" : undefined}>
    <TraceIcon><Icon size={16} strokeWidth={1.7} /></TraceIcon>
    {smooth ? <ActivityTitle title={title} /> : <TraceTitle key={summary ? title : undefined}>{title}</TraceTitle>}
    {elapsed && <TraceDescription>· 用时 {elapsed}</TraceDescription>}
    {!summary && label && !(failed && title.endsWith(label)) && <span className={failed ? undefined : "sr-only"}>{label}</span>}
    {children}
  </TraceLine>;
}

function ActivityTitle({ title }: { title: string }) {
  const [visible, setVisible] = useState(title);
  const changedAt = useRef(Date.now());
  // 以实际展示时间为起点，连续更新只替换待展示内容，避免不断推迟。
  useEffect(() => {
    if (visible === title) return;
    const delay = 500 - (Date.now() - changedAt.current);
    const show = () => {
      changedAt.current = Date.now();
      setVisible(title);
    };
    if (delay <= 0) return show();
    const timer = window.setTimeout(show, delay);
    return () => window.clearTimeout(timer);
  }, [title, visible]);
  return <TraceTitle key={visible}>{visible}</TraceTitle>;
}

const progressLabels = new Map([
  ["正在规划", "正在梳理你的需求"], ["正在规划步骤", "正在梳理你的需求"],
  ["正在核对检索证据", "正在核对资料来源"], ["正在检索公开资料", "正在查找相关资料"],
  ["正在核对任务结果", "正在检查结果"], ["正在核对草稿", "正在完善回答"],
  ["正在核对回复与来源", "正在确认引用是否准确"]
]);

const groupLabels = new Map([
  ["search_public_web", "搜索公开资料"], ["search_library", "检索资料库"], ["get_library_context", "读取资料"]
]);

type TraceEntry = ReturnType<typeof processEntries>[number];

function groupTrace(entries: TraceEntry[]) {
  const groups: TraceEntry[][] = [];
  for (const entry of entries) {
    const previous = groups.at(-1);
    // 保留失败和进行中的独立记录，避免把补查误标为成功。
    if (entry.status === "done" && groupLabels.has(entry.tool)
        && previous?.[0].tool === entry.tool && previous[0].status === "done") {
      previous.push(entry);
      continue;
    }
    groups.push([entry]);
  }
  return groups;
}

const TraceSites = memo(function TraceSites({ sources }: { sources: WebSource[] }) {
  const domains = [...new Set(sources.map(source => sourceDomain(source)))];
  return <span className="trace-sites" aria-hidden="true">{domains.slice(0, 3).map(domain =>
    <SourceFavicon key={domain} domain={domain} title={domain} />)}
    {domains.length > 3 && <small>+{domains.length - 3}</small>}
  </span>;
});

function TraceToggle({ expanded, sources }: { expanded: boolean; sources: WebSource[] }) {
  // 由工作区共用的 ChatActionHints 处理悬停、键盘焦点和 Escape。
  const preview = sources.slice(0, 3).map(source => `${source.title} · ${sourceDomain(source)}`);
  if (sources.length > 3) preview.push(`另有 ${sources.length - 3} 个来源`);
  return <TraceCollapsibleTrigger aria-label={`${expanded ? "收起" : "展开"}思考与执行过程`}
    title={!expanded && sources.length ? preview.join("\n") : undefined} />;
}

function TraceSources({ sources, agent }: { sources: WebSource[]; agent?: AgentRunResult }) {
  const panel = useContext(ResearchPanelActionsContext);
  return <TraceCollapsible className="trace-sources">
    <TraceCollapsibleTrigger aria-label={`预览 ${sources.length} 个来源`}>
      <TraceSites sources={sources} />
      预览 {sources.length} 个来源
    </TraceCollapsibleTrigger>
    <TraceCollapsibleContent>
      {sources.slice(0, panel ? 3 : sources.length).map((source, index) => {
        const preview = sourcePreview(source);
        const detail = <><strong>{source.title}</strong><small>{sourceDomain(source)}</small>
          {preview.text && <span>{preview.label} · <span>{preview.text}</span></span>}</>;
        return panel ? <button type="button" key={source.url} className="trace-preview"
          onClick={() => panel.openDetails(agent, sources, index)}>{detail}</button>
          : <a className="trace-preview" key={source.url} href={source.url} target="_blank" rel="noreferrer">{detail}</a>;
      })}
      {panel && sources.length > 3 && <button type="button" className="trace-more"
        onClick={() => panel.openDetails(agent, sources, 3)}>查看其余 {sources.length - 3} 个来源</button>}
    </TraceCollapsibleContent>
  </TraceCollapsible>;
}

function formatDuration(ms?: number | null) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return undefined;
  const seconds = Math.round(ms / 100) / 10;
  if (seconds < 60) return `${seconds} 秒`;
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const remaining = total % 60;
  return [hours && `${hours} 小时`, minutes && `${minutes} 分`, remaining && `${remaining} 秒`].filter(Boolean).join(" ");
}

/** 展示当前进度、来源核验结果和按顺序排列的公开执行记录。
 * @param props.agent 本轮任务的公开状态和事件。
 * @param props.streaming 是否仍在接收本轮输出。
 * @param props.stopping 是否正在停止本轮任务。
 * @param props.content 已接收的回答正文。
 * @returns 进度摘要和可展开的记录，没有可展示信息时返回 null。
 * @param props.sources 消息已有的去重来源，与侧栏使用相同的编号。
 * @param props.imageDeliveryPending 图片尚未交付时保留执行记录，暂不显示成功摘要。
 * @param props.imageDurationMs 独立图片任务的服务端耗时。null 表示回执没有耗时，undefined 表示使用智能体运行耗时。
 * @param props.messageId 已保存的助手消息 ID。运行结束且提供了诊断读取函数时，展开后可导出诊断记录。
 */
export const RunProcess = memo(function RunProcess({ agent, sources: suppliedSources, streaming, stopping = false, content = "", imageDeliveryPending = false, imageDurationMs, messageId }: {
  agent?: AgentRunResult;
  sources?: WebSource[];
  imageDeliveryPending?: boolean;
  imageDurationMs?: number | null;
  streaming: boolean;
  stopping?: boolean;
  content?: string;
  /** 已保存的助手消息 ID，提供时可导出本次运行的诊断记录。 */
  messageId?: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const loadDiagnostics = useContext(RunDiagnosticsContext);
  const [diagnosticsError, setDiagnosticsError] = useState("");

  // 流式正文更新时沿用同一份事件快照，避免按字重建计划和记录。
  const { steps, entries, latest, sources, searchCount, concurrent } = useMemo(() => {
    const steps = planStepsFromAgent(agent, streaming);
    const entries = processEntries(agent, streaming, steps);
    return { steps, entries, latest: [...entries].reverse(), sources: suppliedSources ?? webSourcesFromAgent(agent),
      concurrent: entries.filter(entry => entry.status === "running" && ["search_public_web", "search_library"].includes(entry.tool)).length,
      searchCount: entries.filter(entry => entry.tool === "search_public_web" && entry.status === "done").length };
  }, [agent?.events, agent?.plan, streaming, suppliedSources]);
  const liveEntry = latest.find(entry => entry.status === "running");
  // 来源核验按最近一次完成的复核更新。旧记录没有计数，不能用来源数或检索次数推算。
  const check = latest.find(entry => entry.tool === "web_evidence_check" && entry.status === "done")?.event.data;
  const verified = typeof check?.criteria_count === "number" && check.criteria_count > 0 && typeof check.supported_count === "number"
    ? `来源已核实 ${check.supported_count}/${check.criteria_count} 项` : "";
  const missing = verified && Array.isArray(check?.missing_criteria)
    ? check.missing_criteria.filter(item => typeof item === "string").join("、") : "";
  // 并发检索时标题和查询必须来自同一个调用，补查尚未开始时优先展示指定的目标。
  const searching = streaming && !stopping && liveEntry?.tool === "search_public_web";
  const target = searching ? liveEntry.event.data?.step_id
    : !liveEntry && (check?.decision === "search" || check?.decision === "replan") ? check.step_id : undefined;
  const currentStep = (target && steps.find(step => step.id === target))
    || steps.find(step => step.status === "running")
    || steps.find(step => step.status === "failed" || step.status === "blocked")
    || steps.find(step => step.status === "pending") || steps.at(-1);
  const currentPhase = liveEntry && runPhase(liveEntry.event);
  const isPlanning = currentPhase === "规划步骤";
  const isAnalyzing = currentPhase === "分析任务";
  const planStep = isAnalyzing || isPlanning ? undefined : currentStep;
  const stageTitle = liveEntry?.tool === "agent_run_state" && (isAnalyzing || isPlanning) ? liveEntry.text : "";
  const answering = content.trim() && (!liveEntry || liveEntry.event.data?.stage === "execute");
  const activeTitle = stopping ? "正在停止" : stageTitle ? stageTitle : isAnalyzing ? "正在分析" : isPlanning ? "正在规划"
    : answering ? "正在回答"
    : liveEntry?.tool === "ask_user" ? "等待确认" : planStep?.title || agent?.progress?.message
      || (liveEntry && !["agent_run_state", "model_provider", "agent_tool"].includes(liveEntry.tool) ? liveEntry.text : undefined)
      || (entries.length ? "正在处理" : "正在分析");
  const partial = agent?.error?.code === "task_evidence_incomplete"
    || (agent?.error?.code === "web_evidence_incomplete" && agent.stop_reason === "partial_result");
  const timeline = useMemo(() => entries.flatMap(entry => {
    if (steps.length && entry.tool === "agent_planner" && entry.status === "done"
        && !entry.event.data?.evidence_replan && entry.event.data?.plan) return [];
    // 部分交付已说明证据缺口，保留工具和终稿的具体错误，省去重复的契约核验提示。
    if (partial && check && entry.tool === "completion_validator" && entry.status === "failed"
        && Array.isArray(entry.event.data?.verification)
        && entry.event.data.verification.every(item => item.status === "satisfied" || item.criterion_id.startsWith("evidence:"))) return [];
    if (entry.event.data?.uncertain_previous_execution === true) return [{ ...entry, text: "已阻止重复写入" }];
    if (["agent_thinking", "model_provider", "agent_tool", "agent_loop_guard"].includes(entry.tool)
        || (entry.tool === "agent_run_state" && entry.event.data?.stage === "execute")) return [];
    return [entry];
  }), [entries, steps, partial, check]);
  const { byStep, remaining, hidden } = useMemo(() => {
    const byStep = new Map<string, TraceEntry[]>();
    const remaining: TraceEntry[] = [];
    if (!expanded) return { byStep, remaining, hidden: 0 };
    for (const step of steps) if (step.id) byStep.set(step.id, []);
    // 只收纳已完成的旧记录，异常、确认和正在执行的操作始终可见。
    const earlier = timeline.length > 6 ? timeline.slice(0, -3).filter(entry => entry.status === "done") : [];
    const omitted = new Set(showAll ? [] : earlier);
    for (const entry of timeline) {
      if (omitted.has(entry)) continue;
      const id = entry.event.data?.step_id;
      const bucket = id ? byStep.get(id) : undefined;
      (bucket ?? remaining).push(entry);
    }
    return { byStep, remaining, hidden: earlier.length };
  }, [expanded, steps, timeline, showAll]);
  if (streaming && !stopping && !agent?.assets?.length
      && entries.some(entry => entry.tool === "image_generation" && entry.status === "running")) return null;
  const completed = !streaming && !imageDeliveryPending && agent?.status === "done";
  const elapsed = completed ? formatDuration(imageDurationMs === undefined ? agent.duration_ms : imageDurationMs)
    : partial && !streaming ? formatDuration(agent?.duration_ms) : undefined;
  const terminalTitle = completed ? "已完成" : agent?.status === "cancelled" ? "已停止"
    : agent?.status === "waiting_user" ? "等待确认" : agent?.status === "failed"
      ? partial ? "部分结果" : isUncertainWrite(agent) ? "写入结果待核对"
        : entries.some(entry => entry.tool === "image_generation") && !agent.assets?.length ? "未生成图片"
          : agent.error?.code === "citation_validation_failed" ? "引用校验未通过" : "生成失败"
      : "";
  // 只有一个正在进行的内部阶段时，摘要已经展示全部信息。
  const onlyStage = streaming && !stopping && stageTitle && timeline.length === 1 && timeline[0] === liveEntry;
  const hasDetails = steps.length > 0 || (timeline.length > 0 && !onlyStage);
  // 没有可展开记录的纯文字回答从首段起占用原等待位置，保留读屏播报。
  const plainAnswer = !hasDetails && !sources.length && !agent?.assets?.length && imageDurationMs === undefined
    && !imageDeliveryPending && !stopping && !agent?.error && content.trim().length > 0;
  if (plainAnswer && completed) return null;
  const announceOnly = plainAnswer && streaming && answering;
  if (!streaming && !hasDetails && !terminalTitle) {
    // 预留成功摘要的高度，预览就绪时图片无需移动。
    return imageDeliveryPending && agent?.status === "done"
      ? <div className="run-process run-trace" aria-hidden="true"><div className="run-trace-summary" /></div>
      : null;
  }

  const stats = [(completed || partial) && searchCount > 1 && `${searchCount} 次搜索`,
    (completed || partial) && sources.length && `${sources.length} 个来源`].filter(Boolean).join(" · ");
  const summarizing = liveEntry?.event.data?.streaming_answer && liveEntry.event.data.source_count;
  const checking = currentPhase === "核对与交付" && (verified || (liveEntry
    && ["task_evidence_check", "agent_delivery_review"].includes(liveEntry.tool)
    && !isGenericTaskMessage(liveEntry.event.message, liveEntry.tool)));
  const activityTitle = searching ? searchProgress(planStep?.title || progressLabels.get(liveEntry.text) || liveEntry.text, liveEntry.event, sources.length || undefined)
    : streaming ? (liveEntry && !stopping && (checking || summarizing) ? liveEntry.text : activeTitle)
    : terminalTitle || "思考与执行过程";
  const parallel = streaming && !stopping && concurrent > 1 && (searching || liveEntry?.tool === "search_library");
  const title = parallel ? `正在同时检索 ${concurrent} 项资料 · ${activityTitle}` : progressLabels.get(activityTitle) ?? activityTitle;
  const smooth = streaming && !expanded && !stopping && !answering && !parallel && !!liveEntry
    && !stageTitle && liveEntry.tool !== "ask_user" && !agent?.error
    && !["failed", "blocked", "waiting_approval"].includes(entries.at(-1)?.status ?? "");
  const status = streaming ? "running"
    : partial ? "partial" : !completed && agent?.status === "done" ? "unknown" : agent?.status ?? "unknown";
  const compactSteps = !expanded && steps.length > 1 && (partial || (streaming && !stopping && !answering));
  const doneSteps = steps.filter(step => step.status === "done").length;
  const meter = steps.length > 0 && <small className={expanded || compactSteps ? "step-meter" : "sr-only"}>
    {compactSteps ? `已完成 ${doneSteps} / ${steps.length} 步` : `步骤 ${doneSteps} / ${steps.length}`}
  </small>;
  return <section className={announceOnly ? "sr-only" : "run-process run-trace"} aria-label="思考与执行过程">
    <Trace>
      <TraceCollapsible open={expanded} onOpenChange={setExpanded}>
        <div className="run-trace-summary">
          <RunTraceLine title={title} status={status} elapsed={elapsed} summary smooth={smooth}>
            {stats && <span className={expanded ? "trace-stats" : "sr-only"}> · {stats}</span>}
            {!streaming && terminalTitle === "生成失败" && agent?.error?.retryable && <TraceDescription> · 可重试</TraceDescription>}
            {verified && <span className={expanded || (partial && missing) ? "web-evidence-progress" : "sr-only"}>
              {!compactSteps && meter}
              <span>{verified}</span>
              {missing && <span>待核实：{missing}</span>}
            </span>}
          </RunTraceLine>
          {streaming && !announceOnly && <LiveDuration startedAt={agent?.started_at}
            searchStartedAt={searching ? liveEntry.event.started_at : undefined} activity={stopping || liveEntry?.tool === "ask_user" ? null
            : `${agent?.events.length ?? 0}:${liveEntry?.id}:${title}:${content.length}`} />}
          {!expanded && sources.length > 0 && <TraceSites sources={sources} />}
          {(!verified || compactSteps) && meter}
          {hasDetails && <TraceToggle expanded={expanded} sources={sources} />}
        </div>
        {hasDetails && <TraceCollapsibleContent>
          {hidden > 0 && <button type="button" className="trace-history" aria-expanded={showAll}
            onClick={() => setShowAll(!showAll)}>{showAll ? "收起早期记录" : `查看之前的 ${hidden} 条记录`}</button>}
          {steps.length > 0 && <ol className="run-trace-plan" aria-label="任务步骤">{steps.map((step, index) => {
            const stepStatus = step.status === "running" && (!streaming || stopping) ? "unknown" : step.status;
            return <li key={step.id || index} aria-current={stepStatus === "running" && step === currentStep ? "step" : undefined}>
              <RunTraceLine title={step.title} status={stepStatus} />
              {step.id && renderRecords(byStep.get(step.id), `${step.title}的记录`, step.title)}
            </li>;
          })}</ol>}
          {renderRecords(remaining, "任务过程")}
          {sources.length > 0 && <TraceSources sources={sources} agent={agent} />}
          {!streaming && loadDiagnostics && messageId && <button type="button" className="trace-history"
            title="下载本次运行的步骤、耗时和错误码，不含回答正文和网页内容"
            onClick={() => {
              setDiagnosticsError("");
              loadDiagnostics(messageId).then(
                data => downloadText(JSON.stringify(data, null, 2), `run-diagnostics-${messageId}.json`, "application/json"),
                () => setDiagnosticsError("诊断记录导出失败"),
              );
            }}>导出诊断</button>}
          {diagnosticsError && <span role="alert">{diagnosticsError}</span>}
        </TraceCollapsibleContent>}
      </TraceCollapsible>
      {!streaming && <RunErrorNote run={agent} content={`${title}\n${missing}\n${content}`} />}
    </Trace>
  </section>;

  function renderRecords(records: TraceEntry[] | undefined, label: string, stepTitle?: string) {
    if (!records?.length) return null;
    return <ol className="run-trace-events" aria-label={label}>{groupTrace(records).map(group => {
      const entry = group[0];
      // 只合并明确重复的成功文案，保留原始查询、来源和耗时供展开查看。
      const repeated = entry.status === "done" && groupLabels.has(entry.tool) && entry.text.replace(/^已/, "") === stepTitle;
      if (group.length > 1 || repeated) {
        const count = entry.event.data?.source_count;
        const groupTitle = group.length === 1 && entry.tool === "search_public_web" && typeof count === "number"
          ? `搜索 1 次 · ${count} 个来源` : `${groupLabels.get(entry.tool)} · ${group.length} 次`;
        return <li key={entry.id}><TraceCollapsible className="trace-group">
          <TraceCollapsibleTrigger aria-label={groupTitle}>
            <RunTraceLine title={groupTitle} tool={entry.tool} status="done" />
          </TraceCollapsibleTrigger>
          <TraceCollapsibleContent>{group.map(item => <RunTraceLine key={item.id}
            title={item.tool === "search_public_web" ? searchProgress(item.text, item.event) : item.text}
            elapsed={formatDuration(item.event.duration_ms)} status="done" />)}</TraceCollapsibleContent>
        </TraceCollapsible></li>;
      }
      const entryStatus = partial && entry.tool === "agent_finalizer" && entry.status === "failed" ? "partial"
        : entry.status === "waiting_approval" ? "blocked"
        : entry.status === "running" && (!streaming || stopping) ? agent?.status === "cancelled" || stopping ? "cancelled" : "blocked"
          : entry.status;
      const search = entry.tool === "search_public_web";
      return <li key={entry.id}><RunTraceLine
        title={search ? searchProgress(entry.text, entry.event) : entry.text}
        elapsed={search ? formatDuration(entry.event.duration_ms) : undefined}
        tool={entry.tool} status={entryStatus}
      /></li>;
    })}</ol>;
  }
});

export function ComposerClarification({
  clarification,
  busy,
  onChoose,
  onCancel
}: {
  clarification: ChatClarification;
  busy: boolean;
  onChoose: (text: string) => void;
  onCancel: () => void;
}) {
  const clarificationKey = `${clarification.question}\0${clarification.allowCustom ? "1" : "0"}\0${clarification.options.map((option) => `${option.id}:${option.label}:${option.send}`).join("\0")}`;
  return <ApprovalChoices key={clarificationKey} clarification={clarification} busy={busy} onChoose={onChoose} onCancel={onCancel} />;
}

function ApprovalChoices({ clarification, busy, onChoose, onCancel }: Parameters<typeof ComposerClarification>[0]) {
  const groupName = useId();
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [customText, setCustomText] = useState("");
  const customSelected = clarification.allowCustom && (selectedIndex === -1 || !clarification.options.length);
  const response = customSelected ? customText.trim() : selectedIndex === null ? "" : clarification.options[selectedIndex]?.send;
  return (
    <section className="composer-clarification" aria-label="需要你确认后继续">
      <div className="composer-clarification-head">
        <span className="composer-clarification-icon"><CircleHelp size={16} aria-hidden="true" /></span>
        <div className="composer-clarification-copy">
          <span>需要你确认</span>
          <strong>{clarification.question || "选一项后继续，或直接说下一件"}</strong>
        </div>
      </div>
      {clarification.options.length ? <fieldset className="composer-clarification-options" disabled={busy}>
        <legend>可选回复</legend>
        {clarification.options.map((option, index) => <label key={option.id}>
          <input type="radio" name={groupName} checked={selectedIndex === index} onChange={() => setSelectedIndex(index)} />
          <span>{option.label}</span>
        </label>)}
        {clarification.allowCustom ? <label>
          <input type="radio" name={groupName} checked={customSelected} onChange={() => setSelectedIndex(-1)} />
          <span>自定义回复</span>
        </label> : null}
      </fieldset> : null}
      {customSelected ? <textarea className="approval-custom" aria-label="填写自定义回复" rows={2} maxLength={200_000} value={customText} disabled={busy}
        onChange={(event) => setCustomText(event.target.value)} /> : null}
      {clarification.allowCustom ? <p className="composer-clarification-hint">答当前问题则继续；换一件事可在下方直接发送。</p> : null}
      <div className="approval-actions">
        <button className="task-cancel-button" type="button" onClick={onCancel} disabled={busy}>{busy ? "结束中…" : "结束任务"}</button>
        {clarification.options.length || clarification.allowCustom ? <button className="task-action-button" type="button" disabled={busy || !response?.trim()}
          onClick={() => { if (response?.trim()) onChoose(response); }}>继续<ChevronRight size={14} aria-hidden="true" /></button> : null}
      </div>
    </section>
  );
}

export function ChatContextChips({
  context
}: {
  context?: ChatSessionContext;
}) {
  const analysisLabel = context?.analysisLabel?.trim();
  if (!analysisLabel) return null;
  return (
    <span className="composer-context-hint">
      <span
        className="composer-context-status is-analysis"
        role="status"
        title={`提问时会参考：${analysisLabel}`}
      >
        <span>{analysisLabel}</span>
      </span>
    </span>
  );
}

function WebSourcesPanel({ sources, onOpen }: { sources: WebSource[]; onOpen?: () => void }) {
  if (!sources.length) return null;
  return (
    <section className="web-sources-panel" aria-label="联网搜索来源">
      <button
        type="button"
        className="web-sources-heading"
        aria-label={`查看全部 ${sources.length} 个来源`}
        onClick={onOpen}
      >
        <span className="web-sources-symbol" aria-hidden="true"><BookOpen size={15} /></span>
        <span className="web-sources-label">参考来源 · {sources.length} 个网页</span>
        <ChevronRight className="web-sources-arrow" size={14} aria-hidden="true" />
      </button>
    </section>
  );
}

/** 展示本轮来源，并定位到 selectedSource 指定的原文摘录。 */
export function ResearchPanel({
  open,
  agent,
  sources,
  selectedSource,
  streaming,
  onClose
}: {
  open: boolean;
  agent?: AgentRunResult;
  sources: WebSource[];
  selectedSource: number;
  streaming: boolean;
  onClose: () => void;
}) {
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const sourceSectionRef = useRef<HTMLElement>(null);
  const panelScrollRef = useRef<HTMLDivElement>(null);
  const activeSource = sources[Math.min(selectedSource, Math.max(0, sources.length - 1))];

  useEffect(() => {
    if (!open) return;
    closeButtonRef.current?.focus({ preventScroll: true });
  }, [open]);

  useLayoutEffect(() => {
    const scroll = panelScrollRef.current;
    const selected = sourceSectionRef.current?.querySelector<HTMLElement>(".research-source-item.is-active");
    if (!open || !scroll || !selected) return;
    const bounds = scroll.getBoundingClientRect();
    const item = selected.getBoundingClientRect();
    if (item.top < bounds.top || item.height >= bounds.height) {
      scroll.scrollTop += item.top - bounds.top - 12;
      return;
    }
    if (item.bottom > bounds.bottom) scroll.scrollTop += item.bottom - bounds.bottom + 12;
  }, [open, activeSource]);

  if (!open) return null;
  return (
    <aside id="chat-research-panel" className="research-panel" aria-label="来源详情">
      <header className="research-panel-header">
        <div>
          <BookOpen size={16} aria-hidden="true" />
          <strong>检索来源</strong>
          {streaming ? <span className="research-live-dot is-live" aria-hidden="true" /> : null}
          <small>{sources.length} 个来源</small>
        </div>
        <button ref={closeButtonRef} type="button" onClick={onClose} aria-label="关闭来源详情" title="关闭来源详情">
          <X size={17} />
        </button>
      </header>

      <div className="research-panel-scroll" ref={panelScrollRef}>
        <section className="research-section research-sources" aria-labelledby="research-sources-title" ref={sourceSectionRef}>
          <h2 id="research-sources-title" className="sr-only">本次检索获得的资料</h2>
          {sources.length ? (
            <div className="research-source-list" aria-label="来源列表">
              {sources.map((source, index) => {
                const selected = source === activeSource;
                return (
                  <div className={`research-source-item${selected ? " is-active" : ""}`} key={`${source.url}-${index}`}>
                    <a className="research-source-link" href={source.url} target="_blank" rel="noreferrer" aria-label={source.title} aria-current={selected || undefined}>
                      <span className="research-source-number">{index + 1}</span>
                      <span className="research-source-copy">
                        <span className="research-source-meta">
                          <SourceFavicon domain={sourceDomain(source)} title={source.title} />
                          <small>{webSourceLabel(source)} · {sourceDomain(source).replace(/^www\./i, "")}</small>
                        </span>
                        <strong title={source.title}>{source.title}</strong>
                      </span>
                    </a>
                    {selected && <div className="research-evidence">
                      {source.evidence_excerpt?.trim()
                        ? <><small>原文摘录</small><mark>{source.evidence_excerpt}</mark></>
                        : <small>{source.snippet?.trim() && !source.content?.trim() ? "仅有搜索摘要" : "未定位到原文段落"}，点击标题查看原文</small>}
                    </div>}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="research-empty-state">
              <Search size={16} />
              <p>联网搜索返回的引用来源会显示在这里。</p>
            </div>
          )}
        </section>
        {searchMetadataFromAgent(agent).length ? <details className="research-search-details"><summary>搜索参数</summary><SearchMetadataContent metadata={searchMetadataFromAgent(agent)} /></details> : null}
      </div>
    </aside>
  );
}

function MessageCopyButton({ content, label }: { content: string; label: string }) {
  const [feedback, setFeedback] = useState<"" | "pending" | "success" | "error" | "busy">("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyAttempt = useRef(0);
  const inProgress = useRef(false);
  const feedbackText = feedback === "pending" ? "正在复制" : feedback === "success" ? "已复制" : feedback === "error" ? "复制失败，请检查权限或手动选择复制" : feedback === "busy" ? "正在复制其他消息，请稍后重试" : "";
  useEffect(() => {
    copyAttempt.current += 1;
    inProgress.current = false;
    setFeedback("");
    if (timer.current) clearTimeout(timer.current);
  }, [content]);
  useEffect(() => () => {
    copyAttempt.current += 1;
    if (timer.current) clearTimeout(timer.current);
  }, []);
  async function copy() {
    if (inProgress.current) return;
    inProgress.current = true;
    const attempt = ++copyAttempt.current;
    if (timer.current) clearTimeout(timer.current);
    setFeedback("pending");
    try {
      await copyMessageText(content);
      if (copyAttempt.current !== attempt) return;
      setFeedback("success");
      timer.current = setTimeout(() => setFeedback(""), 3000);
    } catch (error) {
      if (copyAttempt.current === attempt) setFeedback(error instanceof MessageCopyInProgressError ? "busy" : "error");
    } finally {
      if (copyAttempt.current === attempt) inProgress.current = false;
    }
  }
  return <><button type="button" className="message-icon-action" data-copy-state={feedback || undefined} aria-label={label} aria-disabled={feedback === "pending" || undefined} title={feedbackText || label} onClick={() => void copy()} disabled={!content}>{feedback === "success" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}</button><span className="message-copy-feedback" data-copy-state={feedback || undefined} role="status">{feedbackText}</span></>;
}

function SearchMetadataContent({ metadata }: { metadata: SearchMetadata[] }) {
  const topicLabel = (value: string | null) => value === "company" ? "公司" : value && value in webSearchTopicLabels ? webSearchTopicLabels[value as keyof typeof webSearchTopicLabels] : "未知";
  return <>{metadata.map((item, index) => <span key={index} className="search-metadata-entry">
    <strong>搜索服务：{item.provider === "tavily" ? "Tavily" : item.provider === "agent_search" ? "AgentSearch" : item.provider}</strong>
    <span>请求类别：{webSearchTopicLabels[item.requested_topic]} · 发送类别：{item.sent_topic ? topicLabel(item.sent_topic) : "由服务判断"}</span>
    <span>服务实际类别：{topicLabel(item.effective_topic)} · 来源偏好：{item.source_preference === "technical" ? "优先技术资料" : "不限来源"}</span>
    {item.warnings.map((warning, warningIndex) => <span key={warningIndex}>{warning}</span>)}
  </span>)}</>;
}


const EMPTY_LOCAL_EVIDENCE: LocalEvidence[] = [];

type ThreadMessageState = Parameters<Exclude<ComponentProps<typeof ThreadPrimitive.Messages>["children"], undefined>>[0]["message"];

type ChatTurnProps = {
  state: ThreadMessageState;
  chatBusy: boolean;
  stopping?: boolean;
  imageProposals?: ChatImageProposalServices;
};

function areChatTurnPropsEqual(prev: ChatTurnProps, next: ChatTurnProps): boolean {
  const prevSource = prev.state.metadata.custom.source as ChatMessage | undefined;
  const nextSource = next.state.metadata.custom.source as ChatMessage | undefined;
  if (prevSource !== nextSource) return false;
  if (prev.state.isLast !== next.state.isLast) return false;
  if (next.state.isLast && nextSource?.payload?.agent?.status === "waiting_user" && prev.chatBusy !== next.chatBusy) return false;
  if (prev.state.composer.isEditing !== next.state.composer.isEditing) return false;
  const prevActive = Boolean((prev.chatBusy && prevSource && prevSource.id < 0) || prevSource?.payload?.image_edit_pending);
  const nextActive = Boolean((next.chatBusy && nextSource && nextSource.id < 0) || nextSource?.payload?.image_edit_pending);
  if (prevActive !== nextActive) return false;
  if (nextActive && Boolean(prev.stopping) !== Boolean(next.stopping)) return false;
  if (prev.imageProposals?.api !== next.imageProposals?.api) return false;
  return true;
}

function AnswerReader({ id, content, sources, evidence, onOpenSource, assets }: {
  id: number;
  assets: ChatAttachment[];
  content: string;
  sources: WebSource[];
  evidence: LocalEvidence[];
  onOpenSource: (index: number) => void;
}) {
  const scope = useContext(ReadingScope);
  const quote = useContext(QuoteSelectionContext);
  const preferences = "tuantuan-reading-settings:" + scope;
  const key = "tuantuan-reader:" + scope + ":" + id;
  const [size, setSize] = useState(18);
  const [line, setLine] = useState(1.9);
  const [width, setWidth] = useState(42);
  const [theme, setTheme] = useState("auto");
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState<"outline" | "settings" | "saved" | null>(null);
  const [headings, setHeadings] = useState<HTMLElement[]>([]);
  const [selected, setSelected] = useState("");
  const [saved, setSaved] = useState<string[]>([]);
  const [progress, setProgress] = useState(0);
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const [storageError, setStorageError] = useState(false);

  useLayoutEffect(() => {
    if (!open || !root) return;
    const text = root.querySelector(".message-markdown");
    setHeadings(Array.from(root.querySelectorAll<HTMLElement>("h1,h2,h3")));
    setSaved(readStorageItem(key + ":clips")?.split("\u0000").filter(Boolean) ?? []);
    root.scrollTop = Number(readStorageItem(key) ?? 0);
    const update = () => {
      const extent = root.scrollHeight - root.clientHeight;
      setProgress(extent > 0 ? Math.min(100, root.scrollTop / extent * 100) : 100);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(root);
    if (text) observer.observe(text);
    root.addEventListener("scroll", update);
    return () => {
      writeStorageItem(key, String(root.scrollTop));
      observer.disconnect();
      root.removeEventListener("scroll", update);
    };
  }, [key, open, root]);

  useEffect(() => {
    if (!open) return;
    // 拖动滑块时不阻塞主线程，在设置稳定或退出阅读时落盘。
    const save = () => writeStorageItem(preferences, [theme, size, line, width].join("|"));
    const timer = window.setTimeout(save, 250);
    return () => window.clearTimeout(timer);
  }, [open, preferences, theme, size, line, width]);

  function saveClips(next: string[]) {
    setStorageError(!writeStorageItem(key + ":clips", next.join("\u0000")));
    setSaved(next);
    setSelected("");
    setPanel("saved");
  }

  function captureText() {
    const selection = window.getSelection();
    setSelected(selection && root?.contains(selection.anchorNode) && root.contains(selection.focusNode)
      ? selection.toString().trim().slice(0, 2000) : "");
  }
  return (
    <Dialog open={open} onOpenChange={value => {
      if (value) {
        const [paper, font, spacing, measure] = (readStorageItem(preferences) ?? "").split("|");
        setTheme(["warm", "white", "dark"].includes(paper) ? paper : "auto");
        setSize(Number(font) >= 14 && Number(font) <= 26 ? Number(font) : 18);
        setLine(Number(spacing) >= 1.4 && Number(spacing) <= 2.4 ? Number(spacing) : 1.9);
        setWidth(Number(measure) >= 26 && Number(measure) <= 58 ? Number(measure) : 42);
      }
      if (!value) writeStorageItem(preferences, [theme, size, line, width].join("|"));
      setOpen(value);
      setSelected("");
      setPanel(null);
    }}>
      <DialogTrigger className="message-icon-action" aria-label="沉浸阅读" title="沉浸阅读">
        <BookOpen size={15} aria-hidden="true" />
      </DialogTrigger>
      <DialogContent className="chat-reader" data-paper={theme} backdropClassName="chat-reading-backdrop">
        <header>
          <DialogClose aria-label="返回对话"><X size={18} /> 返回对话</DialogClose>
          <DialogTitle>沉浸阅读 <span aria-hidden="true" className="reader-percent">{Math.round(progress)}%</span></DialogTitle>
          <button type="button" aria-label="文章大纲" aria-pressed={panel === "outline"} onClick={() => setPanel(panel === "outline" ? null : "outline")}><List size={17} /></button>
          <button type="button" aria-label="阅读收藏" aria-pressed={panel === "saved"} onClick={() => setPanel(panel === "saved" ? null : "saved")}><BookMarked size={17} /></button>
          <button type="button" aria-label="阅读设置" aria-pressed={panel === "settings"} onClick={() => setPanel(panel === "settings" ? null : "settings")}><SlidersHorizontal size={17} /></button>
          <button type="button" aria-label="减小字号" disabled={size === 14} onClick={() => setSize(size - 2)}>A−</button>
          <button type="button" aria-label="增大字号" disabled={size === 26} onClick={() => setSize(size + 2)}>A+</button>
          <MessageCopyButton content={formatRichBlocksForCopy(content)} label="复制阅读内容" />
        </header>
        <progress className="reader-progress" aria-label="阅读进度" value={progress} max={100} />
        <div className="reader-layout">
          {panel && <aside className="reader-panel">
            <button type="button" className="reader-panel-close" aria-label="收起阅读面板" onClick={() => setPanel(null)}><X size={16} /></button>
            {panel === "outline" && <>
              <strong>文章大纲</strong>
              {!headings.length && <p>这条回答没有章节标题。</p>}
              {headings.map((heading, index) => <button key={index} type="button" className={heading.tagName} onClick={() => {
                heading.scrollIntoView({ block: "start" });
                if (window.innerWidth < 760) setPanel(null);
              }}>{heading.textContent}</button>)}
            </>}
            {panel === "settings" && <>
              <strong>阅读设置</strong>
              <div className="reader-sample" style={{ fontSize: size, lineHeight: line }}>团团 · 阅读预览 <small>{size}px</small></div>
              <label>纸张<select value={theme} onChange={event => setTheme(event.target.value)}>
                <option value="auto">跟随应用</option><option value="white">白色</option><option value="warm">暖纸色</option><option value="dark">深色</option>
              </select></label>
              <label>行距 {line.toFixed(1)}<input type="range" min="1.4" max="2.4" step="0.1" value={line} onChange={event => setLine(event.target.valueAsNumber)} /></label>
              <label>阅读宽度 {width} 字<input type="range" min="26" max="58" value={width} onChange={event => setWidth(event.target.valueAsNumber)} /></label>
              <button type="button" className="reader-reset" onClick={() => {
                setSize(18); setLine(1.9); setWidth(42); setTheme("auto");
              }}>恢复默认排版</button>
            </>}
            {panel === "saved" && <>
              <strong>阅读收藏</strong><p>选中文本后可收藏到本机。</p>
              {storageError && <p role="alert">当前浏览器不允许保存，收藏仅本次可见。</p>}
              {saved.filter(Boolean).map(clip => <section key={clip}>
                <p>{clip}</p>
                <button type="button" onClick={() => { setOpen(false); quote?.(clip); }}>引用追问</button>
                <button type="button" onClick={() => saveClips(saved.filter(item => item !== clip))}>移除收藏</button>
              </section>)}
            </>}
          </aside>}
        <article ref={setRoot} tabIndex={0} onMouseUp={captureText} onKeyUp={captureText} onTouchEnd={captureText}
          className="chat-result-body" style={{ fontSize: size, lineHeight: line, "--reader-width": width + "em" } as React.CSSProperties}>
          <FollowUpContext.Provider value={null}>
            <MarkdownContent sources={sources} localEvidence={evidence} onOpenSource={index => {
              setOpen(false);
              onOpenSource(index);
            }}>{content}</MarkdownContent>
            {assets.map(asset => <GeneratedImage key={asset.id} asset={asset} />)}
          </FollowUpContext.Provider>
        </article>
        </div>
        {selected && <div className="reader-selection" role="toolbar" aria-label="阅读选区操作" onMouseDown={event => event.preventDefault()}>
          <button type="button" onClick={() => { setOpen(false); quote?.(selected); }}>追问这段</button>
          <MessageCopyButton content={selected} label="复制选中" />
          <button type="button" onClick={() => saveClips([...new Set([...saved, selected])])}><Star size={15} /> 收藏选中</button>
        </div>}
      </DialogContent>
    </Dialog>
  );
}

/** 渲染当前消息的正文、引用、执行状态及操作栏。 */
export const ChatTurn = memo(function ChatTurn({ state, chatBusy, stopping = false, imageProposals }: ChatTurnProps) {
  const researchPanel = useContext(ResearchPanelActionsContext);
  const revisions = useContext(RevisionContext);
  const quoteSelection = useContext(QuoteSelectionContext);
  const deleteTurn = useContext(DeleteTurnContext);
  const openAttachment = useContext(AttachmentPreviewContext);
  const openResult = useContext(ResultActionsContext);
  const source = useAssistantMessage(state.metadata.custom.source as ChatMessage | undefined);
  const messageContentRef = useRef<HTMLDivElement>(null);
  useFirstTextFrame(state.metadata.custom.source as ChatMessage | undefined, messageContentRef, source?.content);
  const [selectionPopover, setSelectionPopover] = useState<{ text: string; rect: SelectionAnchorRect } | null>(null);
  const [proposalResult, setProposalResult] = useState<{ requestId: string; assets: ChatAttachment[]; durationMs: number | null }>();
  const [readyImageIds, setReadyImageIds] = useState(() => new Set<string>());
  const loadThumbnail = useContext(AttachmentThumbnailContext);
  const publishGallery = useContext(ProposalGalleryContext);
  useEffect(() => { setSelectionPopover(null); }, [source?.id]);
  const agent = source?.payload?.agent;
  const webSources = useMemo(() => webSourcesFromAgent(agent), [agent?.events]);
  const files = useContext(ConversationFiles);
  const localEvidence = useMemo(() => agent?.evidence?.map(card => {
    const file = card.attachment_id && files.get(card.attachment_id);
    return file ? { ...card, title: file.original_filename } : card;
  }) ?? EMPTY_LOCAL_EVIDENCE, [agent?.evidence, files]);
  const openResearch = useCallback((selectedSource?: number) => {
    researchPanel?.openDetails(agent, webSources, selectedSource);
  }, [researchPanel, agent, webSources]);
  const isActiveAssistant = Boolean(source && ((chatBusy && source.id < 0) || !!source.payload?.image_edit_pending));
  useEffect(() => {
    if (isActiveAssistant) setSelectionPopover(null);
  }, [isActiveAssistant]);
  useEffect(() => {
    if (!selectionPopover) return;
    function onSelectionChange() {
      if (!window.getSelection()?.toString().trim()) setSelectionPopover(null);
    }
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [selectionPopover]);
  const openDesk = useContext(WorkbenchContext);
  if (!source) return null;
  const attachments = source.payload?.attachments ?? [];
  const modelSelection = source.payload?.agent?.model_selection ?? source.payload?.model_selection;
  const answerModelName = modelSelection?.answered_model_name?.trim()
    || modelSelection?.stage_selections?.execute?.model_name?.trim()
    || modelSelection?.model_name?.trim();
  const thoughtEvent = source.payload?.agent?.events.find(
    (event) => event.tool_name === "agent_thinking"
  );
  const proposal = source.payload?.image_proposal;
  const currentProposal = proposalResult?.requestId === proposal?.request_id ? proposalResult : undefined;
  const proposalAssets = currentProposal?.assets ?? [];
  const uncertainWrite = isUncertainWrite(agent);
  const lastEvent = agent?.events.at(-1);
  const retryQuestion = state.isLast && revisions?.retryAttachment && agent?.status === "failed" && agent.rounds === 0
    && agent.error && agent.error.code !== "plan_validation_failed" && lastEvent?.tool_name === "agent_planner"
    && lastEvent.tool_call_id === "agent-plan" && lastEvent.status === "failed"
    ? [...revisions.messages].reverse().find(item => item.role === "user") : undefined;
  const retryOriginal = retryQuestion?.payload?.attachments?.length && retryQuestion.payload.attachments.every(item =>
    item.kind === "image" ? item.vision_status === "consented" : item.source_revision);
  // Reload starts a fresh turn. A paid image attempt may already have reached the provider.
  // 图片请求已由后端按任务受理：重新生成会回退本轮并删除已生成的图片，还可能再次付费。
  const mayRegenerate = !uncertainWrite && !source.payload?.image_proposal && !agent?.image_generation_prompt
    && !agent?.assets?.some((asset) => asset.origin === "generated")
    && !agent?.events.some((event) => event.tool_name === "image_generation");
  const body = uncertainWrite && agent ? uncertainWriteAnswer(agent, source.content) : resultOnlyContent(source.content, Boolean(thoughtEvent?.message));
  // 审批摘要可能与卡片措辞不同，部分回答也可能完全不含追问。
  const waiting = agent?.status === "waiting_user";
  const prompt = waiting || agent?.status === "cancelled"
    ? [...agent.events].reverse().find(event => event.data?.clarification || event.status === "waiting_approval" || event.status === "waiting_user")
    : undefined;
  const question = clarificationQuestion(prompt?.data?.clarification) || prompt?.message.trim();
  // 仅移除末尾与确认卡或工具摘要完全相同的追问，保留已经生成的正文。
  const suffix = prompt && [question, prompt.message.trim()].find(text => text && body.trimEnd().endsWith(text));
  const answer = suffix ? body.trimEnd().slice(0, -suffix.length).trimEnd() : body;
  const promptOnly = prompt && !answer.trim()
    && !agent?.assets?.length && !agent?.attachment_readings?.length;
  if (promptOnly && waiting && state.isLast && prompt.data?.clarification && !chatBusy) return null;
  const cancelledPrompt = agent?.status === "cancelled" && prompt;
  const resultContent = cancelledPrompt || (waiting && state.isLast && prompt?.data?.clarification && !chatBusy) ? answer
    : waiting && !state.isLast && question && !answer.includes(question)
      ? answer ? `${answer}\n\n${question}` : question : body;
  const partialWebAnswer = agent?.status !== "done";
  const webAnswer = !isActiveAssistant && webSources.length > 0 && agent?.events.some(event => event.tool_name === "search_public_web")
    && (!partialWebAnswer || agent.stop_reason === "partial_result");
  const answerLinks = webAnswer && !partialWebAnswer ? citedWebLinks(resultContent, webSources) : [];
  const shopping = answerLinks.some(link => link.label === "商品详情");
  const failed = source.payload?.agent?.status === "failed";
  const streamingAnswer = agent?.events.some(event => event.tool_name === "agent_run_state" && event.data?.streaming_answer === true);
  const draftPending = isActiveAssistant && !streamingAnswer && planStepsFromAgent(agent, true).length > 0;
  const showAnswer = !draftPending && Boolean(resultContent.trim());
  const assets = source.payload?.agent?.assets ?? [];
  const presentation = agent?.events.some(event => event.tool_name === "create_presentation" && event.status === "done");
  const imagePending = isImagePending(agent, isActiveAssistant, stopping);
  const imageDeliveryPending = Boolean(proposal && !proposalAssets.length) || Boolean(loadThumbnail &&
    [...assets, ...proposalAssets].some(asset => asset.kind === "image" && !readyImageIds.has(asset.id)));
  const blocks = source.payload?.agent?.output_blocks ?? [];

  function updatePreviewReady(id: string, ready: boolean) {
    setReadyImageIds(current => {
      if (current.has(id) === ready) return current;
      const next = new Set(current);
      if (ready) next.add(id);
      if (!ready) next.delete(id);
      return next;
    });
  }

  const seenAssets = new Set<string>();
  const imageBlock = (id: string) => {
    const asset = assets.find(item => item.id === id);
    if (!asset || seenAssets.has(id)) return null;
    seenAssets.add(id);
    return <GeneratedImage key={id} asset={asset} prompt={agent?.image_generation_prompt} onPreviewReadyChange={updatePreviewReady} />;
  };

  function captureSelection(event: SyntheticEvent<HTMLDivElement>) {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest(".message-selection-toolbar")) return;
    const container = messageContentRef.current;
    const selection = window.getSelection();
    const text = selection?.toString().trim() ?? "";
    if (!container || !quoteSelection || source?.role !== "assistant" || isActiveAssistant || !text || !selection || selection.isCollapsed || selection.rangeCount === 0 || !container.contains(selection.anchorNode)) {
      setSelectionPopover(null);
      return;
    }
    const range = selection.getRangeAt(0);
    const bounds = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
    const clientRect = typeof range.getClientRects === "function" ? range.getClientRects()[0] : undefined;
    const fallbackRect = bounds && (bounds.width > 0 || bounds.height > 0)
      ? bounds
      : clientRect ?? container.getBoundingClientRect();
    setSelectionPopover({
      text: text.slice(0, 2000),
      rect: {
        left: fallbackRect.left,
        top: fallbackRect.top,
        bottom: fallbackRect.bottom,
        width: fallbackRect.width
      }
    });
  }

  return (
    <MessagePrimitive.Root
      data-message-id={source.id}
      data-turn-date={source.created_at}
      data-stage={agent?.plan?.route}
      data-response-phase={source.role === "assistant" && isActiveAssistant ? showAnswer ? "answering" : "waiting" : undefined}
      data-turn-kind={assets.length || proposal ? "图片" : presentation ? "演示文稿" : attachments.length ? "附件" : undefined}
      className={`message ${source.role}${state.isLast ? " is-latest" : ""}`}
      tabIndex={-1}
      onPointerDown={(event) => {
        if (event.pointerType === "touch") event.currentTarget.focus({ preventScroll: true });
      }}
    >
      <div className="message-content" ref={messageContentRef} onMouseUp={captureSelection} onKeyUp={captureSelection}>
        {source.role === "assistant" ? (
          <>
            {cancelledPrompt ? <span role="status">已停止</span> : !waiting && (
              <RunProcess agent={agent} sources={webSources} streaming={isActiveAssistant} stopping={stopping && isActiveAssistant}
                content={draftPending ? "" : resultContent} imageDeliveryPending={imageDeliveryPending}
                imageDurationMs={proposal ? currentProposal?.durationMs ?? null : undefined}
                messageId={source.id > 0 ? source.id : undefined} />
            )}
            {agent?.attachment_readings?.length ? <AttachmentReadings readings={agent.attachment_readings} evidence={localEvidence} /> : null}
            {imagePending ? <section className="message-image-output" aria-label="输出结果">{resultContent ? <MarkdownContent sources={webSources} localEvidence={localEvidence} streaming={isActiveAssistant} onOpenSource={openResearch}>{resultContent}</MarkdownContent> : null}<ImageGenerationProgress /></section> : assets.length ? <section className="message-image-output" aria-label="输出结果">{blocks.length ? blocks.map((block, index) => block.type === "image" ? imageBlock(block.asset_id) : <MarkdownContent key={`text-${index}`} sources={webSources} localEvidence={localEvidence} streaming={isActiveAssistant} onOpenSource={openResearch}>{block.text}</MarkdownContent>) : resultContent ? <MarkdownContent sources={webSources} localEvidence={localEvidence} streaming={isActiveAssistant} onOpenSource={openResearch}>{resultContent}</MarkdownContent> : null}{assets.filter(asset => !seenAssets.has(asset.id)).map(asset => imageBlock(asset.id))}</section> : <>
              {showAnswer ? <section className="message-result message-dialog" aria-label="输出结果"><MarkdownContent shopping={shopping} sources={webSources} localEvidence={localEvidence} streaming={isActiveAssistant} onOpenSource={openResearch}>{resultContent}</MarkdownContent></section> : null}
            </>}
            {!isActiveAssistant ? <WorkspaceFiles agent={agent} /> : null}
            {webAnswer && (
              <WebAnswerLinks links={answerLinks} partial={partialWebAnswer} last={state.isLast} />
            )}
            {state.isLast && !isActiveAssistant && !uncertainWrite && !proposal && !assets.length && !shopping && !answerLinks.length &&
              (!agent || agent.status === "done" && agent.stop_reason !== "partial_result") &&
              <AnswerFollowUps key={source.id} content={resultContent} />}
            {source.id > 0 && !isActiveAssistant && (!agent || agent.status === "done") && proposal && imageProposals ? (
              <ImageProposal
                key={`${source.id}:${proposal.request_id}`}
                proposal={proposal}
                onAssets={(items, durationMs) => {
                  setProposalResult({ requestId: proposal.request_id, assets: items, durationMs });
                  publishGallery?.(source.id, items);
                }}
                onPreviewReadyChange={updatePreviewReady}
                {...imageProposals}
              />
            ) : null}
            {!isActiveAssistant && !(cancelledPrompt && promptOnly) ? <div className="message-footer">
              <div className="message-footer-tools">
                {revisions && !chatBusy && <AnswerVersions actions={revisions} answer={source.id} />}
                <WebSourcesPanel sources={webSources} onOpen={() => openResearch()} />
                <ActionBarPrimitive.Root className="message-actions" hideWhenRunning>
                  {openDesk && !failed && resultContent.trim() && <button type="button" className="message-icon-action" title="在工作台编辑" aria-label="在工作台编辑"
                    onClick={() => openDesk(documentItem(source.id, resultContent))}><PanelRightOpen size={15} /></button>}
                  {openDesk && (assets.length ? assets : proposalAssets).filter(a => a.kind === "image").map((asset, i) =>
                    <button key={asset.id} type="button" className="message-icon-action" title={asset.original_filename} aria-label={"分屏查看图片 " + (i + 1)}
                      onClick={() => openDesk({ id: "image-" + asset.id, kind: "image", title: asset.original_filename, asset })}><PanelRightOpen size={15} /></button>)}
                  {!assets.length && !proposalAssets.length && resultContent.trim() ? <MessageCopyButton content={formatRichBlocksForCopy(resultContent)} label="复制回答" /> : null}
                  {resultContent.trim() && !failed ? <AnswerReader key={source.id} id={source.id} assets={assets.length ? assets : proposalAssets} content={resultContent} sources={webSources} evidence={localEvidence} onOpenSource={openResearch} /> : null}
                  {mayRegenerate && retryQuestion && retryOriginal && <button type="button" className="message-icon-action" title="用原附件重试" aria-label="用原附件重试"
                    disabled={chatBusy} onClick={() => void revisions?.retryAttachment?.(retryQuestion, source.id)}>
                    <RefreshCw size={14} aria-hidden="true" />
                  </button>}
                  {mayRegenerate && !retryOriginal && <ActionBarPrimitive.Reload className="message-icon-action" aria-label={failed ? "重试回答" : "重新生成回答"} title={revisions ? "在新分支生成，保留原回答" : failed ? "重试回答，将替换本轮及后续消息" : "重新生成，将替换本轮及后续消息"} aria-describedby={`regenerate-impact-${source.id}`}>
                    <RefreshCw size={14} aria-hidden="true" />
                  </ActionBarPrimitive.Reload>}
                  <GeneratedImageActions assets={assets.length ? assets : proposalAssets} messageId={source.id} />
                </ActionBarPrimitive.Root>
              </div>
              {answerModelName ? <span className="message-answer-model" aria-label={`回答模型：${answerModelName}`} title={answerModelName}>{answerModelName}</span> : null}
            </div> : <WebSourcesPanel sources={webSources} onOpen={() => openResearch()} />}
            {mayRegenerate && !retryOriginal && <span className="message-action-hint sr-only" id={`regenerate-impact-${source.id}`}>{revisions ? "将在新分支生成，原对话保持不变。带附件的问题可在发送前编辑。" : "重新生成将替换本轮及后续消息"}</span>}
            {selectionPopover && quoteSelection && !isActiveAssistant ? (
              <SelectionQuoteToolbar
                text={selectionPopover.text}
                rect={selectionPopover.rect}
                onSave={revisions?.save}
                onBranch={revisions ? text => revisions.branch(source.id + 1, "> " + text + "\n\n") : undefined}
                onAsk={(selected, action) => {
                  quoteSelection(selected, action);
                  window.getSelection()?.removeAllRanges();
                  setSelectionPopover(null);
                }}
                onClose={() => setSelectionPopover(null)}
              />
            ) : null}
          </>
        ) : (
          <>
            {attachments.length ? (
              <div className="message-attachments" role="group" aria-label="消息附件">
                {attachments.map((attachment) => (
                  <HistoryAttachment key={attachment.id} attachment={attachment} onPreview={() => openAttachment?.(attachment)} />
                ))}
              </div>
            ) : null}
            {source.content.trim() ? <p className="message-dialog">{source.content}</p> : null}
            <ActionBarPrimitive.Root className="message-actions user-message-actions" hideWhenRunning>
              {openResult && source.id > 0 && attachments.length > 0 ? (
                <button type="button" className="message-icon-action" aria-label="保存到文件库" title="保存到文件库" onClick={() => openResult(source.id, `attachment:${attachments[0].id}`, true)}><FolderPlus size={14} aria-hidden="true" /></button>
              ) : null}
              <MessageCopyButton content={source.content} label="复制消息" />
              {revisions && source.id > 0 && attachments.length ? (
                <button type="button" className="message-icon-action" aria-label="编辑消息" title="在新分支编辑消息和附件" onClick={() => void revisions.branch(source.id, source.content, true)}><Pencil size={14} aria-hidden="true" /></button>
              ) : (
                <ActionBarPrimitive.Edit className="message-icon-action" aria-label="编辑消息" title="编辑消息"><Pencil size={14} aria-hidden="true" /></ActionBarPrimitive.Edit>
              )}
              {deleteTurn && source.id > 0 ? (
                <Popover.Root key={source.id}>
                  <Popover.Trigger type="button" className="message-icon-action" aria-label="删除这轮问答" title="只删除这轮问答"><Trash2 size={14} aria-hidden="true" /></Popover.Trigger>
                  <PopoverContent className="message-turn-delete-popover" aria-label="删除这轮问答" align="end">
                    <Popover.Close type="button" className="ui-button ui-button-danger" aria-label="确认删除这轮问答" onClick={() => void deleteTurn(source.id)}>确认删除</Popover.Close>
                  </PopoverContent>
                </Popover.Root>
              ) : null}
            </ActionBarPrimitive.Root>
          </>
        )}
      </div>
    </MessagePrimitive.Root>
  );
}, areChatTurnPropsEqual);

function LiveDuration({ startedAt, searchStartedAt, activity }: {
  startedAt?: string | null; searchStartedAt?: string | null; activity: string | null;
}) {
  const [mounted] = useState(Date.now);
  const lastActivity = useRef(mounted);
  const [{ now, idle }, setClock] = useState({ now: mounted, idle: 0 });
  // 正文逐字更新只重置时间戳，等待提示与总耗时共用一个时钟。
  useEffect(() => {
    lastActivity.current = Date.now();
    if (idle >= 30_000) setClock({ now: Date.now(), idle: 0 });
  }, [activity]);
  // 优先显示整轮耗时，只有检索时间的事件按本次调用计时。
  const start = startedAt ?? searchStartedAt;
  const started = start ? Date.parse(start) : NaN;
  const timed = Number.isFinite(started);
  const seconds = Math.max(0, Math.floor((now - (timed ? started : mounted)) / 1000));
  useEffect(() => {
    const tick = () => {
      const now = Date.now();
      setClock({ now, idle: now - lastActivity.current });
    };
    // 后台暂停刷新，回到前台时按实际时间补齐耗时。
    let timer: number | undefined;
    const syncVisibility = () => {
      window.clearInterval(timer);
      if (document.hidden) return;
      tick();
      timer = window.setInterval(tick, 1000);
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", syncVisibility);
    };
  }, []);
  if (!seconds) return null;
  const hint = !activity || idle < 30_000 ? "" : idle < 60_000 ? "等待更新 " : `${Math.floor(idle / 60_000)} 分钟未更新 `;
  const label = !timed ? "本次查看已等待时间" : startedAt ? "本轮任务耗时" : "本次检索耗时";
  return <small className="step-meter" title={label}>{hint}· <span>{formatDuration(seconds * 1000)}</span></small>;
}

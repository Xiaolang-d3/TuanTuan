import { createContext, useContext, useState } from "react";
import { ArrowRight, Check, RefreshCw, EyeOff } from "lucide-react";
import "./ChatWorkspaceChoices.css";
import "./chat-rich-skeleton.css";

export type ChoiceItem = {
  label: string;
  description?: string;
  badge?: string;
  send: string;
};

export type ChoiceGroupOption = {
  label: string;
  value: string;
};

export type ChoiceGroup = {
  label: string;
  multiple: boolean;
  options: ChoiceGroupOption[];
};

export type ChoicesSpec = {
  title?: string;
  items: ChoiceItem[];
  groups?: ChoiceGroup[];
  submitLabel?: string;
  promptPrefix?: string;
};

/** 提供发送选项及插入可编辑追问草稿的会话操作。 */
export type QuickReplyContextValue = {
  draft?: (text: string) => void;
  send: (text: string) => void;
  busy: boolean;
};

/** 仅最新完成的回答可以将建议写入当前会话草稿。 */
export const FollowUpContext = createContext<((text: string) => void) | null>(null);

export const QuickReplyContext = createContext<QuickReplyContextValue | null>(null);

function stripTrailingJsonCommas(raw: string): string {
  return raw.replace(/,\s*([}\]])/g, "$1");
}

function extractJsonContainer(raw: string): string {
  const trimmed = raw.trim();
  const objStart = trimmed.indexOf("{");
  const arrStart = trimmed.indexOf("[");
  const useArray = arrStart >= 0 && (objStart < 0 || arrStart < objStart);
  const start = useArray ? arrStart : objStart;
  const end = useArray ? trimmed.lastIndexOf("]") : trimmed.lastIndexOf("}");
  const slice = start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed;
  return stripTrailingJsonCommas(slice);
}

function asTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseChoiceItems(rawItems: unknown): ChoiceItem[] {
  if (!Array.isArray(rawItems)) return [];
  return rawItems.flatMap((entry): ChoiceItem[] => {
    if (typeof entry === "string") {
      const text = entry.trim();
      return text ? [{ label: text, send: text }] : [];
    }
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    const label = asTrimmedString(item.label ?? item.title);
    if (!label) return [];
    const send = asTrimmedString(item.send) || label;
    const description = asTrimmedString(item.description ?? item.summary);
    const badge = asTrimmedString(item.badge);
    return [{
      label,
      send,
      ...(description ? { description } : {}),
      ...(badge ? { badge } : {})
    }];
  });
}

function parseChoiceGroups(rawGroups: unknown): ChoiceGroup[] {
  if (!Array.isArray(rawGroups)) return [];
  return rawGroups.flatMap((entry): ChoiceGroup[] => {
    if (!entry || typeof entry !== "object") return [];
    const group = entry as Record<string, unknown>;
    const label = asTrimmedString(group.label ?? group.title ?? group.name);
    if (!label) return [];
    const rawOptions = Array.isArray(group.options) ? group.options : Array.isArray(group.items) ? group.items : [];
    const options = rawOptions.flatMap((opt): ChoiceGroupOption[] => {
      if (typeof opt === "string") {
        const text = opt.trim();
        return text ? [{ label: text, value: text }] : [];
      }
      if (!opt || typeof opt !== "object") return [];
      const option = opt as Record<string, unknown>;
      const optLabel = asTrimmedString(option.label ?? option.title);
      if (!optLabel) return [];
      const value = asTrimmedString(option.value ?? option.send) || optLabel;
      return [{ label: optLabel, value }];
    });
    if (!options.length) return [];
    return [{ label, multiple: Boolean(group.multiple ?? group.multi), options }];
  });
}

/**
 * 将分组勾选项整理为单条结构化追问文本，未选任何条件时返回空串。
 */
export function formatSelectedChoicesPrompt(spec: ChoicesSpec, selectedByGroup: Record<number, string[]>): string {
  const groups = spec.groups ?? [];
  const parts: string[] = [];
  groups.forEach((group, index) => {
    const selected = selectedByGroup[index];
    if (!selected?.length) return;
    parts.push(`${group.label}：${selected.join("、")}`);
  });
  if (!parts.length) return "";
  const summary = parts.join("；");
  if (spec.promptPrefix) return `${spec.promptPrefix}${summary}`;
  return spec.title ? `按以下偏好继续（${spec.title}）：${summary}` : `请按以下条件继续：${summary}`;
}

/**
 * 解析快捷选择 JSON 代码块，支持单点 items 与多维条件筛选 groups。
 */
export function parseChoicesSpec(raw: string): ChoicesSpec | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonContainer(trimmed));
  } catch {
    return null;
  }
  const record = Array.isArray(parsed)
    ? { items: parsed }
    : parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : null;
  if (!record) return null;
  const items = parseChoiceItems(record.items);
  const groups = parseChoiceGroups(record.groups);
  if (!items.length && !groups.length) return null;
  const title = asTrimmedString(record.title);
  const submitLabel = asTrimmedString(record.submitLabel ?? record.submit_label);
  const promptPrefix = asTrimmedString(record.promptPrefix ?? record.prompt_prefix);
  return {
    ...(title ? { title } : {}),
    items,
    ...(groups.length ? { groups } : {}),
    ...(submitLabel ? { submitLabel } : {}),
    ...(promptPrefix ? { promptPrefix } : {})
  };
}

/** 为没有快捷选项的已完成回答提取主题，沿用现有追问草稿交互。 */
export function AnswerFollowUps({ content }: { content: string }) {
  const draft = useContext(FollowUpContext);
  if (!draft || /^(?:`{3,}|~{3,})\s*choices\b/im.test(content)) return null;
  // 代码、链接地址和表格行不能作为提问主题。
  const text = content.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^\1\s*$|$(?![\s\S]))/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)|https?:\/\/\S+/g, "$1").replace(/[*_`]/g, "").trim();
  if (text.length < 20 || /^[{[]/.test(text)) return null;
  const headings = [...text.matchAll(/^#{1,4}\s+(.+)$/gm)].map(match => match[1].trim());
  const topic = (headings[0] || text.split(/[。！？\n，：]/)[0]).replace(/^[-\d.、\s]+/, "").slice(0, 32);
  if (topic.length < 2 || topic.includes("|")) return null;
  const subject = `「${topic}」`;
  const items = /^```(?:python|ts|js|go|sql|rust|java|sh|bash|cpp)/im.test(content)
    ? [`为${subject}补充边界测试`, `举例说明${subject}容易出错的地方`, `给出${subject}的最小可运行示例`]
    : /行程|旅行|游览|出行/.test(text)
      ? [`估算${subject}的人均预算`, `把${subject}整理成按小时安排的路线`, `为${subject}准备雨天备选方案`]
      : [`用实例解释${subject}`, headings[1] ? `展开说明「${headings[1].slice(0, 32)}」` : `分析${subject}的适用条件和局限`, `把${subject}整理成执行清单`];
  return <ChatWorkspaceChoices source={JSON.stringify({ title: "接下来可以", items })} />;
}

/** 渲染回答内可点击的快捷分支或分组筛选选择块。 */
export function ChatWorkspaceChoices({
  source,
  streaming = false
}: {
  source: string;
  streaming?: boolean;
}) {
  const quickReply = useContext(QuickReplyContext);
  const draft = useContext(FollowUpContext);
  const trimmed = source.endsWith("\n") ? source.slice(0, -1) : source;
  const [selectionState, setSelectionState] = useState<{
    source: string;
    selectedIndex: number | null;
    selectedByGroup: Record<number, string[]>;
    submitted: boolean;
  }>({ source: trimmed, selectedIndex: null, selectedByGroup: {}, submitted: false });
  const [page, setPage] = useState(0);
  const [hidden, setHidden] = useState(false);
  const [copied, setCopied] = useState(false);
  const activeState = selectionState.source === trimmed
    ? selectionState
    : { source: trimmed, selectedIndex: null, selectedByGroup: {}, submitted: false };

  // 建议沿用 choices 协议，流式片段或截断的建议不展示原始 JSON。
  const suggestion = /"title"\s*:\s*"接下来可以"/.test(trimmed);
  if (suggestion && (streaming || !draft)) return null;
  if (streaming) {
    return (
      <div className="chat-choices is-pending" data-testid="chat-choices">
        <div className="chat-skeleton-choices" data-skeleton="choices">
          <span className="chat-skeleton-shimmer chat-skeleton-line" style={{ width: "120px" }} aria-hidden="true" />
          <div className="chat-skeleton-choices-grid" aria-hidden="true">
            <span className="chat-skeleton-shimmer chat-skeleton-choice" />
            <span className="chat-skeleton-shimmer chat-skeleton-choice" />
            <span className="chat-skeleton-shimmer chat-skeleton-choice" />
            <span className="chat-skeleton-shimmer chat-skeleton-choice" />
          </div>
          <div className="chat-skeleton-status" role="status">选项整理中…</div>
        </div>
      </div>
    );
  }

  const spec = parseChoicesSpec(trimmed);
  if (suggestion) {
    const prompts = [...new Set(spec?.items.map(item => item.send))];
    if (prompts.length < 2) return null;
    if (hidden) return <button type="button" className="chat-show-followups" onClick={() => setHidden(false)}>显示追问建议</button>;
    // 同一回答提供两批建议；旧回答按具体追问派生另一种任务，不再次请求模型。
    const alternate = prompts.length >= 5 ? prompts.slice(3, 6) : prompts.slice(0, 3).map((text, index) =>
      ["分析可行性与风险", "整理成一页提纲", "列出执行清单"][index] + "：" + text);
    return (
      <section className="chat-followups" aria-label="接下来可以">
        <div className="followup-heading">
          <strong>接下来可以</strong>
          <button type="button" aria-label="换一组建议" title="换一组建议" onClick={() => setPage(1 - page)}><RefreshCw size={14} /></button>
          <button type="button" aria-label="隐藏追问建议" title="隐藏追问建议" onClick={() => setHidden(true)}><EyeOff size={15} /></button>
        </div>
        {(page ? alternate : prompts.slice(0, 3)).map((text, index) => (
          <button key={text} type="button" className="followup-action" aria-label={text}
            title="点击填入草稿，聚焦后 Ctrl / ⌘ + Enter 直接发送" aria-keyshortcuts="Control+Enter Meta+Enter"
            onKeyDown={event => {
              if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
              event.preventDefault();
              if (!event.repeat && !quickReply?.busy) quickReply?.send(text);
            }} onClick={() => draft?.(text)}>
            {(prompts.length === 6 || page === 1 && prompts.length < 5) && <span>{["分析", "创作", "执行"][index]}</span>}{text}<ArrowRight size={15} aria-hidden="true" />
          </button>
        ))}
      </section>
    );
  }
  if (!spec) {
    return (
      <div className="chat-choices is-error" data-testid="chat-choices">
        <div className="chat-choices-fallback" role="alert">
          <div className="chat-choices-fallback-header">
            <span>
              <strong>暂时无法显示快捷选项</strong>
              <small>选项格式不完整，以下保留原始数据。</small>
            </span>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(trimmed).then(() => setCopied(true)).catch(() => setCopied(false));
              }}
            >
              {copied ? "已复制" : "复制源码"}
            </button>
          </div>
          <pre><code>{trimmed}</code></pre>
        </div>
      </div>
    );
  }

  const interactive = Boolean(quickReply);
  const disabled = !interactive || Boolean(quickReply?.busy);
  const groups = spec.groups ?? [];

  if (groups.length) {
    const selectedCount = Object.values(activeState.selectedByGroup).reduce((sum, list) => sum + list.length, 0);

    function toggleOption(groupIndex: number, optionValue: string, group: ChoiceGroup) {
      if (disabled) return;
      const current = activeState.selectedByGroup[groupIndex] ?? [];
      let nextGroupValues: string[];
      if (group.multiple) {
        const exists = current.includes(optionValue);
        const orderSet = new Set(exists ? current.filter((v) => v !== optionValue) : [...current, optionValue]);
        nextGroupValues = group.options.map((opt) => opt.value).filter((v) => orderSet.has(v));
      } else {
        nextGroupValues = current[0] === optionValue ? [] : [optionValue];
      }
      setSelectionState({
        source: trimmed,
        selectedIndex: null,
        selectedByGroup: { ...activeState.selectedByGroup, [groupIndex]: nextGroupValues },
        submitted: false
      });
    }

    return (
      <section className="chat-choices is-ready is-grouped" data-testid="chat-choices" aria-label={spec.title || "多维条件选择"}>
        <header className="chat-choices-header">
          <strong>{spec.title || "选择偏好条件"}</strong>
          <small>{interactive ? "勾选条件后提交" : "只读预览"}</small>
        </header>
        <div className="chat-choices-groups">
          {groups.map((group, groupIndex) => {
            const selected = activeState.selectedByGroup[groupIndex] ?? [];
            return (
              <fieldset className="chat-choices-group" key={`${group.label}-${groupIndex}`}>
                <legend className="chat-choices-group-label">
                  <span>{group.label}</span>
                  <span className="chat-choices-group-mode">{group.multiple ? "多选" : "单选"}</span>
                </legend>
                <div className="chat-choices-chips">
                  {group.options.map((option, optIndex) => {
                    const picked = selected.includes(option.value);
                    return (
                      <button
                        key={`${option.value}-${optIndex}`}
                        type="button"
                        className={`chat-choice-chip${picked ? " is-selected" : ""}`}
                        aria-pressed={picked}
                        disabled={disabled}
                        onClick={() => toggleOption(groupIndex, option.value, group)}
                      >
                        {picked ? <Check size={13} aria-hidden="true" /> : null}
                        <span>{option.label}</span>
                      </button>
                    );
                  })}
                </div>
              </fieldset>
            );
          })}
        </div>
        <div className="chat-choices-footer">
          <span className="chat-choices-summary">{selectedCount > 0 ? `已选 ${selectedCount} 项` : "勾选偏好后一次生成"}</span>
          <div className="chat-choices-footer-actions">
            {selectedCount > 0 ? (
              <button
                type="button"
                className="chat-choices-reset"
                disabled={disabled}
                onClick={() => setSelectionState({ source: trimmed, selectedIndex: null, selectedByGroup: {}, submitted: false })}
              >
                清空
              </button>
            ) : null}
            <button
              type="button"
              className="chat-choices-submit"
              disabled={disabled || selectedCount === 0}
              onClick={() => {
                if (!quickReply || quickReply.busy) return;
                const prompt = formatSelectedChoicesPrompt(spec, activeState.selectedByGroup);
                if (!prompt) return;
                setSelectionState({ ...activeState, submitted: true });
                quickReply.send(prompt);
              }}
            >
              {activeState.submitted ? <Check size={14} aria-hidden="true" /> : <ArrowRight size={14} aria-hidden="true" />}
              <span>{activeState.submitted ? "已发送" : (spec.submitLabel || "按所选生成")}</span>
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="chat-choices is-ready" data-testid="chat-choices" aria-label={spec.title || "快捷选择"}>
      {spec.title ? (
        <header className="chat-choices-header">
          <strong>{spec.title}</strong>
          <small>{interactive ? "点击一项继续" : "只读预览"}</small>
        </header>
      ) : null}
      <div className="chat-choices-list">
        {spec.items.map((item, index) => {
          const picked = activeState.selectedIndex === index;
          return (
            <button
              key={`${item.label}-${index}`}
              type="button"
              className={`chat-choice-item${picked ? " is-selected" : ""}`}
              disabled={disabled}
              onClick={() => {
                if (!quickReply || quickReply.busy) return;
                setSelectionState({ ...activeState, selectedIndex: index });
                quickReply.send(item.send);
              }}
            >
              <span className="chat-choice-copy">
                <span className="chat-choice-title-row">
                  <strong>{item.label}</strong>
                  {item.badge ? <span className="chat-choice-badge">{item.badge}</span> : null}
                </span>
                {item.description ? <small>{item.description}</small> : null}
              </span>
              <span className="chat-choice-arrow" aria-hidden="true">
                {picked ? <Check size={14} /> : <ArrowRight size={14} />}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

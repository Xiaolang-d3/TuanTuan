import { createContext, useContext, useState } from "react";
import { ArrowRight, Check } from "lucide-react";
import "./ChatWorkspaceChoices.css";

export type ChoiceItem = {
  label: string;
  description?: string;
  badge?: string;
  send: string;
};

export type ChoicesSpec = {
  title?: string;
  items: ChoiceItem[];
};

export type QuickReplyContextValue = {
  send: (text: string) => void;
  busy: boolean;
};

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

/**
 * 解析快捷选择 JSON 代码块，缺省 send 时自动回退为 label。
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
  if (!record || !Array.isArray(record.items)) return null;
  const items = record.items.flatMap((entry): ChoiceItem[] => {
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
  if (!items.length) return null;
  const title = asTrimmedString(record.title);
  return title ? { title, items } : { items };
}

/** 渲染回答内可点击的快捷分支选择卡片。 */
export function ChatWorkspaceChoices({
  source,
  streaming = false
}: {
  source: string;
  streaming?: boolean;
}) {
  const quickReply = useContext(QuickReplyContext);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);
  const trimmed = source.endsWith("\n") ? source.slice(0, -1) : source;

  if (streaming) {
    return (
      <div className="chat-choices is-pending" data-testid="chat-choices">
        <div className="chat-choices-pending" role="status">选项整理中…</div>
      </div>
    );
  }

  const spec = parseChoicesSpec(trimmed);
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
          const picked = selectedIndex === index;
          return (
            <button
              key={`${item.label}-${index}`}
              type="button"
              className={`chat-choice-item${picked ? " is-selected" : ""}`}
              disabled={disabled}
              onClick={() => {
                if (!quickReply || quickReply.busy) return;
                setSelectedIndex(index);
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

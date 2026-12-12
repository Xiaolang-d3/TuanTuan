import { useState, type ReactNode } from "react";
import "./ChatWorkspaceCards.css";
import "./chat-rich-skeleton.css";

export type InfoCardItem = {
  title: string;
  badge?: string;
  value?: string;
  summary?: string;
  sourceUrl?: string;
  points: string[];
};

export type InfoCardsSpec = {
  title?: string;
  layout?: "sources";
  items: InfoCardItem[];
};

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
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 解析要点/对比卡片 JSON 代码块。
 */
export function parseInfoCardsSpec(raw: string): InfoCardsSpec | null {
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
  const layout = "layout" in record && record.layout === "sources" ? "sources" : undefined;
  const items = record.items.flatMap((entry): InfoCardItem[] => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    const title = asTrimmedString(item.title ?? item.name);
    if (!title) return [];
    const badge = asTrimmedString(item.badge ?? item.tag);
    const value = asTrimmedString(item.value ?? item.price ?? item.metric);
    const summary = asTrimmedString(item.summary ?? item.description);
    const sourceUrl = layout === "sources" ? asTrimmedString(item.sourceUrl) : "";
    const rawPoints = Array.isArray(item.points) ? item.points : Array.isArray(item.highlights) ? item.highlights : [];
    const points = rawPoints.map(asTrimmedString).filter(Boolean);
    if (!badge && !value && !summary && !sourceUrl && !points.length) return [];
    return [{
      title,
      ...(badge ? { badge } : {}),
      ...(value ? { value } : {}),
      ...(summary ? { summary } : {}),
      ...(/^https?:\/\//i.test(sourceUrl) ? { sourceUrl } : {}),
      points
    }];
  });
  if (!items.length) return null;
  const title = asTrimmedString(record.title);
  return { ...(title ? { title } : {}), ...(layout ? { layout } : {}), items };
}

/** 渲染要点卡片或来源摘录，可由调用方接入来源详情。 */
export function ChatWorkspaceCards({
  source,
  streaming = false,
  renderSourceTitle
}: {
  source: string;
  streaming?: boolean;
  renderSourceTitle?: (item: InfoCardItem) => ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const trimmed = source.endsWith("\n") ? source.slice(0, -1) : source;

  if (streaming) {
    return (
      <div className="chat-cards is-pending" data-testid="chat-cards">
        <div className="chat-skeleton-cards" data-skeleton="cards">
          <div className="chat-skeleton-shimmer chat-skeleton-line" style={{ width: "136px" }} aria-hidden="true" />
          <div className="chat-skeleton-cards-grid" aria-hidden="true">
            {[0, 1, 2].map((index) => (
              <div className="chat-skeleton-card" key={index}>
                <div className="chat-skeleton-card-head">
                  <span className="chat-skeleton-shimmer chat-skeleton-line" style={{ width: "58%" }} />
                  <span className="chat-skeleton-shimmer chat-skeleton-pill" style={{ width: "44px" }} />
                </div>
                <span className="chat-skeleton-shimmer chat-skeleton-line" style={{ width: "40%" }} />
                <span className="chat-skeleton-shimmer chat-skeleton-line" style={{ width: "86%" }} />
                <span className="chat-skeleton-shimmer chat-skeleton-line" style={{ width: "70%" }} />
              </div>
            ))}
          </div>
          <div className="chat-skeleton-status" role="status">卡片内容整理中…</div>
        </div>
      </div>
    );
  }

  const spec = parseInfoCardsSpec(trimmed);
  if (!spec) {
    return (
      <div className="chat-cards is-error" data-testid="chat-cards">
        <div className="chat-cards-fallback" role="alert">
          <div className="chat-cards-fallback-header">
            <span>
              <strong>暂时无法显示结构化卡片</strong>
              <small>卡片数据格式不完整，以下保留原始数据。</small>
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

  if (spec.layout === "sources") {
    const title = spec.title || "来源摘录";
    return (
      <section className="chat-cards is-ready" data-testid="chat-cards" aria-label={title}>
        <header className="chat-cards-header"><strong>{title}</strong></header>
        <ul className="chat-source-excerpts">
          {spec.items.map((item, index) => (
            <li key={`${item.sourceUrl ?? item.title}-${index}`}>
              {renderSourceTitle?.(item) ?? <strong>{item.title}</strong>}
              {item.summary ? <p>{item.summary}</p> : null}
            </li>
          ))}
        </ul>
      </section>
    );
  }

  return (
    <section className="chat-cards is-ready" data-testid="chat-cards" aria-label={spec.title || "要点卡片"}>
      {spec.title ? <header className="chat-cards-header"><strong>{spec.title}</strong></header> : null}
      <div className="chat-cards-grid">
        {spec.items.map((item, index) => (
          <article className="chat-info-card" key={`${item.title}-${index}`}>
            <div className="chat-info-card-head">
              <strong>{item.title}</strong>
              {item.badge ? <span className="chat-info-card-badge">{item.badge}</span> : null}
            </div>
            {item.value ? <div className="chat-info-card-value">{item.value}</div> : null}
            {item.summary ? <p className="chat-info-card-summary">{item.summary}</p> : null}
            {item.points.length ? (
              <ul className="chat-info-card-points">
                {item.points.map((point, pointIndex) => (
                  <li key={pointIndex}>{point}</li>
                ))}
              </ul>
            ) : null}
          </article>
        ))}
      </div>
    </section>
  );
}

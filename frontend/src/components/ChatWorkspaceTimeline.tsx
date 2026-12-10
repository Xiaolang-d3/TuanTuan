import { useState } from "react";
import "./ChatWorkspaceTimeline.css";
import "./chat-rich-skeleton.css";

export type TimelineItem = {
  time?: string;
  title: string;
  badge?: string;
  description?: string;
  points: string[];
};

export type TimelineSpec = {
  title?: string;
  subtitle?: string;
  items: TimelineItem[];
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
 * 解析时间轴 / 行程动线 JSON 代码块。
 */
export function parseTimelineSpec(raw: string): TimelineSpec | null {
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
  const items = record.items.flatMap((entry): TimelineItem[] => {
    if (typeof entry === "string") {
      const text = entry.trim();
      return text ? [{ title: text, points: [] }] : [];
    }
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    const title = asTrimmedString(item.title ?? item.name ?? item.label ?? item.step);
    if (!title) return [];
    const time = asTrimmedString(item.time ?? item.period ?? item.stage);
    const badge = asTrimmedString(item.badge ?? item.tag);
    const description = asTrimmedString(item.description ?? item.summary);
    const rawPoints = Array.isArray(item.points) ? item.points : Array.isArray(item.highlights) ? item.highlights : [];
    const points = rawPoints.map(asTrimmedString).filter(Boolean);
    return [{
      ...(time ? { time } : {}),
      title,
      ...(badge ? { badge } : {}),
      ...(description ? { description } : {}),
      points
    }];
  });
  if (!items.length) return null;
  const title = asTrimmedString(record.title);
  const subtitle = asTrimmedString(record.subtitle);
  return {
    ...(title ? { title } : {}),
    ...(subtitle ? { subtitle } : {}),
    items
  };
}

/** 渲染纵向行程/步骤时间轴组件。 */
export function ChatWorkspaceTimeline({
  source,
  streaming = false
}: {
  source: string;
  streaming?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const trimmed = source.endsWith("\n") ? source.slice(0, -1) : source;

  if (streaming) {
    return (
      <div className="chat-timeline is-pending" data-testid="chat-timeline">
        <div className="chat-skeleton-timeline" data-skeleton="timeline">
          <span className="chat-skeleton-shimmer chat-skeleton-line" style={{ width: "148px" }} aria-hidden="true" />
          <div className="chat-skeleton-timeline-rows" aria-hidden="true">
            {[0, 1, 2].map((index) => (
              <div className="chat-skeleton-timeline-row" key={index}>
                <span className="chat-skeleton-shimmer chat-skeleton-timeline-dot" />
                <div className="chat-skeleton-timeline-card">
                  <span className="chat-skeleton-shimmer chat-skeleton-line" style={{ width: "42%" }} />
                  <span className="chat-skeleton-shimmer chat-skeleton-line" style={{ width: "78%" }} />
                </div>
              </div>
            ))}
          </div>
          <div className="chat-skeleton-status" role="status">行程/步骤整理中…</div>
        </div>
      </div>
    );
  }

  const spec = parseTimelineSpec(trimmed);
  if (!spec) {
    return (
      <div className="chat-timeline is-error" data-testid="chat-timeline">
        <div className="chat-timeline-fallback" role="alert">
          <div className="chat-timeline-fallback-header">
            <span>
              <strong>暂时无法显示时间轴</strong>
              <small>时间轴数据格式不完整，以下保留原始数据。</small>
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

  return (
    <section className="chat-timeline is-ready" data-testid="chat-timeline" aria-label={spec.title || "行程与步骤时间轴"}>
      {spec.title || spec.subtitle ? (
        <header className="chat-timeline-header">
          {spec.title ? <strong>{spec.title}</strong> : null}
          {spec.subtitle ? <small>{spec.subtitle}</small> : null}
        </header>
      ) : null}
      <ol className="chat-timeline-list">
        {spec.items.map((item, index) => (
          <li className="chat-timeline-item" key={`${item.title}-${index}`}>
            <span className="chat-timeline-node" aria-hidden="true">{index + 1}</span>
            <div className="chat-timeline-card">
              <div className="chat-timeline-item-head">
                {item.time ? <span className="chat-timeline-time">{item.time}</span> : null}
                <strong>{item.title}</strong>
                {item.badge ? <span className="chat-timeline-badge">{item.badge}</span> : null}
              </div>
              {item.description ? <p className="chat-timeline-desc">{item.description}</p> : null}
              {item.points.length ? (
                <ul className="chat-timeline-points">
                  {item.points.map((point, pointIndex) => (
                    <li key={pointIndex}>{point}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

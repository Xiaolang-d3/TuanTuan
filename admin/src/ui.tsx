import { AlertDialog } from "@base-ui/react/alert-dialog";
import { Dialog } from "@base-ui/react/dialog";
import { ReactNode, useEffect, useRef, useState } from "react";
import { DailyUsagePoint } from "./api";

export type IconName = "overview" | "models" | "users" | "usage" | "settings" | "system" | "logout" | "refresh" | "plus" | "search" | "download";

const ICON_PATHS: Record<IconName, string> = {
  overview: "M3 3h7v7H3V3zm11 0h7v4h-7V3zM3 14h7v7H3v-7zm11-3h7v10h-7V11z",
  models: "M12 2L3 7l9 5 9-5-9-5zm-9 9l9 5 9-5M3 16l9 5 9-5",
  users: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm13 10v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75",
  usage: "M4 20V10m6 10V4m6 16v-7m6 7V8",
  settings: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm7.4-1.5a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.84 1 1.51 1H21a2 2 0 1 1 0 4h-.09c-.67 0-1.25.4-1.51 1z",
  system: "M4 6h16M4 12h16M4 18h16",
  logout: "M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4m7 14l5-5-5-5m5 5H9",
  refresh: "M21 12a9 9 0 1 1-2.64-6.36L21 8m0-5v5h-5",
  plus: "M12 5v14M5 12h14",
  search: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zm10 2l-4.35-4.35",
  download: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4m4-5l5 5 5-5m-5 5V3",
};

/** 品牌几何标识，纯内联矢量实现。 */
export function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 28 28" fill="none" aria-hidden="true">
      <rect width="28" height="28" rx="8" />
      <circle cx="10.5" cy="12" r="2.2" />
      <circle cx="17.5" cy="12" r="2.2" />
      <path d="M9.5 17.5c1.3 1.6 3 2.3 4.5 2.3s3.2-.7 4.5-2.3" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

/** 轻量内联矢量图标，避免外部图标请求并满足严格 CSP。 */
export function Icon({ name }: { name: IconName }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}

export type BadgeTone = "neutral" | "success" | "warning" | "danger" | "info";

/** 状态徽章组件。 */
export function StatusBadge({ tone = "neutral", children }: { tone?: BadgeTone; children: ReactNode }) {
  return <span className={`badge tone-${tone}`}>{children}</span>;
}

/** 指标概览卡片。 */
export function MetricCard({ label, value, hint, tone = "neutral" }: { label: string; value: ReactNode; hint?: string; tone?: BadgeTone }) {
  return (
    <article className={`metric-card tone-${tone}`}>
      <span className="metric-label">{label}</span>
      <strong className="metric-value">{value}</strong>
      {hint && <span className="metric-hint">{hint}</span>}
    </article>
  );
}

/** 列表或面板空状态提示。 */
export function EmptyState({ title, description, action }: { title: string; description?: string; action?: ReactNode }) {
  return (
    <div className="empty-state">
      <strong>{title}</strong>
      {description && <p className="muted">{description}</p>}
      {action}
    </div>
  );
}

/** 通用加载状态占位。 */
export function LoadingBlock({ text = "正在加载…" }: { text?: string }) {
  return <div className="loading-block" role="status">{text}</div>;
}

/** 顶部内联反馈提示条。 */
export function Banner({ tone, message, onClose }: { tone: "error" | "success"; message: string; onClose?: () => void }) {
  if (!message) return null;
  return (
    <div className={`banner banner-${tone}`} role={tone === "error" ? "alert" : "status"}>
      <span>{message}</span>
      {onClose && <button type="button" className="ghost small icon-btn" onClick={onClose} aria-label="关闭提示">✕</button>}
    </div>
  );
}

/**
 * 浮动 Toast 通知：长页面滚动后仍可见。成功消息 4.2 秒后自动消失；
 * 错误消息常驻到手动关闭，避免批量操作的失败明细还没读完就消失。
 */
export function Toast({ tone, message, onClose }: { tone: "error" | "success"; message: string; onClose: () => void }) {
  // 页面每次渲染都会传入新的 onClose，用 ref 保存最新值，避免计时器被反复重置。
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!message || tone === "error") return;
    const timer = window.setTimeout(() => closeRef.current(), 4200);
    return () => window.clearTimeout(timer);
  }, [message, tone]);

  if (!message) return null;
  return (
    <div className="toast-stack" role={tone === "error" ? "alert" : "status"}>
      <div className={`toast toast-${tone}`}>
        <span>{message}</span>
        <button type="button" className="ghost small icon-btn" onClick={onClose} aria-label="关闭通知">✕</button>
      </div>
    </div>
  );
}

type ChartMetric = "calls" | "tokens" | "cost";

/** 零依赖纯 SVG 每日趋势图：含参考线、刻度标注、指标切换与即时读数（无内联 style）。 */
export function UsageTrendChart({ points }: { points: DailyUsagePoint[] }) {
  const [metric, setMetric] = useState<ChartMetric>("calls");
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  if (!points.length) return null;
  const valueOf = (point: DailyUsagePoint) => {
    if (metric === "tokens") return point.input_tokens + point.output_tokens;
    if (metric === "cost") return point.cost_usd;
    return point.calls;
  };
  const maxValue = Math.max(metric === "cost" ? 0.0001 : 1, ...points.map(valueOf));
  const formatTick = (val: number) => {
    if (metric === "cost") return `$${val.toFixed(val >= 1 ? 2 : 4)}`;
    if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(1)}M`;
    if (val >= 1_000) return `${(val / 1_000).toFixed(1)}K`;
    return String(Math.round(val));
  };

  const width = 760;
  const height = 190;
  const leftPad = 56;
  const plotWidth = width - leftPad - 8;
  const plotHeight = 148;
  const topPad = 14;
  const step = plotWidth / points.length;
  const barWidth = Math.max(2, Math.min(22, step * 0.68));
  const firstDay = points[0]?.day ?? "";
  const midDay = points[Math.floor(points.length / 2)]?.day ?? "";
  const lastDay = points[points.length - 1]?.day ?? "";
  const activePoint = hoveredIdx !== null ? points[hoveredIdx] : points[points.length - 1];

  return (
    <div className="trend-wrap" onMouseLeave={() => setHoveredIdx(null)}>
      <div className="row">
        <div className="tabs" role="tablist" aria-label="趋势指标">
          <button type="button" role="tab" aria-selected={metric === "calls"} className={`tab-btn ${metric === "calls" ? "active" : ""}`} onClick={() => setMetric("calls")}>调用次数</button>
          <button type="button" role="tab" aria-selected={metric === "tokens"} className={`tab-btn ${metric === "tokens" ? "active" : ""}`} onClick={() => setMetric("tokens")}>Token</button>
          <button type="button" role="tab" aria-selected={metric === "cost"} className={`tab-btn ${metric === "cost" ? "active" : ""}`} onClick={() => setMetric("cost")}>费用</button>
        </div>
        <span className="spacer" />
        {activePoint && (
          <span className="muted num">
            {activePoint.day}：调用 {activePoint.calls} 次（失败 {activePoint.errors}）· Token {(activePoint.input_tokens + activePoint.output_tokens).toLocaleString()} · ${activePoint.cost_usd.toFixed(4)}
          </span>
        )}
      </div>

      <svg className="trend-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="平台每日调用趋势图">
        {[1, 0.5, 0].map((ratio) => {
          const y = topPad + Math.round(plotHeight * (1 - ratio));
          return (
            <g key={ratio}>
              <line x1={leftPad} y1={y} x2={width} y2={y} className={ratio === 0 ? "trend-axis" : "trend-grid"} />
              <text x={leftPad - 6} y={y + 4} textAnchor="end" className="trend-tick">{formatTick(maxValue * ratio)}</text>
            </g>
          );
        })}
        {points.map((point, index) => {
          const x = leftPad + index * step + (step - barWidth) / 2;
          const val = valueOf(point);
          const totalH = val > 0 ? Math.max(2, Math.round((val / maxValue) * plotHeight)) : 0;
          const errH = metric === "calls" && point.errors > 0 ? Math.max(2, Math.round((point.errors / maxValue) * plotHeight)) : 0;
          const okH = Math.max(0, totalH - errH);
          const okY = topPad + plotHeight - totalH;
          const errY = topPad + plotHeight - errH;
          return (
            <g key={point.day} onMouseEnter={() => setHoveredIdx(index)}>
              <title>{`${point.day}：调用 ${point.calls} 次，失败 ${point.errors} 次，Token ${(point.input_tokens + point.output_tokens).toLocaleString()}，费用 $${point.cost_usd.toFixed(4)}`}</title>
              <rect x={leftPad + index * step} y={topPad} width={step} height={plotHeight} className="trend-hit" />
              {okH > 0 && <rect x={x} y={okY} width={barWidth} height={okH} rx="2" className={hoveredIdx === index ? "trend-bar-ok active" : "trend-bar-ok"} />}
              {errH > 0 && <rect x={x} y={errY} width={barWidth} height={errH} rx="2" className="trend-bar-err" />}
            </g>
          );
        })}
      </svg>
      <div className="trend-labels muted">
        <span>{firstDay}</span>
        <span>{midDay !== firstDay && midDay !== lastDay ? midDay : ""}</span>
        <span>{lastDay}</span>
      </div>
    </div>
  );
}

/** 确认对话框：基于 Base UI AlertDialog，焦点陷阱与归还由库负责，打开时聚焦“取消”，执行中不可关闭。 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmText = "确认",
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  title: string;
  description: string;
  confirmText?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog.Root open={open} onOpenChange={(next) => { if (!next && !busy) onCancel(); }}>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="overlay-backdrop" />
        <AlertDialog.Viewport className="modal-viewport">
          <AlertDialog.Popup className="modal-card" initialFocus={cancelRef}>
            <AlertDialog.Title className="modal-title">{title}</AlertDialog.Title>
            <AlertDialog.Description className="muted">{description}</AlertDialog.Description>
            <div className="row end">
              <button ref={cancelRef} type="button" disabled={busy} onClick={onCancel}>取消</button>
              <button type="button" className={danger ? "danger-solid" : "primary-inline"} disabled={busy} onClick={onConfirm}>
                {busy ? "处理中…" : confirmText}
              </button>
            </div>
          </AlertDialog.Popup>
        </AlertDialog.Viewport>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

/** 居中模态弹窗：基于 Base UI Dialog，由库负责焦点陷阱、Escape 关闭与焦点归还。 */
export function Modal({ open, title, wide = false, onClose, children }: { open: boolean; title: string; wide?: boolean; onClose: () => void; children: ReactNode }) {
  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="overlay-backdrop" />
        <Dialog.Viewport className="modal-viewport">
          <Dialog.Popup className={wide ? "modal-card wide" : "modal-card"}>
            <Dialog.Title className="modal-title">{title}</Dialog.Title>
            {children}
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** 右侧详情抽屉：基于 Base UI Dialog，由库负责焦点陷阱、Escape 关闭与焦点归还。 */
export function Drawer({ open, title, onClose, children }: { open: boolean; title: string; onClose: () => void; children: ReactNode }) {
  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="overlay-backdrop" />
        <Dialog.Popup className="drawer">
          <div className="drawer-header">
            <Dialog.Title className="drawer-title">{title}</Dialog.Title>
            <span className="spacer" />
            <Dialog.Close className="ghost small icon-btn" aria-label="关闭详情">✕</Dialog.Close>
          </div>
          <div className="drawer-body">{children}</div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** 将后端 SQLite UTC 时间字符串格式化为本地可读时间。 */
export function formatTime(value: string): string {
  if (!value) return "-";
  const normalized = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString("zh-CN", { hour12: false });
}

/** 将 Unix 秒级时间戳格式化为本地可读时间，空值显示为“-”。 */
export function formatUnix(seconds: number | null): string {
  return seconds ? new Date(seconds * 1000).toLocaleString("zh-CN", { hour12: false }) : "-";
}

/** 格式化字节数为可读容量字符串。 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

import { downloadText } from "../features/chat/result-files";
import { useKeyboardHints } from "../hooks/useKeyboardHints";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent
} from "react";
import { ArrowDownUp, Code2, Download, Maximize2, Minimize2, Minus, Plus, RotateCcw } from "lucide-react";
import "./ChatWorkspaceMermaid.css";
import "./chat-rich-skeleton.css";

const MIN_SCALE = 0.6;
const MAX_SCALE = 2.0;
const SCALE_STEP = 0.2;
const MAX_INLINE_SVG_HEIGHT = 420;
const MIN_CARD_WIDTH = 340;
const CARD_HORIZONTAL_CHROME = 34;
const FLOWCHART_HEADER_PATTERN = /^(\s*(?:flowchart|graph)\s+)(TD|TB|BT|RL|LR)\b/im;
const EDGE_CONNECTOR_PATTERN = /-->|---|-\.->|==>/g;
const DIAGRAM_LABEL_RULES: Array<[RegExp, string]> = [
  [/^(?:flowchart|graph)\b/i, "流程图"],
  [/^sequenceDiagram\b/i, "时序图"],
  [/^stateDiagram(?:-v2)?\b/i, "状态图"],
  [/^erDiagram\b/i, "实体关系图"],
  [/^gantt\b/i, "甘特图"],
  [/^classDiagram\b/i, "类图"],
  [/^mindmap\b/i, "思维导图"],
  [/^pie\b/i, "饼图"]
];

export type FlowchartDirection = "TD" | "LR";

/** 识别 Mermaid 源码所属图表类型并返回中文标签。 */
export function detectDiagramLabel(source: string): string {
  const firstLine = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("%%"));
  if (!firstLine) return "图表";
  const matched = DIAGRAM_LABEL_RULES.find(([pattern]) => pattern.test(firstLine));
  return matched ? matched[1] : "图表";
}

export function detectFlowchartDirection(source: string): FlowchartDirection | null {
  const match = FLOWCHART_HEADER_PATTERN.exec(source);
  if (!match) return null;
  const dir = match[2].toUpperCase();
  return dir === "LR" || dir === "RL" ? "LR" : "TD";
}

export function shouldDefaultVertical(source: string): boolean {
  if (detectFlowchartDirection(source) !== "LR") return false;
  const edges = source.match(EDGE_CONNECTOR_PATTERN);
  return (edges?.length ?? 0) >= 4;
}

export function rewriteFlowchartDirection(source: string, direction: FlowchartDirection): string {
  return source.replace(FLOWCHART_HEADER_PATTERN, `$1${direction}`);
}

type MermaidStatus = "idle" | "loading" | "ready" | "error";

let initializedTheme: "light" | "dark" | null = null;
let mermaidLoadPromise: Promise<(typeof import("mermaid"))["default"]> | null = null;
let mermaidRenderQueue: Promise<void> = Promise.resolve();

function currentMermaidTheme(): "light" | "dark" {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

function mermaidConfigForTheme(theme: "light" | "dark") {
  const dark = theme === "dark";
  return {
    startOnLoad: false,
    securityLevel: "strict" as const,
    suppressErrorRendering: true,
    theme: "base" as const,
    fontFamily: 'Inter, "PingFang SC", "Microsoft YaHei", ui-sans-serif, system-ui, sans-serif',
    flowchart: {
      htmlLabels: false,
      curve: "basis" as const,
      padding: 10,
      nodeSpacing: 24,
      rankSpacing: 28,
      useMaxWidth: true
    },
    themeVariables: dark ? {
      fontSize: "13px",
      primaryColor: "#1e2430",
      primaryTextColor: "#f1f5f9",
      primaryBorderColor: "#3c485e",
      lineColor: "#64748b",
      secondaryColor: "#181d26",
      tertiaryColor: "#171c24",
      background: "transparent",
      mainBkg: "#1e2430",
      nodeBorder: "#3c485e",
      clusterBkg: "#181d26",
      clusterBorder: "#334155",
      edgeLabelBackground: "#171c24",
      edgeLabelColor: "#cbd5e1"
    } : {
      fontSize: "13px",
      primaryColor: "#ffffff",
      primaryTextColor: "#0f172a",
      primaryBorderColor: "#cbd5e1",
      lineColor: "#64748b",
      secondaryColor: "#f8fafc",
      tertiaryColor: "#f1f5f9",
      background: "transparent",
      mainBkg: "#ffffff",
      nodeBorder: "#cbd5e1",
      clusterBkg: "#f8fafc",
      clusterBorder: "#cbd5e1",
      edgeLabelBackground: "#ffffff",
      edgeLabelColor: "#475569"
    },
    themeCSS: [
      ".node rect, .node circle, .node ellipse, .node polygon, .node path { stroke-width: 1.5px; }",
      ".edgePath .path, .flowchart-link { stroke-width: 1.6px; }",
      ".node text, .nodeLabel { font-weight: 500; }",
      `.cluster-label text, .cluster-label span { font-weight: 600; fill: ${dark ? "#94a3b8" : "#475569"}; }`
    ].join(" ")
  };
}

function applyNodeAccent(shape: SVGElement, colors: { fill: string; stroke: string }) {
  shape.style.fill = colors.fill;
  shape.style.stroke = colors.stroke;
  shape.style.strokeWidth = "1.6px";
}

function parseNodeAxisPosition(node: SVGGElement, axis: "x" | "y"): number | null {
  const transform = node.getAttribute("transform");
  if (!transform) return null;
  const match = /translate\(\s*(-?\d+(?:\.\d+)?)(?:[\s,]+(-?\d+(?:\.\d+)?))?\s*\)/i.exec(transform);
  if (!match) return null;
  if (axis === "x") return Number(match[1]);
  return match[2] !== undefined ? Number(match[2]) : 0;
}

function resolveVisualEndpoints(nodes: SVGGElement[], direction: FlowchartDirection | null) {
  const axis = direction === "LR" ? "x" : "y";
  const positioned = nodes
    .map((node) => ({ node, pos: parseNodeAxisPosition(node, axis) }))
    .filter((entry): entry is { node: SVGGElement; pos: number } => entry.pos !== null)
    .sort((a, b) => a.pos - b.pos);

  if (positioned.length < 2) {
    return {
      startNode: nodes.length >= 2 ? nodes[0] : null,
      endNode: nodes.length >= 3 ? nodes[nodes.length - 1] : null
    };
  }

  const startNode = positioned[1].pos - positioned[0].pos > 4 ? positioned[0].node : null;
  const lastIndex = positioned.length - 1;
  const endNode = nodes.length >= 3 && positioned[lastIndex].pos - positioned[lastIndex - 1].pos > 4
    ? positioned[lastIndex].node
    : null;
  return { startNode, endNode };
}

function enhanceMermaidSvg(svg: SVGSVGElement, theme: "light" | "dark", direction: FlowchartDirection | null) {
  const viewBox = (svg.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  const viewBoxSize = viewBox.length === 4 && viewBox[2] > 0 && viewBox[3] > 0
    ? { width: viewBox[2], height: viewBox[3] }
    : null;
  if (viewBoxSize) {
    svg.setAttribute("width", String(Math.ceil(viewBoxSize.width)));
    svg.setAttribute("height", String(Math.ceil(viewBoxSize.height)));
  }
  svg.style.removeProperty("max-width");

  const dark = theme === "dark";
  svg.querySelectorAll<SVGRectElement>(".node rect.label-container, .node > rect").forEach((rect) => {
    const rx = Number(rect.getAttribute("rx") ?? "0");
    if (!rect.hasAttribute("rx") || Number.isNaN(rx) || rx < 8) {
      rect.setAttribute("rx", "10");
      rect.setAttribute("ry", "10");
    }
  });

  svg.querySelectorAll<SVGRectElement>(".cluster rect").forEach((rect) => {
    rect.setAttribute("rx", "14");
    rect.setAttribute("ry", "14");
    if (!rect.getAttribute("stroke-dasharray")) {
      rect.setAttribute("stroke-dasharray", "5 4");
    }
  });

  svg.querySelectorAll<SVGRectElement>(".edgeLabel rect").forEach((rect) => {
    rect.setAttribute("rx", "6");
    rect.setAttribute("ry", "6");
  });

  svg.querySelectorAll<SVGElement>(".edgePath path, .flowchart-link").forEach((path) => {
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
  });

  const nodes = Array.from(svg.querySelectorAll<SVGGElement>(".node"));
  const { startNode, endNode } = resolveVisualEndpoints(nodes, direction);
  const decisionColors = dark ? { fill: "#2d2417", stroke: "#d99b38" } : { fill: "#fffbeb", stroke: "#d97706" };
  const startColors = dark ? { fill: "#1e2944", stroke: "#6384f5" } : { fill: "#eef2ff", stroke: "#6366f1" };
  const endColors = dark ? { fill: "#162d26", stroke: "#34d399" } : { fill: "#ecfdf5", stroke: "#10b981" };

  nodes.forEach((node) => {
    const shape = node.querySelector<SVGElement>("polygon.label-container, .label-container, polygon, rect, circle, ellipse, path");
    if (!shape || shape.style.fill) return;
    if (shape.tagName.toLowerCase() === "polygon") {
      applyNodeAccent(shape, decisionColors);
      return;
    }
    if (node === startNode) {
      applyNodeAccent(shape, startColors);
      return;
    }
    if (node === endNode) {
      applyNodeAccent(shape, endColors);
    }
  });
  return viewBoxSize;
}

function loadMermaid() {
  if (!mermaidLoadPromise) {
    mermaidLoadPromise = import("mermaid")
      .then(({ default: mermaid }) => mermaid)
      .catch((error) => {
        mermaidLoadPromise = null;
        throw error;
      });
  }
  return mermaidLoadPromise;
}

function renderMermaid(id: string, source: string, theme: "light" | "dark") {
  const task = mermaidRenderQueue.then(async () => {
    const mermaid = await loadMermaid();
    if (initializedTheme !== theme) {
      mermaid.initialize(mermaidConfigForTheme(theme));
      initializedTheme = theme;
    }
    return mermaid.render(id, source);
  });
  mermaidRenderQueue = task.then(() => undefined, () => undefined);
  return task;
}

function sourceWithoutMarkdownNewline(source: string): string {
  return source.endsWith("\n") ? source.slice(0, -1) : source;
}

function computeFitCardWidth(size: { width: number; height: number }): number {
  const displayWidth = size.height > MAX_INLINE_SVG_HEIGHT
    ? Math.ceil(size.width * (MAX_INLINE_SVG_HEIGHT / size.height))
    : Math.ceil(size.width);
  return Math.max(MIN_CARD_WIDTH, displayWidth + CARD_HORIZONTAL_CHROME);
}

export function ChatWorkspaceMermaid({
  source: rawSource,
  streaming = false
}: {
  source: string;
  streaming?: boolean;
}) {
  const keyboardHints = useKeyboardHints();
  const source = sourceWithoutMarkdownNewline(rawSource);
  const diagramLabel = useMemo(() => detectDiagramLabel(source), [source]);
  const detectedDirection = useMemo(() => detectFlowchartDirection(source), [source]);
  const defaultDirection = useMemo<FlowchartDirection | null>(() => {
    if (!detectedDirection) return null;
    return shouldDefaultVertical(source) ? "TD" : detectedDirection;
  }, [detectedDirection, source]);
  const [directionOverride, setDirectionOverride] = useState<{ source: string; direction: FlowchartDirection } | null>(null);
  const activeDirection = directionOverride?.source === source ? directionOverride.direction : defaultDirection;
  const renderedSource = useMemo(() => (
    activeDirection && detectedDirection ? rewriteFlowchartDirection(source, activeDirection) : source
  ), [source, activeDirection, detectedDirection]);

  const reactId = useId();
  const containerId = `chat-mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const containerRef = useRef<HTMLDivElement>(null);
  const renderAttemptRef = useRef(0);
  const [status, setStatus] = useState<MermaidStatus>("idle");
  const [copied, setCopied] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">(currentMermaidTheme);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [fullscreen, setFullscreen] = useState(false);
  const [fitCardWidth, setFitCardWidth] = useState<number | null>(null);
  const [touchControlsOpen, setTouchControlsOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ x: number; y: number; originX: number; originY: number } | null>(null);

  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(currentMermaidTheme()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    function onFullscreenChange() {
      setFullscreen(document.fullscreenElement === rootRef.current);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      if (document.fullscreenElement === rootRef.current) return;
      setFullscreen(false);
    }
    document.addEventListener("fullscreenchange", onFullscreenChange);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  useEffect(() => {
    if (!touchControlsOpen) return;
    function onDocumentPointerDown(event: PointerEvent) {
      if (rootRef.current?.contains(event.target as Node)) return;
      setTouchControlsOpen(false);
    }
    document.addEventListener("pointerdown", onDocumentPointerDown);
    return () => document.removeEventListener("pointerdown", onDocumentPointerDown);
  }, [touchControlsOpen]);

  useEffect(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, [renderedSource]);

  useEffect(() => {
    const container = containerRef.current;
    let cancelled = false;

    container?.replaceChildren();
    setCopied(false);
    setFitCardWidth(null);
    setTouchControlsOpen(false);

    if (streaming || !renderedSource.trim()) {
      setStatus("idle");
      return () => {
        cancelled = true;
        container?.replaceChildren();
      };
    }

    setStatus("loading");
    const attempt = ++renderAttemptRef.current;

    void renderMermaid(`${containerId}-render-${attempt}`, renderedSource, theme)
      .then(({ svg, bindFunctions }) => {
        if (cancelled || !containerRef.current) return;
        containerRef.current.innerHTML = svg;
        const renderedSvg = containerRef.current.querySelector("svg");
        const size = renderedSvg ? enhanceMermaidSvg(renderedSvg, theme, activeDirection) : null;
        setFitCardWidth(size ? computeFitCardWidth(size) : null);
        bindFunctions?.(containerRef.current);
        setStatus("ready");
      })
      .catch(() => {
        if (cancelled) return;
        containerRef.current?.replaceChildren();
        setStatus("error");
      });

    return () => {
      cancelled = true;
      container?.replaceChildren();
    };
  }, [containerId, renderedSource, streaming, theme]);

  async function copySource() {
    try {
      await navigator.clipboard.writeText(source);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  function setScaleClamped(next: number) {
    setScale(Math.min(MAX_SCALE, Math.max(MIN_SCALE, Number(next.toFixed(2)))));
  }

  function resetView() {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }

  async function toggleFullscreen() {
    const node = rootRef.current;
    if (document.fullscreenElement === node) {
      await document.exitFullscreen?.();
      setFullscreen(false);
      return;
    }
    if (fullscreen) {
      setFullscreen(false);
      return;
    }
    if (node && typeof node.requestFullscreen === "function") {
      try {
        await node.requestFullscreen();
        if (document.fullscreenElement === node) {
          setFullscreen(true);
          return;
        }
      } catch {
        // Fall back to in-app overlay when native fullscreen is blocked.
      }
    }
    setFullscreen(true);
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (status !== "ready" || event.button !== 0) return;
    if (event.pointerType === "touch") setTouchControlsOpen(true);
    if ((event.target as HTMLElement).closest("button")) return;
    dragRef.current = { x: event.clientX, y: event.clientY, originX: offset.x, originY: offset.y };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag) return;
    setOffset({
      x: drag.originX + event.clientX - drag.x,
      y: drag.originY + event.clientY - drag.y
    });
  }

  function onPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
  }

  function onWheel(event: ReactWheelEvent<HTMLDivElement>) {
    if (status !== "ready" || (!event.ctrlKey && !event.metaKey)) return;
    event.preventDefault();
    setScaleClamped(scale + (event.deltaY < 0 ? SCALE_STEP : -SCALE_STEP));
  }

  const fitCardStyle = !fullscreen && status === "ready" && fitCardWidth !== null
    ? ({ "--chat-mermaid-fit-width": `${fitCardWidth}px` } as CSSProperties)
    : undefined;

  return (
    <>
      {fullscreen && document.fullscreenElement !== rootRef.current ? (
        <button className="chat-mermaid-backdrop" type="button" aria-label="关闭全屏背景" onClick={() => void toggleFullscreen()} />
      ) : null}
      <div
        ref={rootRef}
        className={`chat-mermaid is-${streaming ? "pending" : status}${touchControlsOpen ? " is-controls-open" : ""}${fullscreen ? " is-fullscreen" : ""}`}
        style={fitCardStyle}
        data-testid="mermaid-diagram"
      >
        {streaming ? (
          <div className="chat-skeleton" data-skeleton="mermaid">
            <div className="chat-skeleton-toolbar" aria-hidden="true">
              <span className="chat-skeleton-shimmer chat-skeleton-pill" style={{ width: "64px" }} />
              <span className="chat-skeleton-shimmer chat-skeleton-pill" style={{ width: "110px" }} />
            </div>
            <div className="chat-skeleton-mermaid-body" aria-hidden="true">
              <span className="chat-skeleton-shimmer chat-skeleton-mermaid-node" />
              <span className="chat-skeleton-mermaid-link" />
              <div className="chat-skeleton-mermaid-branches">
                <span className="chat-skeleton-shimmer chat-skeleton-mermaid-node" style={{ width: "92px" }} />
                <span className="chat-skeleton-shimmer chat-skeleton-mermaid-node" style={{ width: "92px" }} />
              </div>
              <span className="chat-skeleton-mermaid-link" />
              <span className="chat-skeleton-shimmer chat-skeleton-mermaid-node" />
            </div>
            <div className="chat-skeleton-status" role="status">图表生成中，完成后显示…</div>
          </div>
        ) : (
          <>
            <div className="chat-mermaid-downloads">
              <div className="chat-mermaid-meta">
                <span className="chat-mermaid-badge">{diagramLabel}</span>
              </div>
              <div className="chat-mermaid-toolbar-actions">
                <div className="chat-mermaid-export-actions">
                  <button type="button" aria-label="下载源码" title="下载源码" onClick={() => downloadText(source, "图表.mmd")}>
                    <Code2 size={13} aria-hidden="true" />
                  </button>
                  <button type="button" aria-label="下载 SVG" title="下载 SVG" disabled={status !== "ready"} onClick={() => { const svg = containerRef.current?.querySelector("svg"); if (svg) downloadText(new XMLSerializer().serializeToString(svg), "图表.svg", "image/svg+xml"); }}>
                    <Download size={13} aria-hidden="true" />
                  </button>
                </div>
                {activeDirection ? (
                  <button
                    type="button"
                    className="chat-mermaid-direction-btn"
                    disabled={status !== "ready"}
                    aria-label={activeDirection === "TD" ? "切换为横向流程图" : "切换为纵向流程图"}
                    onClick={() => setDirectionOverride({
                      source,
                      direction: activeDirection === "TD" ? "LR" : "TD"
                    })}
                  >
                    <ArrowDownUp size={13} aria-hidden="true" />
                    <span>{activeDirection === "TD" ? "横向" : "纵向"}</span>
                  </button>
                ) : null}
                <button type="button" disabled={status !== "ready"} onClick={() => setScaleClamped(scale - SCALE_STEP)} aria-label="缩小"><Minus size={14} /></button>
                <span className="chat-mermaid-scale" aria-live="polite">{Math.round(scale * 100)}%</span>
                <button type="button" disabled={status !== "ready"} onClick={() => setScaleClamped(scale + SCALE_STEP)} aria-label="放大"><Plus size={14} /></button>
                <button type="button" disabled={status !== "ready"} onClick={resetView} aria-label="复位视图"><RotateCcw size={14} /></button>
                <button type="button" disabled={status !== "ready"} onClick={() => void toggleFullscreen()} aria-label={fullscreen ? "退出全屏" : "全屏展示"}>
                  {fullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                </button>
              </div>
            </div>
            <div
              className="chat-mermaid-viewport"
              title={keyboardHints ? "拖动平移 · 双击复位 · Ctrl+滚轮缩放" : "拖动平移 · 双击复位"}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
              onWheel={onWheel}
              onDoubleClick={(event) => {
                if (status === "ready" && !(event.target as HTMLElement).closest("button")) resetView();
              }}
            >
              <div
                className="chat-mermaid-stage"
                style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})` }}
              >
                <div
                  ref={containerRef}
                  id={containerId}
                  className="chat-mermaid-canvas"
                  role="img"
                  aria-label="Mermaid 图表"
                />
              </div>
            </div>
            {status === "loading" ? <div className="chat-mermaid-pending" role="status">正在绘制图表…</div> : null}
            {status === "error" ? (
              <div className="chat-mermaid-fallback" role="alert">
                <div className="chat-mermaid-fallback-header">
                  <span>
                    <strong>暂时无法显示这张图</strong>
                    <small>图表源码可能不完整或语法不受支持。</small>
                  </span>
                  <button type="button" onClick={() => void copySource()}>
                    {copied ? "已复制" : "复制源码"}
                  </button>
                </div>
                <pre><code className="language-mermaid">{source}</code></pre>
              </div>
            ) : null}
          </>
        )}
      </div>
    </>
  );
}

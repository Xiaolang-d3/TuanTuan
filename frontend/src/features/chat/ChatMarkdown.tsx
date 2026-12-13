import { WorkbenchContext, fingerprint } from "./workbench";
import { Children, createContext, isValidElement, memo, useContext, useEffect, useMemo, useRef, useState, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronUp, Code2, Copy, Download, ExternalLink, Eye, GitCompareArrows, WrapText, PanelRightOpen } from "lucide-react";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import { remarkLocalCitations } from "./remark-local-citations";
import { remarkMathExpressions } from "./remark-math-expressions";
import { LocalCitation, LocalCitationContext } from "./LocalCitation";
import type { LocalEvidence } from "./local-evidence";
import { MathExpression } from "./MathExpression";
import { MarkdownTable } from "./MarkdownTable";
import { MarkdownImageLightbox } from "./MarkdownImageLightbox";
import { ChatWorkspaceMermaid } from "../../components/ChatWorkspaceMermaid";
import { ChatWorkspaceMindmap } from "../../components/ChatWorkspaceMindmap";
import { ChatWorkspaceChart } from "../../components/ChatWorkspaceChart";
import { ChatWorkspaceCards } from "../../components/ChatWorkspaceCards";
import { ChatWorkspaceChoices, QuickReplyContext } from "../../components/ChatWorkspaceChoices";
import { ChatWorkspaceTimeline } from "../../components/ChatWorkspaceTimeline";
import { isMermaidMindmap } from "../../components/mindmap-source";
import { downloadText, codeFilename } from "./result-files";
import { highlightCodeLines, normalizeHighlightLanguage } from "./code-highlight";
import "./markdown-reader.css";
import "./chat-tables.css";
import "./code-highlight.css";
import "./math-render.css";

export { QuickReplyContext };

export type WebSource = {
  title: string;
  url: string;
  domain?: string;
  snippet?: string;
  content?: string;
  published_at?: string;
};

function childrenToText(children: ReactNode): string {
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(childrenToText).join("");
  if (isValidElement<{ children?: ReactNode }>(children)) return childrenToText(children.props.children);
  return "";
}

export function sourceDomain(source: Pick<WebSource, "url" | "domain" | "title">): string {
  return source.domain || source.url.replace(/^https?:\/\//, "").split("/")[0] || source.title;
}

function faviconHost(domain: string): string | null {
  try {
    const host = domain.includes("://") ? new URL(domain).hostname : domain.split("/")[0];
    const normalized = host.replace(/^www\./i, "").toLowerCase();
    return normalized.includes(".") ? normalized : null;
  } catch {
    return null;
  }
}

export function SourceFavicon({ domain, title }: { domain: string; title: string }) {
  const host = faviconHost(domain);
  const letter = (domain || title).slice(0, 1).toUpperCase();
  const [failed, setFailed] = useState(false);
  if (host && !failed) {
    return (
      <span className="web-source-icon" aria-hidden="true">
        <img
          src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=32`}
          alt=""
          width={16}
          height={16}
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      </span>
    );
  }
  return <span className="web-source-icon" aria-hidden="true">{letter}</span>;
}

function canonicalCitationUrl(value: string): string {
  try {
    const parsed = new URL(value.trim());
    const path = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}${parsed.search}`;
  } catch {
    return value.trim().replace(/\/+$/, "");
  }
}

function formatPublishedDate(raw?: string): string {
  const value = raw?.trim();
  if (!value) return "";
  const iso = /^\d{4}-\d{2}-\d{2}/.exec(value);
  return iso ? iso[0] : value.slice(0, 20);
}

function CitationLink({
  href,
  sources,
  children,
  onOpenSource
}: {
  href?: string;
  sources: WebSource[];
  children?: ReactNode;
  onOpenSource?: (index: number) => void;
}) {
  const anchorRef = useRef<HTMLAnchorElement>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [popoverRect, setPopoverRect] = useState<{ left: number; top: number; bottom: number; width: number } | null>(null);

  useEffect(() => () => {
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
  }, []);

  useEffect(() => {
    if (!popoverRect) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setPopoverRect(null);
    }
    function onScroll() {
      setPopoverRect(null);
    }
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [popoverRect]);

  const label = childrenToText(children);
  if (!href || !/^https?:\/\//i.test(href)) {
    return <a href={href} target="_blank" rel="noreferrer">{children}</a>;
  }
  const index = sources.findIndex((source) => canonicalCitationUrl(source.url) === canonicalCitationUrl(href));
  if (sources.length && index < 0) {
    return <a href={href} target="_blank" rel="noreferrer">{children}</a>;
  }
  const source = index >= 0 ? sources[index] : undefined;
  const title = source?.title || label || href;
  const domain = sourceDomain(source ?? { title, url: href });
  const letter = (domain || title).slice(0, 1).toUpperCase();
  const citationNo = index >= 0 ? index + 1 : null;
  const rawExcerpt = (source?.snippet || source?.content || "").replace(/\s+/g, " ").trim();
  const excerpt = rawExcerpt.length > 220 ? `${rawExcerpt.slice(0, 220)}…` : rawExcerpt;
  const published = formatPublishedDate(source?.published_at);

  function cancelClose() {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }

  function scheduleClose() {
    cancelClose();
    closeTimerRef.current = setTimeout(() => setPopoverRect(null), 120);
  }

  function openPreview(checkPointer: boolean) {
    if (checkPointer && window.matchMedia?.("(pointer: coarse)")?.matches) return;
    cancelClose();
    const el = anchorRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setPopoverRect({ left: rect.left, top: rect.top, bottom: rect.bottom, width: rect.width });
  }

  const popoverHalf = 160;
  const clampedLeft = popoverRect
    ? Math.min(Math.max(popoverRect.left + popoverRect.width / 2, popoverHalf + 12), Math.max(popoverHalf + 12, window.innerWidth - popoverHalf - 12))
    : 0;
  const placement = popoverRect && popoverRect.top < 156 ? "below" : "above";
  const popoverTop = popoverRect ? (placement === "above" ? popoverRect.top - 8 : popoverRect.bottom + 8) : 0;

  return (
    <>
      <a
        ref={anchorRef}
        className="md-citation"
        href={href}
        target="_blank"
        rel="noreferrer"
        aria-label={citationNo ? `来源 ${citationNo}：${title}` : `来源：${title}`}
        onMouseEnter={() => openPreview(true)}
        onMouseLeave={scheduleClose}
        onFocus={() => openPreview(false)}
        onBlur={scheduleClose}
        onClick={citationNo && onOpenSource ? (event) => {
          event.preventDefault();
          setPopoverRect(null);
          event.currentTarget.focus({ preventScroll: true });
          onOpenSource(index);
        } : undefined}
      >
        <span className="md-citation-badge">{citationNo ?? letter}</span>
        <span className="sr-only">{title} {domain}</span>
      </a>
      {popoverRect ? createPortal(
        <div
          className="md-citation-popover"
          role="tooltip"
          data-placement={placement}
          style={{ left: `${clampedLeft}px`, top: `${popoverTop}px` }}
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
        >
          <div className="md-citation-popover-meta">
            <SourceFavicon domain={domain} title={title} />
            <span className="md-citation-popover-domain">{domain.replace(/^www\./i, "")}</span>
            {published ? <span className="md-citation-popover-date">{published}</span> : null}
          </div>
          <strong className="md-citation-popover-title">{title}</strong>
          {excerpt ? <p className="md-citation-popover-excerpt">{excerpt}</p> : null}
          <div className="md-citation-popover-actions">
            {citationNo && onOpenSource ? (
              <button
                type="button"
                onClick={() => {
                  setPopoverRect(null);
                  onOpenSource(index);
                }}
              >
                查看完整来源
              </button>
            ) : (
              <a href={href} target="_blank" rel="noreferrer">
                <span>打开原文</span>
                <ExternalLink size={12} aria-hidden="true" />
              </a>
            )}
          </div>
        </div>,
        document.body
      ) : null}
    </>
  );
}

export type MarkdownImageLoader = (src: string, signal: AbortSignal) => Promise<Blob>;
const MarkdownRenderContext = createContext<{ sources: WebSource[]; localEvidence: LocalEvidence[]; streaming: boolean; onOpenSource?: (index: number) => void; imageLoader?: MarkdownImageLoader; allowRemoteImages?: boolean }>({
  sources: [],
  localEvidence: [],
  streaming: false
});

function MarkdownLinkRenderer({ children, href }: { children?: ReactNode; href?: string }) {
  const { sources, onOpenSource } = useContext(MarkdownRenderContext);
  return <CitationLink href={href} sources={sources} onOpenSource={onOpenSource}>{children}</CitationLink>;
}

function MarkdownSpanRenderer({ node, children, ...props }: ComponentPropsWithoutRef<"span"> & ExtraProps) {
  const { localEvidence, streaming } = useContext(MarkdownRenderContext);
  const citationLoaders = useContext(LocalCitationContext);
  const mathExpr = node?.properties?.["data-math-expr"];
  if (typeof mathExpr === "string") {
    const mathDisplay = node?.properties?.["data-math-display"] === "block" ? "block" : "inline";
    return <MathExpression expr={mathExpr} display={mathDisplay} streaming={streaming} />;
  }
  const citationId = node?.properties?.["data-local-citation"];
  if (typeof citationId !== "string") return <span {...props}>{children}</span>;
  const evidence = localEvidence.find(item => item.citation_id === citationId);
  if (evidence && citationLoaders) return <LocalCitation key={evidence.citation_id} evidence={evidence} loaders={citationLoaders} />;
  return <span className="md-local-citation-unverified" title={evidence ? "当前页面暂不支持原文预览" : "没有与此标记对应的已核验证据"}>{evidence ? "本地来源" : streaming ? "核对来源中…" : "引用未核对"}</span>;
}

const RICH_CODE_LANGUAGES = new Set(["mermaid", "chart", "echarts", "tuantuan-chart", "cards", "choices", "options", "timeline"]);

function codeLanguage(className?: string): string {
  return className?.match(/language-([^\s]+)/)?.[1]?.toLowerCase() ?? "";
}

function MarkdownCodeRenderer({
  children,
  className,
  node: _node,
  ...props
}: ComponentPropsWithoutRef<"code"> & ExtraProps) {
  const { streaming } = useContext(MarkdownRenderContext);
  const lang = codeLanguage(className);
  if (lang === "mermaid") {
    const source = childrenToText(children);
    return isMermaidMindmap(source)
      ? <ChatWorkspaceMindmap source={source} streaming={streaming} />
      : <ChatWorkspaceMermaid source={source} streaming={streaming} />;
  }
  if (lang === "chart" || lang === "echarts" || lang === "tuantuan-chart") {
    return <ChatWorkspaceChart source={childrenToText(children)} streaming={streaming} />;
  }
  if (lang === "cards") {
    return <ChatWorkspaceCards source={childrenToText(children)} streaming={streaming} />;
  }
  if (lang === "choices" || lang === "options") {
    return <ChatWorkspaceChoices source={childrenToText(children)} streaming={streaming} />;
  }
  if (lang === "timeline") {
    return <ChatWorkspaceTimeline source={childrenToText(children)} streaming={streaming} />;
  }
  return <code className={className} {...props}>{children}</code>;
}

type DiffLineKind = "addition" | "deletion" | "metadata";

function diffLineKinds(lines: string[], language: string): (DiffLineKind | undefined)[] {
  const explicit = /^(?:diff|patch)$/i.test(language);
  const hasFileHeaders = lines.some((line, index) => /^---\s+\S/.test(line) && /^\+\+\+\s+\S/.test(lines[index + 1] ?? ""));
  const hunkPattern = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
  const hasHunk = lines.some(line => hunkPattern.test(line));
  if (!explicit && !(language === "代码" && hasFileHeaders && hasHunk)) return [];

  let oldRemaining = 0;
  let newRemaining = 0;
  return lines.map((line, index) => {
    const hunk = hunkPattern.exec(line);
    if (hunk) {
      oldRemaining = Number(hunk[1] ?? 1);
      newRemaining = Number(hunk[2] ?? 1);
      return "metadata";
    }
    if (line === "\\ No newline at end of file") return "metadata";
    if (hasHunk && (oldRemaining > 0 || newRemaining > 0)) {
      if (line.startsWith("+") && newRemaining > 0) { newRemaining--; return "addition"; }
      if (line.startsWith("-") && oldRemaining > 0) { oldRemaining--; return "deletion"; }
      if (line.startsWith(" ")) { oldRemaining--; newRemaining--; }
      return;
    }
    if ((/^---\s+\S/.test(line) && /^\+\+\+\s+\S/.test(lines[index + 1] ?? "")) ||
        (/^\+\+\+\s+\S/.test(line) && /^---\s+\S/.test(lines[index - 1] ?? "")) ||
        /^(?:diff --git |index [0-9a-f]+\.\.[0-9a-f]+|(?:new|deleted) file mode |(?:old|new) mode |(?:rename|copy) (?:from|to) )/.test(line)) return "metadata";
    if (!hasHunk && line.length > 1) {
      if (line.startsWith("+")) return "addition";
      if (line.startsWith("-")) return "deletion";
    }
  });
}

/** 将网页或 SVG 源码包装为隔离预览的页面内容。 */
export function buildSandboxSrcDoc(source: string, lang: string): string {
  if (lang === "svg") {
    return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:12px;min-height:100%;box-sizing:border-box;display:grid;place-items:center;background:#fff;}svg{max-width:100%;height:auto;}</style></head><body>${source}</body></html>`;
  }
  if (/<!doctype\s+html|<html[\s>]/i.test(source)) return source;
  return `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:12px;font-family:system-ui,-apple-system,sans-serif;}</style></head><body>${source}</body></html>`;
}

function MarkdownPreRenderer({
  children,
  node,
  ...props
}: ComponentPropsWithoutRef<"pre"> & ExtraProps) {
  const openDesk = useContext(WorkbenchContext);
  const renderedChildren = Children.toArray(children);
  const child = renderedChildren.length === 1 && isValidElement<{ className?: string; children?: ReactNode }>(renderedChildren[0])
    ? renderedChildren[0]
    : null;
  const code = node?.children[0];
  const meta = code?.type === "element" ? code.data?.meta : undefined;
  // 只读取围栏明确给出的文件名，不从代码内容猜测。
  const filename = typeof meta === "string" ? meta.match(/(?:^|\s)filename=["']?([^"'\s]+)/)?.[1] : undefined;
  const richBlock = RICH_CODE_LANGUAGES.has(codeLanguage(child?.props.className));
  const source = childrenToText(child?.props.children ?? children);
  const language = child?.props.className?.match(/language-([^\s]+)/)?.[1] ?? "代码";
  const [expanded, setExpanded] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [previewMode, setPreviewMode] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState("");
  const copyRequest = useRef(0);
  useEffect(() => {
    setCopyFeedback("");
    setPreviewMode(false);
    return () => { copyRequest.current++; };
  }, [source]);
  const { streaming } = useContext(MarkdownRenderContext);
  const trimmedSource = source.replace(/\n$/, "");
  const lines = source ? trimmedSource.split("\n") : [];
  const kinds = diffLineKinds(lines, language);
  const canHighlight = !streaming && kinds.length === 0 && lines.length > 0 && lines.length <= 1000 && normalizeHighlightLanguage(language) !== null;
  const highlightKey = `${language}\0${trimmedSource}`;
  const [highlighted, setHighlighted] = useState<{ key: string; lines: string[] } | null>(null);
  useEffect(() => {
    if (!canHighlight) return;
    let cancelled = false;
    void highlightCodeLines(trimmedSource, language).then((result) => {
      if (!cancelled && result) setHighlighted({ key: highlightKey, lines: result });
    });
    return () => { cancelled = true; };
  }, [canHighlight, highlightKey, trimmedSource, language]);

  if (richBlock) return children;

  async function copyCode() {
    const request = ++copyRequest.current;
    let feedback = "已复制";
    try { await navigator.clipboard.writeText(source); }
    catch { feedback = "复制失败，请重试"; }
    if (copyRequest.current === request) setCopyFeedback(feedback);
  }
  // 流式输出期间跳过逐行拆行与 diff 正则扫描，避免长代码块每帧触发大量 <span> diff。
  if (streaming) {
    return <div className="chat-code-block">
      <div className="chat-code-toolbar">
        {filename && <strong className="code-filename">{filename}</strong>}
        <span className="chat-code-language"><Code2 size={15} aria-hidden="true" />{language}</span>
        <div className="chat-code-actions">
          <button type="button" disabled onClick={() => downloadText(source, codeFilename(language), "text/plain")}><Download size={14} aria-hidden="true" />下载代码</button>
          <button type="button" onClick={() => void copyCode()}>{copyFeedback === "已复制" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{copyFeedback || "复制"}</button>
        </div>
      </div>
      <pre {...props} tabIndex={0} aria-label="代码内容" className="chat-code-scroll">
        <code className={child?.props.className ? `${child.props.className} chat-code-streaming` : "chat-code-streaming"}>{source}</code>
      </pre>
      <span className="sr-only" role="status">{copyFeedback}</span>
    </div>;
  }

  const activeHighlightedLines = highlighted && highlighted.key === highlightKey && highlighted.lines.length === lines.length
    ? highlighted.lines
    : null;
  const previewLang = language.toLowerCase();
  const isPreviewable = !streaming && kinds.length === 0 && (previewLang === "html" || previewLang === "htm" || previewLang === "svg");
  const showPreview = isPreviewable && previewMode;
  const long = lines.length > 24;
  return <div className={`chat-code-block${showPreview ? " is-previewing" : ""}`}>
    <div className="chat-code-toolbar">
      {filename && <strong className="code-filename">{filename}</strong>}
      <span className="chat-code-language">{kinds.length ? <GitCompareArrows size={15} aria-hidden="true" /> : <Code2 size={15} aria-hidden="true" />}{language === "代码" && kinds.length ? "diff" : language}</span>
      <div className="chat-code-actions">
        {isPreviewable ? (
          <button type="button" aria-pressed={previewMode} onClick={() => setPreviewMode((v) => !v)}>
            {previewMode ? <Code2 size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
            <span>{previewMode ? "查看源码" : "实时预览"}</span>
          </button>
        ) : null}
        {!showPreview ? (
          <button type="button" aria-pressed={wrapped} onClick={() => setWrapped((v) => !v)}>
            <WrapText size={14} aria-hidden="true" />
            <span>{wrapped ? "取消换行" : "自动换行"}</span>
          </button>
        ) : null}
        {openDesk && !streaming && <button type="button" aria-label="分屏编辑代码" onClick={e => openDesk({
          id: "code-" + e.currentTarget.closest(".message")?.getAttribute("data-message-id") + fingerprint(source),
          title: filename?.split(/[\\/]/).pop() || (language === "svg" ? "代码.svg" : codeFilename(language)), language, kind: "code", text: source
        })}><PanelRightOpen size={14} />编辑</button>}
        <button type="button" disabled={streaming} onClick={() => downloadText(source, codeFilename(language), "text/plain")}><Download size={14} aria-hidden="true" />下载代码</button>
        <button type="button" onClick={() => void copyCode()}>{copyFeedback === "已复制" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{copyFeedback || "复制"}</button>
      </div>
    </div>
    {showPreview ? (
      <div className="chat-code-preview-wrap">
        <iframe
          className="chat-code-preview-frame"
          title={`${previewLang.toUpperCase()} 沙箱预览`}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          srcDoc={buildSandboxSrcDoc(source, previewLang)}
        />
      </div>
    ) : (
      <>
        <pre
          {...props}
          tabIndex={0}
          aria-label="代码内容"
          className={`chat-code-scroll${long && !expanded && !streaming ? " is-collapsed" : ""}${wrapped ? " is-wrapped" : ""}`}
        >
          <code className={child?.props.className}>{lines.map((line, index) => {
            const trailing = index < lines.length - 1 || source.endsWith("\n") ? "\n" : "";
            return (
              <span key={index} className="chat-code-line" data-diff-kind={kinds[index]}>
                <span className="chat-code-line-number" data-line-number={index + 1} aria-hidden="true" />
                {activeHighlightedLines ? (
                  <span
                    className="chat-code-line-content"
                    dangerouslySetInnerHTML={{ __html: `${activeHighlightedLines[index]}${trailing}` }}
                  />
                ) : (
                  <span className="chat-code-line-content">{line}{trailing}</span>
                )}
              </span>
            );
          })}</code>
        </pre>
        {long && !streaming ? <button className="chat-code-expand" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}{expanded ? "收起代码" : `展开完整代码（${lines.length} 行）`}</button> : null}
      </>
    )}
    <span className="sr-only" role="status">{copyFeedback}</span>
  </div>;
}

function MarkdownTableRenderer({ node: _node, ...props }: ComponentPropsWithoutRef<"table"> & ExtraProps) {
  const { streaming } = useContext(MarkdownRenderContext);
  return <MarkdownTable streaming={streaming} {...props} />;
}

const MARKDOWN_COMPONENTS: Components = {
  blockquote: ({ node: _node, children, ...props }) => (
    <blockquote {...props} className={/^核心结论/.test(childrenToText(children).trim()) ? "answer-takeaway" : undefined}>{children}</blockquote>
  ),
  p: ({ node: _node, children, ...props }) => (
    <p {...props}>
      {/* 翻译工具可能替换文本节点。段落更新时让 React 移除外层元素。 */}
      {Children.map(children, (child) => typeof child === "string" ? <span>{child}</span> : child)}
    </p>
  ),
  span: MarkdownSpanRenderer,
  a: MarkdownLinkRenderer,
  code: MarkdownCodeRenderer,
  pre: MarkdownPreRenderer,
  img: MarkdownImage,
  table: MarkdownTableRenderer,
};

function MarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const [failed, setFailed] = useState(false);
  const [localUrl, setLocalUrl] = useState("");
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  const { imageLoader, allowRemoteImages = true } = useContext(MarkdownRenderContext);
  const local = Boolean(src && /^(?:assets|resources)\/[a-f0-9]{32}\.(png|jpg|webp)$/.test(src));
  useEffect(() => {
    setFailed(false);
    setTrigger(null);
  }, [src]);
  useEffect(() => {
    setLocalUrl("");
    if (!local || !src || !imageLoader) return;
    const abort = new AbortController();
    let url = "";
    void imageLoader(src, abort.signal).then(blob => {
      if (abort.signal.aborted) return;
      url = URL.createObjectURL(blob); setLocalUrl(url);
    }).catch(() => { if (!abort.signal.aborted) setFailed(true); });
    return () => { abort.abort(); if (url) URL.revokeObjectURL(url); };
  }, [src, local, imageLoader]);
  if (local) {
    if (failed) return <span role="alert">图片读取失败</span>;
    if (!localUrl) return <span role="status">正在读取图片…</span>;
    return (
      <>
        <button type="button" className="chat-markdown-image" title="点击放大预览" onClick={event => setTrigger(event.currentTarget)}>
          <img src={localUrl} alt={alt || "生成图片"} />
        </button>
        {trigger ? <MarkdownImageLightbox trigger={trigger} onClose={() => setTrigger(null)} /> : null}
      </>
    );
  }
  if (!allowRemoteImages) return <span role="alert">图片不属于文档资源清单</span>;
  if (!src || !/^https?:\/\//i.test(src)) return <span>{alt || "图片地址不可用"}</span>;
  if (failed) {
    return (
      <a className="chat-markdown-image" href={src} target="_blank" rel="noopener noreferrer" title="打开原图">
        <span>图片加载失败，打开原图{alt ? `：${alt}` : ""}</span>
      </a>
    );
  }
  return (
    <>
      <button type="button" className="chat-markdown-image" title="点击放大预览" onClick={event => setTrigger(event.currentTarget)}>
        <img src={src} alt={alt || "图片"} loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
      </button>
      {trigger ? <MarkdownImageLightbox trigger={trigger} onClose={() => setTrigger(null)} /> : null}
    </>
  );
}

const EMPTY_SOURCES: WebSource[] = [];
const EMPTY_EVIDENCE: LocalEvidence[] = [];
const REMARK_PLUGINS = [remarkGfm, remarkLocalCitations, remarkMathExpressions];
const REFERENCE_LINK_PATTERN = /^ {0,3}\[[^\]]+\]:/m;
const FENCE_OPEN_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_PATTERN = /^ {0,3}(`{3,}|~{3,})\s*$/;
const BLOCK_CONTINUATION_PATTERN = /^(?: {2,}|\t| {0,3}(?:[-*+]|\d+[.)])\s| {0,3}>)/;

/**
 * 在流式输出时将已封口的顶层 Markdown 段落拆成独立块，避免每帧对前文重复解析。
 */
function splitStreamingMarkdownBlocks(source: string): string[] {
  if (!source.trim() || REFERENCE_LINK_PATTERN.test(source)) return [source];
  const lines = source.split("\n");
  const blocks: string[] = [];
  let start = 0;
  let hasContent = false;
  let fenceChar = "";
  let fenceLength = 0;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (fenceChar) {
      hasContent = true;
      const close = FENCE_CLOSE_PATTERN.exec(line);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLength) {
        fenceChar = "";
        fenceLength = 0;
      }
      continue;
    }
    const open = FENCE_OPEN_PATTERN.exec(line);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      hasContent = true;
      fenceChar = open[1][0];
      fenceLength = open[1].length;
      continue;
    }
    if (line.trim() !== "") {
      hasContent = true;
      continue;
    }
    if (!hasContent) continue;
    let nextNonBlank = index + 1;
    while (nextNonBlank < lines.length && lines[nextNonBlank].trim() === "") nextNonBlank++;
    if (nextNonBlank >= lines.length || BLOCK_CONTINUATION_PATTERN.test(lines[nextNonBlank])) continue;
    blocks.push(lines.slice(start, nextNonBlank).join("\n"));
    start = nextNonBlank;
    hasContent = false;
    index = nextNonBlank - 1;
  }
  blocks.push(lines.slice(start).join("\n"));
  return blocks;
}

const MarkdownBlock = memo(function MarkdownBlock({ content }: { content: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      skipHtml
      components={MARKDOWN_COMPONENTS}
    >
      {content}
    </ReactMarkdown>
  );
});

export const MarkdownContent = memo(function MarkdownContent({
  children,
  sources = EMPTY_SOURCES,
  localEvidence = EMPTY_EVIDENCE,
  streaming = false,
  onOpenSource,
  imageLoader,
  allowRemoteImages = true
}: {
  children: string;
  sources?: WebSource[];
  localEvidence?: LocalEvidence[];
  streaming?: boolean;
  onOpenSource?: (index: number) => void;
  imageLoader?: MarkdownImageLoader;
  allowRemoteImages?: boolean;
}) {
  const renderContext = useMemo(
    () => ({ sources, localEvidence, streaming, onOpenSource, imageLoader, allowRemoteImages }),
    [sources, localEvidence, streaming, onOpenSource, imageLoader, allowRemoteImages]
  );
  const blocks = useMemo(() => (streaming ? splitStreamingMarkdownBlocks(children) : [children]), [children, streaming]);
  return (
    <div className="message-markdown">
      <MarkdownRenderContext.Provider value={renderContext}>
        {blocks.map((block, index) => (
          <MarkdownBlock key={index} content={block} />
        ))}
      </MarkdownRenderContext.Provider>
    </div>
  );
});

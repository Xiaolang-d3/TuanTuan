import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { previewRelay } from "./previewRelay";
import { MousePointer2, Terminal, Trash2, Monitor, Tablet, Smartphone, Play, Square, RotateCw, AlertCircle } from "lucide-react";
import { buildSandboxSrcDoc, MarkdownContent } from "./ChatMarkdown";
import type { SourceFile, Studio } from "./CodeProject";

const sizes = [0, 768, 375];
const devices = [Monitor, Tablet, Smartphone];

function entryPoint(files: SourceFile[], file: SourceFile) {
  if (/\.(html?|svg)$/i.test(file.name)) return file;
  return files.find(f => /^index\.html?$/i.test(f.name)) ?? files.find(f => /\.html?$/i.test(f.name));
}

/** 只解析项目内相对资源，上级引用不能越过 ZIP 根目录。 */
export function resolveReference(entry: string, ref: string) {
  if (/^(?:[a-z]+:|\/\/)/i.test(ref)) return "";
  const parts = ref.startsWith("/") ? [] : entry.split("/").slice(0, -1);
  for (const part of ref.split(/[?#]/)[0].split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.pop()) return "";
      continue;
    }
    parts.push(part);
  }
  return parts.join("/");
}

/** 在惰性模板中解析相对引用，只把项目内 CSS 和 JS 内联到隔离文档。 */
export function previewDocument(files: SourceFile[], entry: SourceFile, run: boolean) {
  const source = buildSandboxSrcDoc(entry.text, /\.svg$/i.test(entry.name) ? "svg" : "html");
  const template = document.createElement("template");
  // 模板内文档不会发起资源加载，保留原文档的 head/body 属性。
  const doc = template.content.ownerDocument.implementation.createHTMLDocument("");
  doc.documentElement.innerHTML = source;
  doc.querySelectorAll("base,meta[http-equiv],iframe,object,embed").forEach(el => el.remove());
  const index = new Map(files.map(f => [f.name, f.text]));
  doc.querySelectorAll("link[href],script[src]").forEach(el => {
    const script = el.localName === "script";
    const ref = el.getAttribute(script ? "src" : "href") ?? "";
    const path = resolveReference(entry.name, ref);
    const code = index.get(path);
    if (code === undefined || !path.toLowerCase().endsWith(script ? ".js" : ".css")) return el.remove();
    if (script) {
      el.setAttribute("src", "data:text/javascript;charset=utf-8," + encodeURIComponent(code + "\n//# sourceURL=" + encodeURIComponent(path)));
      return;
    }
    const style = doc.createElement("style");
    style.textContent = code.replace(/<\/style/gi, "<\\/style");
    el.replaceWith(style);
  });
  const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src data: blob:; script-src " + (run ? "'unsafe-inline' data:" : "'none'");
  const relay = run ? previewRelay : "";
  return '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="' + policy + '">' + relay + doc.head.innerHTML + "</head>" + doc.body.outerHTML + "</html>";
}

/** 静态预览默认禁用脚本，用户运行时仍隔离来源和网络资源。 */
export function CodePreview({ studio, text }: { studio: Studio; text: string }) {
  const [logs, setLogs] = useState<{level: string; message: string}[]>([]);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [pick, setPick] = useState(false);
  const [run, setRun] = useState(false);
  const [size, setSize] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [issue, setIssue] = useState<{ file: SourceFile; line: number; message: string }>();
  const [snapshot, setSnapshot] = useState({ files: studio.files, text });
  useEffect(() => {
    const timer = setTimeout(() => setSnapshot({ files: studio.files, text }), 260);
    return () => clearTimeout(timer);
  }, [studio.files, text]);
  const files = useMemo(() => snapshot.files.map(f => f.id === studio.file.id ? { ...f, text: snapshot.text } : f), [snapshot, studio.file.id]);
  const entry = entryPoint(files, files.find(f => f.id === studio.file.id)!);
  const src = useMemo(() => entry && previewDocument(files, entry, run), [files, entry, run]);
  useEffect(() => {
    if (!viewport.current) return;
    const observer = new ResizeObserver(([rect]) => setWidth(rect.contentRect.width));
    observer.observe(viewport.current);
    return () => observer.disconnect();
  }, [!!entry]);
  useLayoutEffect(() => {
    // 防抖快照可能重建文件对象，只有实际重载 iframe 才清除上次错误。
    setIssue(undefined);
    setLogs([]);
    setPick(false);
  }, [src, refresh]);
  useLayoutEffect(() => {
    if (!run || !entry) return;
    function receive({ source, data }: MessageEvent) {
      if (source !== frame.current?.contentWindow || !data) return;
      if (data.kind === "studio-element" && pick && typeof data.selector === "string" && typeof data.text === "string" &&
          typeof data.tag === "string" && /^[a-z][a-z0-9-]{0,48}$/.test(data.tag) && Number.isSafeInteger(data.index)) {
        setPick(false);
        const html = entry!.text;
        const match = Array.from(html.matchAll(new RegExp("<" + data.tag + "(?=[\\s/>])", "gi")))[data.index];
        const line = match ? html.slice(0, match.index).split("\n").length : 1;
        studio.locate(entry!.id, line, "调整元素 " + data.selector.slice(0, 120) + "「" + data.text.slice(0, 80) + "」：", true);
        return;
      }
      if (typeof data.message !== "string") return;
      const message = data.message.slice(0, 500);
      if (data.kind === "studio-log" && ["log", "info", "warn", "error"].includes(data.level)) {
        setLogs(prev => [...prev.slice(-99), {level: data.level, message}]);
        return;
      }
      if (data.kind !== "studio-error" ||
        typeof data.file !== "string" || !Number.isSafeInteger(data.line) || data.line < 1) return;
      const file = files.find(f => data.file === encodeURIComponent(f.name) || data.file.endsWith("/" + encodeURIComponent(f.name))) ?? entry!;
      setLogs(prev => [...prev.slice(-99), {level: "error", message}]);
      setIssue({ file, message: data.message.slice(0, 300), line: data.line });
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [run, entry, files, pick, studio]);
  if (!entry) return <article><MarkdownContent allowRemoteImages={false}>{"~~~~" + studio.file.name.split(".").pop() + "\n" + text + "\n~~~~"}</MarkdownContent></article>;
  const scale = size && width ? Math.min(1, width / size) : 1;
  return <section className="studio-preview" aria-label="实时预览">
    <div className="studio-controls">
      {devices.map((Icon, i) => {
        const label = ["自适应", "平板 768px", "手机 375px"][i];
        return <button key={label} type="button" title={label} aria-label={label} aria-pressed={size === sizes[i]} onClick={() => setSize(sizes[i])}><Icon /></button>;
      })}
      <span>{size || Math.round(width)} px</span>
      {run && <>
        <button type="button" aria-label="选取页面元素" title="选取页面元素" aria-pressed={pick} onClick={() => {
          frame.current!.contentWindow!.postMessage({ kind: "studio-pick", enabled: !pick }, "*");
          setPick(!pick);
        }}><MousePointer2 /></button>
        <button type="button" aria-label="控制台" title="控制台" aria-expanded={consoleOpen} onClick={() => setConsoleOpen(!consoleOpen)}><Terminal />{logs.length}</button>
      </>}
      <button type="button" aria-label="刷新预览" title="刷新预览" onClick={() => setRefresh(v => v + 1)}><RotateCw /></button>
      <button type="button" aria-pressed={run} onClick={() => setRun(!run)}>{run ? <><Square />停止 JS</> : <><Play />运行 JS</>}</button>
    </div>
    <div ref={viewport}>
      <iframe ref={frame} key={String(run) + refresh} sandbox={run ? "allow-scripts" : ""} referrerPolicy="no-referrer" title="网页预览" srcDoc={src}
        style={{ width: size || "100%", height: 100 / scale + "%", transform: "scale(" + scale + ")" }} />
    </div>
    {pick && <small className="studio-picking">点击页面元素，定位到 HTML 并填写修改要求</small>}
    {run && consoleOpen && <div className="studio-console" aria-label="运行日志" role="log">
      <button type="button" aria-label="清空控制台" onClick={() => setLogs([])}><Trash2 size={14} /></button>
      {!logs.length && <span>暂无输出</span>}
      {logs.map((log, i) => <div key={i} data-level={log.level}>{log.level}　{log.message}</div>)}
    </div>}
    {issue && <button type="button" className="studio-error" onClick={() => studio.locate(issue.file.id, issue.line, issue.message)}>
      <AlertCircle />{issue.file.name}:{issue.line} · {issue.message} · 定位并准备修复</button>}
  </section>;
}

import { ChevronLeft, ChevronRight, Minus, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  getDocument,
  GlobalWorkerOptions,
  TextLayer,
  type PDFDocumentProxy,
  type RenderTask
} from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.mjs?url";
import { excerptRange } from "../chat/local-evidence";
import "./pdf-reader.css";

GlobalWorkerOptions.workerSrc = workerUrl;
// Vite emits these files locally with hashed URLs. Documents and supporting
// fonts/CMaps never leave the application's origin for a public PDF CDN.
const assets = {
  ...import.meta.glob<string>("/node_modules/pdfjs-dist/cmaps/*.bcmap", {
    eager: true,
    query: "?url",
    import: "default"
  }),
  ...import.meta.glob<string>("/node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}", {
    eager: true,
    query: "?url",
    import: "default"
  }),
  ...import.meta.glob<string>("/node_modules/pdfjs-dist/wasm/*.wasm", { eager: true, query: "?url", import: "default" })
};
class LocalBinaryDataFactory {
  async fetch({ filename }: { kind: string; filename: string }) {
    const url = Object.entries(assets).find(([path]) => path.endsWith(`/${filename}`))?.[1];
    if (!url) throw new Error("PDF supporting asset unavailable");
    const response = await fetch(url);
    if (!response.ok) throw new Error("PDF supporting asset unavailable");
    return new Uint8Array(await response.arrayBuffer());
  }
}

// PDF.js 将一行拆成多个文本节点。按整页偏移截取交集，保留每个节点的原始排版。
function markExcerpt(runs: HTMLElement[], excerpt: string) {
  const range = excerptRange(runs.map(run => run.textContent).join(""), excerpt);
  if (!range) return false;
  let offset = 0;
  for (const run of runs) {
    const text = run.textContent || "";
    const start = Math.max(0, range.start - offset);
    const end = Math.min(text.length, range.end - offset);
    offset += text.length;
    if (start >= end) continue;
    const mark = document.createElement("mark");
    mark.textContent = text.slice(start, end);
    run.replaceChildren(text.slice(0, start), mark, text.slice(end));
  }
  return true;
}

/** 显示 bytes 对应的 PDF，以 title 标注页面，仅在 initialPage 唯一匹配 excerpt 时高亮。 */
export default function PdfReader({ bytes, title, initialPage = 1, excerpt }: { bytes: Uint8Array; title: string; initialPage?: number; excerpt?: string }) {
  const layerHost = useRef<HTMLDivElement>(null);
  const [location, setLocation] = useState("");
  const [document, setDocument] = useState<PDFDocumentProxy | null>(null);
  const [page, setPage] = useState(1),
    [zoom, setZoom] = useState(1),
    [width, setWidth] = useState(0);
  const [error, setError] = useState(""),
    [rendering, setRendering] = useState(true);
  const canvas = useRef<HTMLCanvasElement>(null),
    frame = useRef<HTMLDivElement>(null);
  const targetPage = useRef(initialPage);
  targetPage.current = initialPage;
  useEffect(() => {
    let active = true;
    setDocument(null);
    setError("");
    setPage(1);
    setZoom(1);
    const task = getDocument({ data: bytes.slice(), useWorkerFetch: false, BinaryDataFactory: LocalBinaryDataFactory });
    void task.promise
      .then((pdf) => {
        if (active) { setDocument(pdf); setPage(Math.max(1, Math.min(pdf.numPages, Math.trunc(targetPage.current) || 1))); }
      })
      .catch(() => {
        if (active) setError("PDF 无法显示，请下载原文件检查，或查看 AI 读取内容。");
      });
    return () => {
      active = false;
      void task.destroy();
    };
  }, [bytes]);
  useEffect(() => {
    if (document) setPage(Math.max(1, Math.min(document.numPages, Math.trunc(initialPage) || 1)));
  }, [document, initialPage]);
  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const measure = () => setWidth(Math.min(820, Math.max(100, element.clientWidth - 32)));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (frame.current) frame.current.scrollTop = 0;
  }, [page]);
  useEffect(() => {
    if (!document || !width || !canvas.current) return;
    let active = true,
      task: RenderTask | undefined;
    const host = layerHost.current;
    let layer: TextLayer | undefined;
    setLocation("");
    setRendering(true);
    setError("");
    void document
      .getPage(page)
      .then(async (pdfPage) => {
        if (!active || !canvas.current) return;
        const natural = pdfPage.getViewport({ scale: 1 });
        const viewport = pdfPage.getViewport({ scale: (width / natural.width) * zoom });
        const element = canvas.current,
          density = Math.min(window.devicePixelRatio || 1, 2);
        element.width = Math.floor(viewport.width * density);
        element.height = Math.floor(viewport.height * density);
        element.style.width = `${viewport.width}px`;
        element.style.height = `${viewport.height}px`;
        task = pdfPage.render({
          canvas: element,
          viewport,
          transform: density === 1 ? undefined : [density, 0, 0, density, 0, 0]
        });
        await task.promise;
        if (!active || !excerpt || !host) return;
        if (initialPage < 1 || initialPage > document.numPages) {
          setLocation("原文件中没有引用页，请核对提取文字。");
          return;
        }
        if (page !== initialPage) return;
        // 扫描件或文本层解析失败时保留画布，仅提示页码。
        const fallback = `仅定位到第 ${page} 页，未能唯一匹配摘录。`;
        try {
          const textContentSource = await pdfPage.getTextContent();
          if (!active) return;
          const container = host.ownerDocument.createElement("div");
          container.className = "fl-pdf-text";
          container.style.setProperty("--total-scale-factor", String(viewport.scale * viewport.userUnit));
          host.append(container);
          layer = new TextLayer({ container, textContentSource, viewport });
          await layer.render();
          if (!active) return;
          if (!markExcerpt(layer.textDivs, excerpt)) {
            setLocation(fallback);
            return;
          }
          setLocation(`已在第 ${page} 页高亮摘录。`);
          container.querySelector("mark")?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        } catch {
          if (active) setLocation(fallback);
        }
      })
      .catch((reason) => {
        if (active && reason?.name !== "RenderingCancelledException") setError("这一页无法显示，可下载原文件查看。");
      })
      .finally(() => {
        if (active) setRendering(false);
      });
    return () => {
      active = false;
      task?.cancel();
      layer?.cancel();
      host?.replaceChildren();
    };
  }, [document, page, width, zoom, initialPage, excerpt]);
  return (
    <div className="fl-pdf-reader">
      <nav className="fl-pdf-controls" aria-label="PDF 阅读控制">
        <button
          type="button"
          aria-label="上一页"
          disabled={!document || page <= 1}
          onClick={() => setPage((current) => current - 1)}
        >
          <ChevronLeft size={17} />
        </button>
        <span aria-live="polite">
          {page} / {document?.numPages || "—"}
        </span>
        <button
          type="button"
          aria-label="下一页"
          disabled={!document || page >= document.numPages}
          onClick={() => setPage((current) => current + 1)}
        >
          <ChevronRight size={17} />
        </button>
        <button
          type="button"
          aria-label="缩小 PDF"
          disabled={zoom <= 0.5}
          onClick={() => setZoom((current) => Math.max(0.5, current - 0.25))}
        >
          <Minus size={16} />
        </button>
        <button type="button" aria-label="适应宽度" onClick={() => setZoom(1)}>
          {Math.round(zoom * 100)}%
        </button>
        <button
          type="button"
          aria-label="放大 PDF"
          disabled={zoom >= 3}
          onClick={() => setZoom((current) => Math.min(3, current + 0.25))}
        >
          <Plus size={16} />
        </button>
      </nav>
      {location && <p className="fl-pdf-location" role="status">{location}</p>}
      <div ref={frame} className="fl-pdf-pages" role="region" aria-label="PDF 页面" tabIndex={0}
        onKeyDown={event => {
          if (!document || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          setPage(current => Math.max(1, Math.min(document.numPages, current + (event.key === "ArrowLeft" ? -1 : 1))));
        }}>
        {error && (
          <p role="alert" className="fl-empty">
            {error}
          </p>
        )}
        {!error && (!document || rendering) && (
          <p className="fl-pdf-status" role="status">
            正在显示 PDF…
          </p>
        )}
        <div className="fl-pdf-sheet" hidden={Boolean(error)}>
          <canvas ref={canvas} role="img" aria-label={`${title}，第 ${page} 页`} />
          <div ref={layerHost} aria-hidden="true" />
        </div>
      </div>
    </div>
  );
}

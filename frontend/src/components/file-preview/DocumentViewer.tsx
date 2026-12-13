import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import type { WordDocument, WordParagraph, WordRun } from "./docx-reader";
import "./document-viewer.css";

const PdfReader = lazy(() => import("../../features/library/PdfReader"));
const MarkdownReader = lazy(() => import("./PreviewMarkdown"));
export type DocumentFormat = "pdf" | "word" | "markdown" | "text" | "file";
export type PreviewFormat = DocumentFormat | "image";
export function previewFormat(name: string, mime = ""): PreviewFormat {
  const ext = name.split(".").at(-1)?.toLowerCase();
  if (["png", "jpg", "jpeg", "webp", "gif", "bmp"].includes(ext ?? "") || mime.startsWith("image/")) return "image";
  if (ext === "pdf" || mime === "application/pdf") return "pdf";
  if (ext === "docx" || mime.includes("wordprocessingml")) return "word";
  if (ext === "md" || mime === "text/markdown") return "markdown";
  if (ext === "txt" || mime.startsWith("text/")) return "text";
  return "file";
}
const MAX_PDF = 64 * 1024 * 1024;
const MAX_TEXT = 2 * 1024 * 1024;
type ReadResult = { kind: "pdf"; bytes: Uint8Array } | { kind: "word"; document: WordDocument } | { kind: "markdown" | "text" | "word-fallback"; text: string };
function readBytes(file: Blob): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === "function") return file.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });
}
async function readText(file: Blob) {
  if (file.size > MAX_TEXT) throw new Error("文件过大，无法直接预览，请下载原件查看。");
  // Some original-file adapters expose text() instead of arrayBuffer().
  if (typeof file.arrayBuffer !== "function" && typeof file.text === "function") return file.text();
  const bytes = await readBytes(file);
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return new TextDecoder("gb18030").decode(bytes); }
}
async function readDocument(file: Blob, format: DocumentFormat, signal: AbortSignal, fallbackText?: string): Promise<ReadResult> {
  if (format === "pdf") {
    if (file.size > MAX_PDF) throw new Error("PDF 过大，请下载原件查看。");
    return { kind: "pdf", bytes: new Uint8Array(await readBytes(file)) };
  }
  if (format === "word") {
    try {
      const { readWordDocument } = await import("./docx-reader");
      return { kind: "word", document: await readWordDocument(file, signal) };
    } catch (error) {
      if (signal.aborted) throw error;
      if (fallbackText) return { kind: "word-fallback", text: fallbackText.slice(0, MAX_TEXT) };
      throw new Error("暂时无法预览此 Word 文档，请下载原件查看。");
    }
  }
  if (format === "text" || format === "markdown") return { kind: format, text: await readText(file) };
  throw new Error("此格式暂不支持在线预览，请下载原件查看。");
}

function WordView({ document }: { document: WordDocument }) {
  const [resource, setResource] = useState<{ document: WordDocument; urls: Map<string, string> } | null>(null);
  const urls = resource?.document === document ? resource.urls : new Map<string, string>();
  useEffect(() => {
    const next = new Map<string, string>(), shared = new Map<Blob, string>();
    for (const [id, image] of document.images) {
      const url = shared.get(image) ?? URL.createObjectURL(image);
      shared.set(image, url);
      next.set(id, url);
    }
    setResource({ document, urls: next });
    return () => { for (const url of shared.values()) URL.revokeObjectURL(url); };
  }, [document]);
  function runContent(run: WordRun, index: number) {
    if (run.image) return urls.has(run.image) ? <img key={index} src={urls.get(run.image)} alt="文档内嵌图片" /> : null;
    return <span key={index} style={{ fontWeight: run.bold ? 650 : undefined, fontStyle: run.italic ? "italic" : undefined, textDecoration: run.underline ? "underline" : undefined }}>{run.text}</span>;
  }
  function paragraph(p: WordParagraph, index: number) {
    const body = <>{p.list ? "• " : null}{p.runs.map(runContent)}</>;
    const style = { textAlign: p.align };
    if (p.title) return <h1 className="unified-reader-document-title" key={index} style={style}>{body}</h1>;
    if (p.heading === 1) return <h2 key={index} style={style}>{body}</h2>;
    if (p.heading === 2) return <h3 key={index} style={style}>{body}</h3>;
    if (p.heading) return <h4 key={index} style={style}>{body}</h4>;
    return <p key={index} style={style}>{p.runs.length ? body : "\u00a0"}</p>;
  }
  return <article className="unified-reader-paper unified-reader-word">
    {document.blocks.length ? document.blocks.map((block, i) => block.kind === "paragraph" ? paragraph(block, i) : <div key={i} className="unified-reader-table"><table><tbody>{block.rows.map((row, j) => <tr key={j}>{row.map((cell, k) => <td key={k}>{cell.map(paragraph)}</td>)}</tr>)}</tbody></table></div>) : <p>文档没有可显示的正文。</p>}
  </article>;
}

type Props = { file: Blob; format: DocumentFormat; title: string; fallbackText?: string; markdownRenderer?: (text: string) => ReactNode };
/** Common document content; callers own the modal, permissions and transfer actions. */
export function DocumentViewer({ file, format, title, fallbackText, markdownRenderer }: Props) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ file: Blob; format: DocumentFormat; attempt: number; data?: ReadResult; error?: string } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void readDocument(file, format, controller.signal, fallbackText).then(data => {
      if (!controller.signal.aborted) setResult({ file, format, attempt, data });
    }).catch(error => {
      if (!controller.signal.aborted) setResult({ file, format, attempt, error: error instanceof Error ? error.message : "文件无法预览。" });
    });
    return () => controller.abort();
  }, [file, format, fallbackText, attempt]);
  const current = result?.file === file && result.format === format && result.attempt === attempt ? result : null;
  const status = <p className="unified-reader-status" role="status">正在打开文件…</p>;
  const data = current?.data;
  return <div className={`unified-reader is-${format}`} aria-busy={!current}>
    {!current ? status : current.error ? <div className="unified-reader-status"><p role="alert">{current.error}</p><button type="button" onClick={() => setAttempt(n => n + 1)}>重试</button></div> : data?.kind === "pdf" ? <Suspense fallback={status}><PdfReader bytes={data.bytes} title={title} /></Suspense> : data?.kind === "word" ? <WordView document={data.document} /> : data?.kind === "markdown" ? <article className="unified-reader-paper unified-reader-markdown">{markdownRenderer ? markdownRenderer(data.text || "文件没有文字内容。") : <Suspense fallback={status}><MarkdownReader text={data.text || "文件没有文字内容。"} /></Suspense>}</article> : data?.kind === "text" || data?.kind === "word-fallback" ? <article className="unified-reader-paper">{data.kind === "word-fallback" && <p className="unified-reader-note">当前显示提取的文字内容，完整排版请下载原文件查看。</p>}<pre>{data.text || "文件没有文字内容。"}</pre></article> : null}
  </div>;
}

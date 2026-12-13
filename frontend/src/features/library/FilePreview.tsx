import { useCallback, useEffect, useRef, useState } from "react";
import type { LibrarySourceDetail } from "../../types";
import { MarkdownContent } from "../chat/ChatMarkdown";
import { isLocalEvidence } from "../chat/local-evidence";
import { DocumentViewer, previewFormat } from "../../components/file-preview/DocumentViewer";

export function FilePreview({
  source,
  mode,
  loadOriginal,
  loadAsset
}: {
  source: LibrarySourceDetail;
  mode: "original" | "text";
  loadOriginal?: (source: LibrarySourceDetail, signal?: AbortSignal) => Promise<Blob>;
  loadAsset?: (sourceId: number, assetId: string, signal?: AbortSignal) => Promise<Blob>;
}) {
  const [resource, setResource] = useState<{ sourceId: number; format: ReturnType<typeof previewFormat>; url?: string; original?: Blob; error?: string } | null>(null);
  const loader = useRef(loadOriginal);
  loader.current = loadOriginal;
  const format = previewFormat(source.original_filename, source.mime_type);
  const canRender = format !== "file";
  const archivedSources = (source.metadata?.chat_archive as { sources?: unknown[] } | undefined)?.sources;
  const localEvidence = Array.isArray(archivedSources) ? archivedSources.filter(isLocalEvidence) : [];
  const imageLoader = useCallback(async (src: string, signal: AbortSignal) => {
    const id = src.match(/^assets\/([a-f0-9]{32})\.(png|jpg|webp)$/)?.[1];
    if (!id || !loadAsset) throw new Error("图片读取暂不可用");
    return loadAsset(source.id, id, signal);
  }, [source.id, loadAsset]);
  useEffect(() => {
    setResource(null);
    if (mode !== "original" || !source.file_available || !canRender || !loader.current) return;
    const controller = new AbortController();
    let objectUrl = "";
    void loader.current(source, controller.signal).then(blob => {
      if (controller.signal.aborted) return;
      if (format === "image") { objectUrl = URL.createObjectURL(blob); setResource({ sourceId: source.id, format, url: objectUrl }); }
      else setResource({ sourceId: source.id, format, original: blob });
    }).catch(reason => { if (!controller.signal.aborted) setResource({ sourceId: source.id, format, error: reason instanceof Error ? reason.message : "原文件读取失败" }); });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [source.id, source.file_available, canRender, format, mode]);
  if (mode === "text") return (
    <article className="fl-text-page">
      <small>{source.privacy_mode === "original" ? "模型可读取原文" : "模型读取脱敏文本"}</small>
      <pre>{(source.privacy_mode === "original" ? source.content : source.redacted_content) ||
        (source.mime_type.startsWith("image/") || source.mime_type.startsWith("video/") ? "暂无可读取文字，可添加文字说明。" : "暂无可读取文字，可编辑正文补充。")}</pre>
    </article>
  );
  if (canRender && source.file_available) {
    const current = resource?.sourceId === source.id && resource.format === format ? resource : null;
    const { error, url, original } = current ?? {};
    if (error) return <p role="alert" className="fl-empty">{error}</p>;
    if (format === "image" ? !url : !original) return <p role="status" className="fl-empty">正在加载原文件…</p>;
    if (format === "image") return <img className="fl-image" src={url} alt={source.title} />;
    // Keep archive-local images/citations working through the existing authenticated loader.
    // Do not substitute AI-corrected/redacted text for the original document.
    return <DocumentViewer file={original!} format={format} title={source.title} markdownRenderer={format === "markdown" && loadAsset ? text => <MarkdownContent localEvidence={localEvidence} imageLoader={imageLoader} allowRemoteImages={false}>{text}</MarkdownContent> : undefined} />;
  }
  if (source.file_available) return <div className="fl-empty"><h3>下载原文件查看</h3><p>可切换到“AI 读取内容”查看提取文字。</p></div>;
  return <article className="fl-text-page"><pre>{source.content || "暂无提取文字，原文件仍可下载。"}</pre></article>;
}

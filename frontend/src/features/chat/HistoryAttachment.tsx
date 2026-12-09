import { createContext, useContext, useEffect, useRef, useState } from "react";
import { FileText, ImagePlus } from "lucide-react";
import { ImageGenerationProgress } from "./ImageGenerationProgress";
import type { AttachmentTransferActions, ChatAttachment, ChatWorkspaceProps } from "./types";
import "./results.css";

export const AttachmentThumbnailContext = createContext<ChatWorkspaceProps["onLoadAttachmentThumbnail"]>(undefined);
export const AttachmentActionsContext = createContext<AttachmentTransferActions | null>(null);

/** 展示历史附件或生成图的缩略图。
 * @param props.onPreviewReadyChange 生成图的实际预览元素加载成功或失败时，报告对应的资产 ID 和状态。
 */
export function HistoryAttachment({ attachment, onPreview, variant = "attachment", onPreviewReadyChange }: {
  attachment: ChatAttachment; onPreview: () => void; variant?: "attachment" | "generated";
  onPreviewReadyChange?: (id: string, ready: boolean) => void;
}) {
  const loader = useContext(AttachmentThumbnailContext);
  const transferActions = useContext(AttachmentActionsContext);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [url, setUrl] = useState("");
  const [loadedUrl, setLoadedUrl] = useState("");
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);
  useEffect(() => {
    if (attachment.kind !== "image" || !loaderRef.current) return;
    if (typeof IntersectionObserver === "undefined") { setVisible(true); return; }
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect(); } }, { rootMargin: "240px" });
    if (ref.current) observer.observe(ref.current);
    return () => observer.disconnect();
  }, [attachment.id, attachment.kind]);
  useEffect(() => {
    if (!visible || !loaderRef.current || attachment.kind !== "image") return;
    const abort = new AbortController();
    let objectUrl = "";
    setUrl(""); setFailed(false);
    void loaderRef.current(attachment, abort.signal).then(async blob => {
      if (abort.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      if (variant === "generated" && typeof Image.prototype.decode === "function") {
        const image = new Image();
        image.src = objectUrl;
        await image.decode();
      }
      if (!abort.signal.aborted) setUrl(objectUrl);
    }).catch(() => { if (!abort.signal.aborted) setFailed(true); });
    return () => { abort.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [attachment.id, attachment.kind, visible, attempt, variant]);
  const imageAttachment = attachment.kind === "image" && variant !== "generated";
  const hasImageSource = Boolean(url && !failed);
  // 解码完成后仍需等待页面上的 img 加载，才能交付预览。
  const hasThumbnail = hasImageSource && (variant !== "generated" || loadedUrl === url);
  const preparingPreview = variant === "generated" && attachment.kind === "image" && loader && !hasThumbnail && !failed;
  const showTransferActions = variant === "attachment" && transferActions !== null && attachment.origin !== "generated";

  async function saveToFiles() {
    if (saving || !transferActions) return;
    setSaving(true);
    try {
      await transferActions.onSaveToFiles(attachment);
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }
  const placeholder = preparingPreview && attachment.width && attachment.height ? {
    width: Math.min(400, attachment.width, 320 * attachment.width / attachment.height),
    aspectRatio: attachment.width / attachment.height,
  } : undefined;
  return <div className={variant === "generated" ? "generated-image-preview" : `chat-history-attachment${attachment.kind === "image" ? " is-image" : ""}`} ref={ref}
    style={placeholder ? { width: placeholder.width } : undefined}>
    <button type="button" onClick={onPreview} disabled={Boolean(preparingPreview)} aria-label={`预览 ${attachment.original_filename}`}
      style={placeholder ? { aspectRatio: placeholder.aspectRatio } : undefined} data-has-thumbnail={variant === "generated" ? hasThumbnail : undefined}>
      {hasImageSource ? <img key={url} src={url} alt=""
        onLoad={variant === "generated" ? () => {
          setLoadedUrl(url);
          onPreviewReadyChange?.(attachment.id, true);
        } : undefined}
        onError={() => {
          setFailed(true);
          onPreviewReadyChange?.(attachment.id, false);
        }} /> : attachment.kind === "image" ? <ImagePlus size={16} /> : <FileText size={16} />}
      {variant !== "generated" && !imageAttachment ? <span>{attachment.original_filename}</span> : null}
    </button>
    {preparingPreview ? <ImageGenerationProgress statusLabel="正在准备图片预览" /> : null}
    {imageAttachment ? <div className="chat-history-attachment-meta">
      <span className="chat-history-attachment-name" title={attachment.original_filename}>{attachment.original_filename}</span>
      {attachment.vision_status === "consented" ? <em>模型看图</em> : null}
    </div> : null}
    {failed ? <button type="button" onClick={() => setAttempt(value => value + 1)}>缩略图加载失败，重试</button> : null}
    {showTransferActions ? (
      <div
        className="chat-history-attachment-actions"
        role="group"
        aria-label={`${attachment.original_filename} 流转操作`}
        style={{ display: "flex", flexWrap: "wrap", gap: "6px", marginTop: "4px", maxWidth: "100%" }}
      >
        <button
          type="button"
          disabled={saving}
          style={{ fontSize: "11px", padding: "3px 8px" }}
          onClick={() => void saveToFiles()}
        >
          {saving ? "保存中…" : "保存到我的文件"}
        </button>
      </div>
    ) : null}
  </div>;
}

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Download, X } from "lucide-react";
import { DocumentViewer, previewFormat } from "../../components/file-preview/DocumentViewer";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "../../components/ui/Dialog";
import { chatAttachmentKind } from "../chat/attachment-formats";

/** 文件元数据键：仅用于本地重复选择提示，不是内容哈希。 */
export function draftFileKey(file: File) {
  return JSON.stringify([file.name, file.size, file.type, file.lastModified]);
}

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function FileName({ name }: { name: string }) {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  const chars = Array.from(stem);
  if (chars.length <= 9) return <strong className="home-draft-file-name" title={name}>{name}</strong>;
  return <strong className="home-draft-file-name" title={name}><span className="home-draft-file-stem">{chars.slice(0, -4).join("")}</span><span className="home-draft-file-extension">{chars.slice(-4).join("")}{extension}</span></strong>;
}

/** 首页草稿附件：本地预览、响应式管理与及时释放对象 URL。 */
export function HomeDraftAttachments({ files, disabled, onRemove }: {
  files: File[];
  disabled: boolean;
  onRemove: (file: File) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<File | null>(null);
  const [failedImage, setFailedImage] = useState<File | null>(null);
  const [urls, setUrls] = useState(new Map<File, string>());
  const cache = useRef(new Map<File, string>());
  const listRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const previousRects = useRef(new Map<string, DOMRect>());
  const previousHeight = useRef(0);

  useEffect(() => {
    const current = cache.current;
    for (const [file, url] of current) {
      if (!files.includes(file)) {
        URL.revokeObjectURL?.(url);
        current.delete(file);
      }
    }
    if (typeof URL.createObjectURL === "function") {
      for (const file of files) {
        if (chatAttachmentKind(file.name) === "image" && !current.has(file)) current.set(file, URL.createObjectURL(file));
      }
    }
    setUrls(new Map(current));
    if (files.length <= 1) setExpanded(false);
  }, [files]);

  useEffect(() => {
    if (selected && !files.includes(selected)) setSelected(null);
  }, [files, selected]);

  useEffect(() => () => {
    for (const url of cache.current.values()) URL.revokeObjectURL?.(url);
    cache.current.clear();
  }, []);

  // 数据立即删除，位置过渡仅用于视觉反馈，不延迟发送或保留已删除文件。
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) { previousRects.current.clear(); previousHeight.current = 0; return; }
    const next = new Map<string, DOMRect>();
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    for (const card of list.querySelectorAll<HTMLElement>("[data-file-key]")) {
      const key = card.dataset.fileKey!;
      const rect = card.getBoundingClientRect();
      next.set(key, rect);
      const before = previousRects.current.get(key);
      if (reduce || typeof card.animate !== "function") continue;
      if (before) {
        const dx = before.left - rect.left, dy = before.top - rect.top;
        if (Math.abs(dx) > 1 || Math.abs(dy) > 1) card.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: 150, easing: "ease-out" });
      } else card.animate([{ opacity: 0, transform: "translateY(-3px)" }, { opacity: 1, transform: "none" }], { duration: 150, easing: "ease-out" });
    }
    const height = list.getBoundingClientRect().height;
    if (!reduce && previousHeight.current && Math.abs(previousHeight.current - height) > 1 && typeof list.animate === "function") {
      list.animate([{ height: `${previousHeight.current}px` }, { height: `${height}px` }], { duration: 150, easing: "ease-out" });
    }
    previousHeight.current = height;
    previousRects.current = next;
  }, [files, expanded]);

  const visibleSelected = selected && files.includes(selected) ? selected : null;
  const imageUrl = visibleSelected && failedImage !== visibleSelected ? urls.get(visibleSelected) : undefined;
  const format = visibleSelected ? previewFormat(visibleSelected.name, visibleSelected.type) : "file";
  if (!files.length) return null;

  return <div className="home-draft-attachments" aria-label="对话草稿附件" role="group">
    <div className="home-draft-attachment-bar">
      <span aria-live="polite">{files.length} 个附件</span>
      {files.length > 1 && <button type="button" className="home-draft-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "收起" : "查看全部"}<span aria-hidden="true">{expanded ? "⌃" : "⌄"}</span></button>}
    </div>
    <div ref={listRef} className={`home-draft-attachment-list${expanded && files.length > 1 ? " is-expanded" : ""}`}>
      {files.map(file => {
        const key = draftFileKey(file);
        const url = urls.get(file);
        const ext = file.name.split(".").at(-1)?.toLowerCase() || "file";
        return <article key={key} data-file-key={key} className="home-draft-file">
          <button className="home-draft-file-open" type="button" aria-label={`预览 ${file.name}`} title={file.name} onClick={event => { triggerRef.current = event.currentTarget; setFailedImage(null); setSelected(file); }}>
            <span className="home-draft-file-mark" data-format={ext}>{url ? <img src={url} alt={`${file.name} 预览`} /> : ext.toUpperCase()}</span>
            <span className="home-draft-file-copy"><FileName name={file.name} /><small>{formatSize(file.size)}</small></span>
          </button>
          <button className="home-draft-file-remove" type="button" disabled={disabled} aria-label={`移除 ${file.name}`} onClick={event => {
            if (event.detail === 0) {
              const card = event.currentTarget.closest("article");
              const next = card?.nextElementSibling ?? card?.previousElementSibling;
              const fallback = event.currentTarget.closest("form")?.querySelector<HTMLTextAreaElement>("textarea");
              requestAnimationFrame(() => (next?.querySelector<HTMLButtonElement>(".home-draft-file-open") ?? fallback)?.focus({ preventScroll: true }));
            }
            // 最后一项移除后附件区消失，单独过渡外框高度；数据仍立即更新。
            const form = event.currentTarget.closest("form");
            const beforeHeight = files.length === 1 ? form?.getBoundingClientRect().height : undefined;
            onRemove(file);
            if (beforeHeight && form && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches && typeof form.animate === "function") {
              requestAnimationFrame(() => {
                if (!form.isConnected || form.querySelector(".home-draft-attachments")) return;
                const height = form.getBoundingClientRect().height;
                if (beforeHeight > height + 1) form.animate([{ height: `${beforeHeight}px` }, { height: `${height}px` }], { duration: 150, easing: "ease-out" });
              });
            }
          }}><X size={15} aria-hidden="true" /></button>
        </article>;
      })}
    </div>
    <Dialog open={!!visibleSelected} onOpenChange={open => { if (!open) setSelected(null); }}>
      {visibleSelected && <DialogContent className={`home-draft-preview${imageUrl ? " is-image" : format !== "image" ? " is-document" : ""}`} backdropClassName={`home-draft-preview-backdrop${imageUrl ? " is-image" : ""}`} initialFocus={closeRef} finalFocus={() => triggerRef.current}>
        {imageUrl ? <>
          <DialogTitle className="home-draft-preview-title">{visibleSelected.name}</DialogTitle>
          <DialogClose ref={closeRef} className="home-draft-preview-close" aria-label="关闭附件预览" type="button"><X size={20} aria-hidden="true" /></DialogClose>
          <img className="home-draft-preview-image" src={imageUrl} alt={visibleSelected.name} onError={() => setFailedImage(visibleSelected)} />
        </> : <>
          <header><DialogTitle>{visibleSelected.name}</DialogTitle><div className="home-draft-preview-actions">
            <button className="home-draft-preview-close" type="button" title="下载原件" aria-label="下载原文件" onClick={() => {
              const url = URL.createObjectURL(visibleSelected);
              const link = document.createElement("a"); link.href = url; link.download = visibleSelected.name; document.body.appendChild(link); link.click(); link.remove();
              window.setTimeout(() => URL.revokeObjectURL(url), 1000);
            }}><Download size={19} aria-hidden="true" /></button>
            <DialogClose ref={closeRef} className="home-draft-preview-close" aria-label="关闭附件预览" type="button"><X size={20} aria-hidden="true" /></DialogClose>
          </div></header>
          {format === "image" ? <p className="home-draft-preview-note">暂时无法预览此图片。</p> : <DocumentViewer file={visibleSelected} title={visibleSelected.name} format={format} />}
        </>}
      </DialogContent>}
    </Dialog>
  </div>;
}

import { ChevronLeft, ChevronRight, Download, X, ZoomIn, ZoomOut } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

/** 对当前 Markdown 正文中已允许展示的图片进行预览，支持方向键切换、缩放和下载。 */
export function MarkdownImageLightbox({ trigger, onClose }: {
  trigger: HTMLButtonElement;
  onClose: () => void;
}) {
  // 仅读取已通过文档资源清单或远程图片策略的渲染结果。
  const [images] = useState(() => Array.from(trigger.closest(".message-markdown")!
    .querySelectorAll<HTMLImageElement>("button.chat-markdown-image img")));
  const [index, setIndex] = useState(() => images.findIndex(image => trigger.contains(image)));
  const { src, alt } = images[index];
  const closeRef = useRef<HTMLButtonElement>(null);
  const [zoomed, setZoomed] = useState(false);

  const move = useCallback((step: number) => {
    setZoomed(false);
    setIndex(current => (current + step + images.length) % images.length);
  }, [images]);

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
    function onKeyDown(event: KeyboardEvent) {
      if (!["Escape", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") return onClose();
      move(event.key === "ArrowLeft" ? -1 : 1);
    }
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      trigger.focus({ preventScroll: true });
    };
  }, [onClose, move, trigger]);

  return createPortal(
    <div
      className="md-image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={alt || "图片预览"}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="md-image-lightbox-bar">
        <span className="md-image-lightbox-title">{alt || "图片预览"}</span>
        <div className="md-image-lightbox-actions">
          {images.length > 1 && <>
            <button type="button" aria-label="上一张" onClick={() => move(-1)}><ChevronLeft size={16} /></button>
            <small aria-live="polite">{index + 1} / {images.length}</small>
            <button type="button" aria-label="下一张" onClick={() => move(1)}><ChevronRight size={16} /></button>
          </>}
          <button
            type="button"
            aria-label={zoomed ? "还原大小" : "放大图片"}
            aria-pressed={zoomed}
            onClick={() => setZoomed((v) => !v)}
          >
            {zoomed ? <ZoomOut size={16} aria-hidden="true" /> : <ZoomIn size={16} aria-hidden="true" />}
            <span>{zoomed ? "还原" : "放大"}</span>
          </button>
          <a href={src} download target="_blank" rel="noopener noreferrer" aria-label="下载或打开原图">
            <Download size={16} aria-hidden="true" />
            <span>原图</span>
          </a>
          <button ref={closeRef} type="button" aria-label="关闭图片预览" onClick={onClose}>
            <X size={17} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div
        className="md-image-lightbox-stage"
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <img
          src={src}
          referrerPolicy="no-referrer"
          alt={alt || "图片"}
          className={zoomed ? "is-zoomed" : undefined}
          onDoubleClick={() => setZoomed((v) => !v)}
        />
      </div>
    </div>,
    trigger.closest(".chat-reader") ?? document.body
  );
}

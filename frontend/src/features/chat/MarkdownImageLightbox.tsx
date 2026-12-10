import { Download, X, ZoomIn, ZoomOut } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

/** 应用内 Markdown 图片灯箱预览弹窗，支持放大、下载与 Esc / 点击遮罩关闭。 */
export function MarkdownImageLightbox({
  src,
  alt,
  onClose
}: {
  src: string;
  alt: string;
  onClose: () => void;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const [zoomed, setZoomed] = useState(false);

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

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
          alt={alt || "图片"}
          className={zoomed ? "is-zoomed" : undefined}
          onDoubleClick={() => setZoomed((v) => !v)}
        />
      </div>
    </div>,
    document.body
  );
}

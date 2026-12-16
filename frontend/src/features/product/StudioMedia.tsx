import { useEffect, useRef, useState, type ReactNode } from "react";
import { Image as ImageIcon, X } from "lucide-react";
import {
  peekCachedStudioBlob,
  putAndRetainStudioBlob,
  releaseStudioBlob,
  retainStudioBlob,
  type CachedStudioBlob,
} from "./studioBlobCache";
import { failureMessage } from "./useImageWorkspace";

type BlobLoader = (id: string, signal?: AbortSignal) => Promise<Blob>;

export function useStudioBlob(id: string | undefined, load: BlobLoader, cacheScope?: string) {
  const cached = id && cacheScope ? peekCachedStudioBlob(cacheScope, id) : null;
  const [file, setFile] = useState<CachedStudioBlob | null>(cached);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const c = new AbortController();
    let ownedUrl = "";
    let retainedScope = "";
    let retainedId = "";
    setError("");
    if (!id) {
      setFile(null);
      return () => c.abort();
    }
    if (cacheScope && attempt === 0) {
      const hit = retainStudioBlob(cacheScope, id);
      if (hit) {
        retainedScope = cacheScope;
        retainedId = id;
        setFile(hit);
        return () => {
          c.abort();
          releaseStudioBlob(retainedScope, retainedId);
        };
      }
    }
    setFile(null);
    load(id, c.signal).then(blob => {
      if (c.signal.aborted) return;
      if (cacheScope) {
        const entry = putAndRetainStudioBlob(cacheScope, id, blob, attempt > 0);
        retainedScope = cacheScope;
        retainedId = id;
        setFile(entry);
        return;
      }
      ownedUrl = URL.createObjectURL(blob);
      setFile({ id, blob, url: ownedUrl });
    }).catch(e => {
      if (!c.signal.aborted) setError(failureMessage(e));
    });
    return () => {
      c.abort();
      if (retainedScope) releaseStudioBlob(retainedScope, retainedId);
      if (ownedUrl) URL.revokeObjectURL(ownedUrl);
    };
  }, [id, load, attempt, cacheScope]);

  const activeFile = cached ?? (file?.id === id ? file : null);
  return {
    file: activeFile,
    error,
    retry: () => setAttempt(v => v + 1),
    invalid: () => setError("图片无法显示"),
  };
}

export function StudioThumb({
  id,
  load,
  width,
  height,
  showPlaceholderText = true,
  cacheScope,
}: {
  id: string;
  load: BlobLoader;
  width?: number;
  height?: number;
  showPlaceholderText?: boolean;
  cacheScope?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (visible || !ref.current) return;
    const io = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        setVisible(true);
        io.disconnect();
      }
    }, { rootMargin: "160px" });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [visible]);

  const image = useStudioBlob(visible ? id : undefined, load, cacheScope);
  const hasDimensions = width && height && width > 0 && height > 0;
  return <span className="studio-thumb" ref={ref}>
    {image.file && !image.error ? <img src={image.file.url} alt="" width={hasDimensions ? width : undefined} height={hasDimensions ? height : undefined} onError={image.invalid} /> :
      <span className="studio-placeholder" style={hasDimensions ? { aspectRatio: `${width} / ${height}` } : undefined}>
        <ImageIcon aria-hidden="true" />{showPlaceholderText && (image.error ? "预览不可用" : "加载预览…")}
      </span>}
  </span>;
}

export function StudioOriginal({ image, name }: { image: ReturnType<typeof useStudioBlob>; name: string }) {
  return <div className="studio-original">{image.error ? <div><p role="alert">{image.error}</p><button onClick={image.retry}>重新加载图片</button></div> : image.file ? <img src={image.file.url} alt={name} onError={image.invalid} /> : <p role="status">正在读取原图…</p>}</div>;
}

/** 打开原生作品详情，从触发卡片过渡并在关闭时恢复焦点。 */
export function StudioDialog({ title, children, onClose, editing = false }: { title: string; children: ReactNode; onClose: () => void; editing?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const d = ref.current!;
    const opener = document.activeElement as HTMLElement | null;
    if (typeof d.showModal === "function") d.showModal();
    else d.setAttribute("open", "");
    const card = opener?.closest(".studio-card");
    if (card && window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches) {
      const start = card.getBoundingClientRect();
      const end = d.getBoundingClientRect();
      const x = start.left + start.width / 2 - end.left - end.width / 2;
      const y = start.top + start.height / 2 - end.top - end.height / 2;
      d.animate([{ translate: `${x}px ${y}px`, scale: ".65", opacity: 0 }, { translate: "0", scale: "1", opacity: 1 }],
        { duration: 220, easing: "cubic-bezier(.2,.72,.2,1)" });
    }
    d.querySelector<HTMLButtonElement>("button")?.focus();
    return () => {
      if (d.open && typeof d.close === "function") d.close();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return <dialog ref={ref} className={`studio-dialog${editing ? " studio-dialog-editing" : ""}`} aria-label={title} onCancel={e => { e.preventDefault(); closeRef.current(); }}><div className="studio-dialog-inner"><header className="studio-dialog-head"><h2>{title}</h2><button aria-label="关闭详情" onClick={onClose}><X size={16} /></button></header>{children}</div></dialog>;
}

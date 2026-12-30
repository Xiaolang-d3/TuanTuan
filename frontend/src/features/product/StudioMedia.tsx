import { useEffect, useRef, useState, type ReactNode } from "react";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "../../components/ui/Dialog";
import { ChevronLeft, ChevronRight, Image as ImageIcon, Maximize, Minimize, X } from "lucide-react";
import {
  loadSharedStudioBlob,
  peekCachedStudioBlob,
  putAndRetainStudioBlob,
  releaseStudioBlob,
  retainStudioBlob,
  type CachedStudioBlob,
  type StudioPriority,
} from "./studioBlobCache";
import { failureMessage } from "./useImageWorkspace";

type BlobLoader = (id: string, signal?: AbortSignal) => Promise<Blob>;

/** 按资源标识读取受保护的文件，提供预览地址、错误和重试操作，传入作用域时共享缓存。 */
export function useStudioBlob(id: string | undefined, load: BlobLoader, cacheScope?: string, priority: StudioPriority = "active") {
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
    const result = cacheScope ? loadSharedStudioBlob(cacheScope, id, load, c.signal, priority) : load(id, c.signal);
    result.then(blob => {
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
  }, [id, load, attempt, cacheScope, priority]);

  // 作用域变化时，同路径的旧状态仍可能保留一帧，只显示当前用户的缓存。
  const activeFile = cacheScope ? cached : file?.id === id ? file : null;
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
    if (!ref.current || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(entries => {
      const inRange = entries[entries.length - 1].isIntersecting;
      // 作品缩略图离开缓冲区就释放引用，返回时直接复用缓存。
      setVisible(inRange);
      if (inRange && !cacheScope) io.disconnect();
    }, { rootMargin: "160px" });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [cacheScope]);

  const image = useStudioBlob(visible ? id : undefined, load, cacheScope, "thumbnail");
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

/** 打开原生作品详情并在关闭时恢复焦点。沉浸模式由调用方提供导航和过渡。 */
export function StudioDialog({ title, children, onClose, editing = false, immersive = false }: { title: string; children: ReactNode; onClose: () => void; editing?: boolean; immersive?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const d = ref.current!;
    const opener = document.activeElement as HTMLElement | null;
    if (typeof d.showModal === "function") d.showModal();
    else d.setAttribute("open", "");
    const card = opener?.closest(".studio-card");
    if (card && !immersive && window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches) {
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
  return <dialog ref={ref} className={`studio-dialog${editing ? " studio-dialog-editing" : ""}`} aria-label={title} onCancel={e => { e.preventDefault(); closeRef.current(); }}><div className="studio-dialog-inner">{!immersive && <header className="studio-dialog-head"><h2>{title}</h2><button aria-label="关闭详情" onClick={onClose}><X size={16} /></button></header>}{children}</div></dialog>;
}

type StudioGalleryProps = {
  title: string;
  label: string;
  image: ReactNode;
  items: { id: string; load: BlobLoader }[];
  index: number;
  onSelect: (index: number) => void;
  onClose: () => void;
  tools?: ReactNode;
  children: ReactNode;
  actions: ReactNode;
};

/** 作品与图片任务共用的预览。主图由调用方加载，缩略图仅请求当前窗口的受保护资源。 */
export function StudioGallery({ title, label, image, items, index, onSelect, onClose, tools, children, actions }: StudioGalleryProps) {
  const [zoomed, setZoomed] = useState(false);
  const start = Math.max(0, Math.min(index - 2, items.length - 6));
  const multiple = items.length > 1;
  function move(step: number) {
    onSelect((index + step + items.length) % items.length);
  }
  return <Dialog open onOpenChange={(open, details) => {
    if (open) return;
    if (zoomed && details.reason === "escape-key") {
      details.cancel();
      setZoomed(false);
      return;
    }
    onClose();
  }}>
    <DialogContent className={`home-dialog inspiration-dialog has-art studio-gallery-dialog${zoomed ? " is-zoomed" : ""}`}
      backdropClassName="home-modal-backdrop art-backdrop" aria-label={title}
      onKeyDown={event => {
        if (!multiple || event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        move(event.key === "ArrowLeft" ? -1 : 1);
      }}>
      <div className="art-stage">
        {image}
        <button className="art-zoom" aria-label={zoomed ? "退出大图" : "查看原图"} onClick={() => setZoomed(!zoomed)}>
          {zoomed ? <Minimize size={18} /> : <Maximize size={18} />}
        </button>
      </div>
      {multiple && <>
        <button className="art-prev" aria-label="上一张" onClick={() => move(-1)}><ChevronLeft /></button>
        <button className="art-next" aria-label="下一张" onClick={() => move(1)}><ChevronRight /></button>
      </>}
      <div className="art-panel" hidden={zoomed}>
        <header>
          <DialogTitle>{title}</DialogTitle>
          <span>{label}</span>
          {tools}
          <DialogClose aria-label="关闭详情"><X size={18} /></DialogClose>
        </header>
        <div className="studio-detail-info" key={index}>{children}</div>
        {multiple && <div className="art-strip" role="group" aria-label="选择本轮图片">
          {items.slice(start, start + 6).map((item, offset) =>
            <button key={start + offset} aria-pressed={index === start + offset} aria-label={`第 ${start + offset + 1} 张`}
              onClick={() => onSelect(start + offset)}>
              <StudioThumb id={item.id} load={item.load} showPlaceholderText={false} />
            </button>)}
          <span aria-live="polite">{index + 1}/{items.length}</span>
        </div>}
        <footer>{actions}</footer>
      </div>
    </DialogContent>
  </Dialog>;
}

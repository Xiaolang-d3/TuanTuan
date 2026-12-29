import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useKeyboardHints } from "../../hooks/useKeyboardHints";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FileDown,
  FolderPlus,
  Info,
  Maximize2,
  Video,
  MessageCircle,
  Minimize2,
  Pencil,
  Presentation,
  RotateCcw,
  Sparkles,
  Star,
  Trash2,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { downloadBlob } from "../chat/result-files";
import type { Project, ProjectItem } from "./projectsApi";
import { StudioDialog, StudioOriginal, StudioThumb, useStudioBlob } from "./StudioMedia";
import { failureMessage } from "./useImageWorkspace";
import { downloadFilename, type WorkItem } from "./worksApi";

import "./WorkLightbox.css";

export function formatWorkBytes(bytes: number | null | undefined): string {
  if (bytes == null) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function copyImageBlobToClipboard(blob: Blob): Promise<boolean> {
  if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) return false;
  let pngBlob = blob;
  if (blob.type !== "image/png" && typeof document !== "undefined") {
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error("decode failed"));
        image.src = url;
      });
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth || img.width || 1;
      canvas.height = img.naturalHeight || img.height || 1;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.drawImage(img, 0, 0);
        const converted = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
        if (converted) pngBlob = converted;
      }
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  await navigator.clipboard.write([new ClipboardItem({ [pngBlob.type || "image/png"]: pngBlob })]);
  return true;
}

type WorkLightboxProps = {
  work: WorkItem;
  index: number;
  total: number;
  cacheScope?: string;
  initialRename?: boolean;
  loadBlob: (path: string, signal?: AbortSignal) => Promise<Blob>;
  projects: Project[] | null;
  projectsLoading: boolean;
  onEnsureProjects: () => void;
  items?: WorkItem[];
  onStep: (delta: number) => void;
  onChooseCover?: (work: WorkItem) => void;
  onRename: (work: WorkItem, title: string) => Promise<void>;
  onToggleStar: (work: WorkItem) => Promise<void>;
  onTrash: (work: WorkItem) => Promise<void>;
  onSetCover?: (work: WorkItem, versionKey: string) => Promise<void>;
  onDeleteVersion?: (work: WorkItem, versionKey: string) => Promise<void>;
  onExportPdf?: (work: WorkItem) => Promise<void>;
  onToggleProject: (work: WorkItem, project: Project, linked: boolean) => Promise<void>;
  onReusePrompt?: (prompt: string) => void;
  onEditTask?: (taskId: string, editInitially: boolean) => void;
  onOpenRecord?: (record: { kind: "video"; id: string; conversation_id: null }) => void;
  onOpenConversation?: (conversationId: number) => void;
  onStartChatWithWork?: (work: WorkItem, file?: File) => void;
  onNotify: (message: string) => void;
  onClose: () => void;
};

/**
 * 作品详情检视弹窗：支持多倍率缩放拖拽、版本谱系与封面设置、原图滑块对比、
 * 视频播放、PPT 多页全屏放映与 PDF 导出、原地重命名及带文件发起对话。
 */
export function WorkLightbox({
  work,
  index,
  total,
  cacheScope,
  initialRename = false,
  loadBlob,
  projects,
  projectsLoading,
  onEnsureProjects,
  items = [work],
  onStep,
  onChooseCover,
  onRename,
  onToggleStar,
  onTrash,
  onSetCover,
  onDeleteVersion,
  onExportPdf,
  onToggleProject,
  onReusePrompt,
  onEditTask,
  onOpenRecord,
  onOpenConversation,
  onStartChatWithWork,
  onNotify,
  onClose,
}: WorkLightboxProps) {
  const keyboardHints = useKeyboardHints();
  const [versionIdx, setVersionIdx] = useState(() => Math.max(0, work.versions.length - 1));
  const [slideIdx, setSlideIdx] = useState(0);
  const [compareMode, setCompareMode] = useState(false);
  const [comparePercent, setComparePercent] = useState(50);
  const [zoomLevel, setZoomLevel] = useState(1);
  const [showInfo, setShowInfo] = useState(false);
  const infoId = useId();
  const infoButton = useRef<HTMLButtonElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const stripDrag = useRef<{ startX: number; scroll: number; moved: boolean } | null>(null);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [fullscreenSlide, setFullscreenSlide] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const [renaming, setRenaming] = useState(initialRename);
  const [titleDraft, setTitleDraft] = useState(work.title);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [copiedState, setCopiedState] = useState<"" | "image" | "prompt">("");
  const [confirmVersionKey, setConfirmVersionKey] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState("");
  const [error, setError] = useState("");

  const renameInputRef = useRef<HTMLInputElement>(null);
  const projectPopoverRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<number>(0);
  const versionConfirmTimerRef = useRef<number>(0);
  const dragOrigin = useRef<{ x: number; y: number; startX: number; startY: number } | null>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ distance: number; zoom: number } | null>(null);
  const suppressClick = useRef(false);

  useEffect(() => () => {
    window.clearTimeout(copyTimerRef.current);
    window.clearTimeout(versionConfirmTimerRef.current);
  }, []);

  useEffect(() => {
    // 等 StudioDialog 打开后再测量缩略图宽度。
    const strip = stripRef.current;
    if (!strip) return;
    strip.scrollLeft = index * strip.children[0].clientWidth;
    if (strip.contains(document.activeElement)) {
      strip.querySelector<HTMLButtonElement>('[aria-current="true"]')?.focus({ preventScroll: true });
    }
  }, [index, items.length, fullscreenSlide]);

  useEffect(() => {
    setVersionIdx(Math.max(0, work.versions.length - 1));
    setSlideIdx(0);
    setCompareMode(false);
    setComparePercent(50);
    setZoomLevel(1);
    setPan({ x: 0, y: 0 });
    setFullscreenSlide(false);
    setPromptExpanded(false);
    setRenaming(initialRename);
    setTitleDraft(work.title);
    setProjectPickerOpen(false);
    setCopiedState("");
    setConfirmVersionKey(null);
    setError("");
  }, [work.key, initialRename]);

  useEffect(() => {
    setVersionIdx(prev => Math.min(prev, Math.max(0, work.versions.length - 1)));
  }, [work.versions.length]);

  useEffect(() => {
    setTitleDraft(work.title);
  }, [work.title]);

  useEffect(() => {
    if (renaming) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renaming]);

  useEffect(() => {
    if (!projectPickerOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!projectPopoverRef.current?.contains(event.target as Node)) {
        setProjectPickerOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [projectPickerOpen]);

  useEffect(() => {
    const onFsChange = () => {
      if (!document.fullscreenElement) setFullscreenSlide(false);
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  const markCopied = useCallback((kind: "image" | "prompt") => {
    window.clearTimeout(copyTimerRef.current);
    setCopiedState(kind);
    copyTimerRef.current = window.setTimeout(() => setCopiedState(""), 1400);
  }, []);

  const cycleZoom = useCallback(() => {
    setZoomLevel(prev => {
      const next = prev < 1.5 ? 1.5 : prev < 2 ? 2 : 1;
      if (next === 1) setPan({ x: 0, y: 0 });
      return next;
    });
  }, []);

  const activeVersion = work.kind === "image"
    ? (work.versions[versionIdx] ?? work.versions[work.versions.length - 1])
    : undefined;
  const originVersion = work.kind === "image" && work.versions.length > 1 ? work.versions[0] : undefined;
  const activeSlide = work.kind === "presentation" ? work.slides[slideIdx] : undefined;

  const primaryPath = work.kind !== "presentation"
    ? (activeVersion?.file_path ?? work.download_path ?? undefined)
    : activeSlide?.preview_path;
  const primaryBlob = useStudioBlob(primaryPath, loadBlob, work.kind === "video" ? undefined : cacheScope);
  const originBlob = useStudioBlob(compareMode && originVersion ? originVersion.file_path : undefined, loadBlob, cacheScope);

  const canCompare = work.kind === "image" && work.versions.length > 1 && versionIdx > 0;
  const activeCoverKey = work.cover_key ?? work.key;

  const handleStar = useCallback(async () => {
    setBusyAction("star");
    setError("");
    try {
      await onToggleStar(work);
    } catch (caught) {
      setError(failureMessage(caught));
    } finally {
      setBusyAction("");
    }
  }, [onToggleStar, work]);

  const toggleFullscreen = useCallback(async () => {
    if (fullscreenSlide) {
      setFullscreenSlide(false);
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
      return;
    }
    setFullscreenSlide(true);
    try {
      await stageRef.current?.requestFullscreen?.();
    } catch {
      // Fallback CSS fixed fullscreen overlay stays active.
    }
  }, [fullscreenSlide]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const dialog = event.target instanceof Element && event.target.closest("dialog");
      if (event.isComposing || (dialog && dialog !== stageRef.current?.closest("dialog"))) return;
      if (event.key === "Escape") {
        if (fullscreenSlide) {
          event.preventDefault();
          event.stopPropagation();
          setFullscreenSlide(false);
          if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
          return;
        }
        if (projectPickerOpen) {
          event.preventDefault();
          event.stopPropagation();
          setProjectPickerOpen(false);
          return;
        }
        if (showInfo && !renaming) {
          event.preventDefault();
          event.stopPropagation();
          setShowInfo(false);
          infoButton.current?.focus();
          return;
        }
        if (renaming) {
          event.preventDefault();
          event.stopPropagation();
          setRenaming(false);
          setTitleDraft(work.title);
          return;
        }
        return;
      }
      if (renaming) return;

      const target = event.target as HTMLElement | null;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target instanceof HTMLVideoElement) {
        return;
      }

      if (target instanceof Element && stripRef.current?.contains(target) && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
        event.preventDefault();
        const delta = event.key === "ArrowLeft" ? -1 : 1;
        if (index + delta >= 0 && index + delta < total) onStep(delta);
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (work.kind === "presentation" && work.slides.length > 1) {
          setSlideIdx(prev => Math.max(0, prev - 1));
          return;
        }
        if (index > 0) onStep(-1);
        return;
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        if (work.kind === "presentation" && work.slides.length > 1) {
          setSlideIdx(prev => Math.min(work.slides.length - 1, prev + 1));
          return;
        }
        if (index < total - 1) onStep(1);
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;

      if (fullscreenSlide && event.key === " " && work.kind === "presentation" && work.slides.length > 1) {
        event.preventDefault();
        setSlideIdx(prev => Math.min(work.slides.length - 1, prev + 1));
        return;
      }

      const lower = event.key.toLowerCase();
      if (lower === "f") {
        event.preventDefault();
        void handleStar();
      } else if (lower === "c" && canCompare) {
        event.preventDefault();
        setCompareMode(v => !v);
        setZoomLevel(1);
        setPan({ x: 0, y: 0 });
      } else if (event.key === "[" && work.kind === "image" && work.versions.length > 1) {
        event.preventDefault();
        setVersionIdx(v => Math.max(0, v - 1));
        setZoomLevel(1);
        setPan({ x: 0, y: 0 });
      } else if (event.key === "]" && work.kind === "image" && work.versions.length > 1) {
        event.preventDefault();
        setVersionIdx(v => Math.min(work.versions.length - 1, v + 1));
        setZoomLevel(1);
        setPan({ x: 0, y: 0 });
      } else if (event.key === " " && work.kind === "image" && !compareMode
        && !(target instanceof HTMLButtonElement) && !(target instanceof HTMLAnchorElement)) {
        event.preventDefault();
        cycleZoom();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    fullscreenSlide,
    renaming,
    projectPickerOpen,
    showInfo,
    work.title,
    work.kind,
    work.slides.length,
    work.versions.length,
    index,
    total,
    onStep,
    canCompare,
    compareMode,
    handleStar,
    cycleZoom,
  ]);

  function closePreview() {
    const dialog = stageRef.current?.closest("dialog");
    if (!dialog || !window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches) {
      onClose();
      return;
    }
    dialog.classList.add("work-closing");
    dialog.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, fill: "forwards" }).onfinish = onClose;
  }

  function pointerDistance() {
    const [a, b] = pointers.current.values();
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function startPan(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || (event.target as Element).closest("button, video, input")) return;
    if (event.pointerType === "mouse" && zoomLevel === 1) {
      suppressClick.current = false;
      return;
    }
    (event.target as HTMLElement).setPointerCapture?.(event.pointerId);
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.current.size === 1) {
      suppressClick.current = false;
      dragOrigin.current = { x: pan.x, y: pan.y, startX: event.clientX, startY: event.clientY };
      setDragging(zoomLevel > 1);
      return;
    }
    // 双指操作结束时不再将剩余触点识别为切换或返回手势。
    dragOrigin.current = null;
    suppressClick.current = true;
    if (work.kind !== "image") return;
    pinch.current = { distance: Math.max(1, pointerDistance()), zoom: zoomLevel };
    setDragging(true);
  }

  function movePan(event: ReactPointerEvent<HTMLDivElement>) {
    if (!pointers.current.has(event.pointerId)) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pinch.current) {
      const zoom = Math.max(1, Math.min(3, pinch.current.zoom * pointerDistance() / pinch.current.distance));
      setZoomLevel(zoom);
      if (zoom === 1) setPan({ x: 0, y: 0 });
      return;
    }
    const origin = dragOrigin.current;
    if (!origin) return;
    const dx = event.clientX - origin.startX;
    const dy = event.clientY - origin.startY;
    if (Math.abs(dx) > 6 || Math.abs(dy) > 6) suppressClick.current = true;
    if (zoomLevel === 1) return;
    setPan({ x: origin.x + dx, y: origin.y + dy });
  }

  function endPan(event: ReactPointerEvent<HTMLDivElement>) {
    if (!pointers.current.delete(event.pointerId)) return;
    const origin = dragOrigin.current;
    dragOrigin.current = null;
    pinch.current = null;
    setDragging(false);
    if (!origin || zoomLevel > 1 || event.type === "pointercancel") return;
    const dx = event.clientX - origin.startX;
    const dy = event.clientY - origin.startY;
    if (dy > 90 && dy > Math.abs(dx) * 1.5) {
      suppressClick.current = true;
      if (fullscreenSlide) return void toggleFullscreen();
      return closePreview();
    }
    if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    suppressClick.current = true;
    const delta = dx < 0 ? 1 : -1;
    if (work.kind === "presentation" && work.slides.length > 1) {
      setSlideIdx(i => Math.max(0, Math.min(i + delta, work.slides.length - 1)));
      return;
    }
    if (index + delta >= 0 && index + delta < total) onStep(delta);
  }

  async function submitRename(event: FormEvent) {
    event.preventDefault();
    const next = titleDraft.trim();
    if (!next) {
      setError("名称不能为空");
      return;
    }
    if (next === work.title) {
      setRenaming(false);
      return;
    }
    setBusyAction("rename");
    setError("");
    try {
      await onRename(work, next);
      setRenaming(false);
    } catch (caught) {
      setError(failureMessage(caught));
    } finally {
      setBusyAction("");
    }
  }

  async function downloadCurrent() {
    const outName = downloadFilename(work.title, work.filename, work.kind === "image" ? ".png" : work.kind === "video" ? ".mp4" : ".pptx");
    if (work.kind !== "presentation" && primaryBlob.file) {
      downloadBlob(primaryBlob.file.blob, outName);
      return;
    }
    if (!work.download_path) return;
    setBusyAction("download");
    setError("");
    try {
      const blob = await loadBlob(work.download_path);
      downloadBlob(blob, outName);
    } catch (caught) {
      setError(failureMessage(caught));
    } finally {
      setBusyAction("");
    }
  }

  async function startChatWithFile() {
    if (!onStartChatWithWork) return;
    setBusyAction("chat");
    setError("");
    try {
      let attached: File | undefined;
      if (work.kind === "image" && primaryBlob.file) {
        const name = downloadFilename(work.title, work.filename, ".png");
        attached = new File([primaryBlob.file.blob], name, { type: primaryBlob.file.blob.type || "image/png" });
      } else if (work.download_path) {
        const blob = await loadBlob(work.download_path);
        const name = downloadFilename(work.title, work.filename, work.kind === "image" ? ".png" : ".pptx");
        attached = new File([blob], name, { type: blob.type || "application/octet-stream" });
      }
      onClose();
      onStartChatWithWork(work, attached);
    } catch {
      // Fallback to text-only handoff if file download fails.
      onClose();
      onStartChatWithWork(work, undefined);
    } finally {
      setBusyAction("");
    }
  }

  async function copyImage() {
    if (!primaryBlob.file) return;
    try {
      const ok = await copyImageBlobToClipboard(primaryBlob.file.blob);
      if (ok) {
        markCopied("image");
        onNotify("已复制图片到剪贴板");
      } else {
        onNotify("当前浏览器不支持直接复制图片，请使用下载");
      }
    } catch {
      onNotify("复制图片失败，请改用下载");
    }
  }

  async function handleTrash() {
    setBusyAction("trash");
    setError("");
    try {
      await onTrash(work);
    } catch (caught) {
      setError(failureMessage(caught));
      setBusyAction("");
    }
  }

  async function handleSetCover() {
    if (!onSetCover || !activeVersion) return;
    setBusyAction("cover");
    setError("");
    try {
      await onSetCover(work, activeVersion.key);
    } catch (caught) {
      setError(failureMessage(caught));
    } finally {
      setBusyAction("");
    }
  }

  async function handleDeleteVersion() {
    if (!onDeleteVersion || !activeVersion) return;
    if (confirmVersionKey !== activeVersion.key) {
      window.clearTimeout(versionConfirmTimerRef.current);
      setConfirmVersionKey(activeVersion.key);
      versionConfirmTimerRef.current = window.setTimeout(() => setConfirmVersionKey(null), 3500);
      return;
    }
    setBusyAction("del-ver");
    setError("");
    try {
      setConfirmVersionKey(null);
      await onDeleteVersion(work, activeVersion.key);
    } catch (caught) {
      setError(failureMessage(caught));
    } finally {
      setBusyAction("");
    }
  }

  async function handleExportPdf() {
    if (!onExportPdf) return;
    setBusyAction("pdf");
    setError("");
    try {
      await onExportPdf(work);
    } catch (caught) {
      setError(failureMessage(caught));
    } finally {
      setBusyAction("");
    }
  }

  const promptText = activeVersion?.prompt ?? work.summary;
  const longPrompt = promptText.length > 90;
  const displayWidth = activeVersion?.width ?? work.width;
  const displayHeight = activeVersion?.height ?? work.height;
  const displaySize = activeVersion?.size_bytes ?? work.size_bytes;
  const displayModel = activeVersion?.model_name ?? work.model_name;
  const displayTime = activeVersion?.created_at ?? work.created_at;
  const requestedSize = activeVersion?.requested_size ?? work.requested_size;
  const source = { archived: "已归档", generated: "生成作品", record: "创作记录", library: "资料库" }[work.origin];

  const shortcutHint = fullscreenSlide
    ? "←/→/空格 翻页 · Esc 退出"
    : compareMode
      ? "拖动滑块对比"
      : work.kind === "presentation" && work.slides.length > 1
        ? "←/→ 翻页"
        : total > 1
          ? "←/→ 切换"
          : "";

  const isCoverVersion = activeVersion?.key === activeCoverKey;

  return (
    <StudioDialog title="作品详情" onClose={closePreview}>
      <div className="work-lightbox">
        <div className="work-lightbox-body">
          <div ref={stageRef} className={`work-lightbox-stage${fullscreenSlide ? " is-fullscreen-slide" : ""}`}>
            <div className="work-stage-toolbar">
              <div className="work-stage-status">
                {!fullscreenSlide && (
                  <>
                    <span className="work-lightbox-counter" aria-live="polite">{index + 1} / {total}</span>
                    <div className="work-lightbox-step">
                      <button type="button" aria-label="上一件作品" title="上一件作品" disabled={index <= 0} onClick={() => onStep(-1)}>
                        <ChevronLeft size={15} aria-hidden="true" />
                      </button>
                      <button type="button" aria-label="下一件作品" title="下一件作品" disabled={index >= total - 1} onClick={() => onStep(1)}>
                        <ChevronRight size={15} aria-hidden="true" />
                      </button>
                    </div>
                  </>
                )}
                {work.kind === "image" && work.versions.length > 1 && activeVersion && (
                  <span className="work-chip">{activeVersion.label}</span>
                )}
                {work.kind === "presentation" && work.slides.length > 0 && (
                  <span className="work-chip">第 {slideIdx + 1} / {work.slides.length} 页</span>
                )}
                {displayWidth && displayHeight && !fullscreenSlide ? (
                  <span className="studio-muted">{displayWidth} × {displayHeight}</span>
                ) : null}
              </div>

              <div className="work-stage-controls">
                {shortcutHint && <span className="work-shortcut-hint">{shortcutHint}</span>}
                {canCompare && originVersion && activeVersion && (
                  <button
                    type="button"
                    aria-pressed={compareMode}
                    title={`${originVersion.label} ↔ ${activeVersion.label}${keyboardHints ? " (快捷键 C)" : ""}`}
                    onClick={() => { setCompareMode(v => !v); setZoomLevel(1); setPan({ x: 0, y: 0 }); }}
                  >
                    {compareMode ? "退出对比" : "与原图对比"}
                  </button>
                )}
                {work.kind === "image" && !compareMode && (
                  <button type="button" title="空格键切换倍率 (1x / 1.5x / 2x)" onClick={cycleZoom}>
                    {zoomLevel > 1
                      ? <><ZoomOut size={14} aria-hidden="true" />{zoomLevel >= 2 ? "适应窗口" : `放大 ${Math.round(zoomLevel * 100)}%`}</>
                      : <><ZoomIn size={14} aria-hidden="true" />放大检视</>}
                  </button>
                )}
                {work.kind === "presentation" && work.slides.length > 1 && (
                  <>
                    <button type="button" disabled={slideIdx <= 0} onClick={() => setSlideIdx(v => Math.max(0, v - 1))}>上一页</button>
                    <button type="button" disabled={slideIdx >= work.slides.length - 1} onClick={() => setSlideIdx(v => Math.min(work.slides.length - 1, v + 1))}>下一页</button>
                  </>
                )}
                {work.kind === "presentation" && work.slides.length > 0 && (
                  <button type="button" aria-pressed={fullscreenSlide} onClick={() => void toggleFullscreen()}>
                    {fullscreenSlide ? <><Minimize2 size={14} aria-hidden="true" />退出全屏</> : <><Maximize2 size={14} aria-hidden="true" />全屏放映</>}
                  </button>
                )}
              </div>
            </div>

            <div
              className={`work-stage-canvas${zoomLevel > 1 ? " is-zoomed" : ""}`}
              onPointerDown={compareMode ? undefined : startPan}
              onPointerMove={movePan}
              onPointerUp={endPan}
              onPointerCancel={endPan}
            >
              {work.kind === "image" ? (
                compareMode && originVersion ? (
                  <div
                    className="work-compare-box"
                    style={displayWidth && displayHeight ? { aspectRatio: `${displayWidth} / ${displayHeight}` } : undefined}
                  >
                    {primaryBlob.file ? <img src={primaryBlob.file.url} alt={`${work.title} 当前版本`} /> : <p role="status">正在加载版本…</p>}
                    {originBlob.file && (
                      <img
                        src={originBlob.file.url}
                        alt={`${work.title} 原图`}
                        className="work-compare-origin"
                        style={{ clipPath: `inset(0 ${100 - comparePercent}% 0 0)` }}
                      />
                    )}
                    <div className="work-compare-divider" style={{ left: `${comparePercent}%` }} aria-hidden="true">
                      <span>↔</span>
                    </div>
                    <span className="work-compare-tag is-left">{originVersion.label}</span>
                    <span className="work-compare-tag is-right">{activeVersion?.label}</span>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={comparePercent}
                      aria-label="拖动对比修改前后"
                      className="work-compare-slider"
                      onChange={event => setComparePercent(Number(event.target.value))}
                    />
                  </div>
                ) : (
                  <div
                    className={`work-stage-image work-pan-stage${zoomLevel > 1 ? " is-pannable" : ""}${dragging ? " is-dragging" : ""}`}
                    onDoubleClick={cycleZoom}
                    onClick={event => {
                      if (suppressClick.current || (event.target as Element).closest("button")) return;
                      if (zoomLevel === 1) cycleZoom();
                    }}
                  >
                    <div style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoomLevel})`, transformOrigin: "center center" }}>
                      <StudioOriginal image={primaryBlob} name={work.title} />
                    </div>
                  </div>
                )
              ) : work.kind === "video" ? (
                primaryBlob.error ? (
                  <div><p role="alert">{primaryBlob.error}</p><button type="button" onClick={primaryBlob.retry}>重新加载视频</button></div>
                ) : primaryBlob.file ? (
                  <video controls playsInline src={primaryBlob.file.url} aria-label={work.title} className="work-video-preview" />
                ) : <p role="status">正在加载视频…</p>
              ) : work.slides.length > 0 ? (
                <div className="work-slide-preview">
                  <StudioOriginal image={primaryBlob} name={`${work.title} 第 ${slideIdx + 1} 页`} />
                </div>
              ) : (
                <div className="work-slide-fallback">
                  <Presentation size={44} aria-hidden="true" />
                  <p>{work.title}</p>
                </div>
              )}
            </div>

            {work.kind === "image" && work.versions.length > 1 && !fullscreenSlide && (
              <div className="work-filmstrip-wrap">
                <div className="work-filmstrip" role="group" aria-label="编辑版本谱系">
                  <span className="studio-muted">版本：</span>
                  {work.versions.map((ver, idx) => (
                    <button
                      key={ver.key}
                      type="button"
                      className={`work-film-chip${idx === versionIdx ? " is-active" : ""}`}
                      aria-pressed={idx === versionIdx}
                      onClick={() => { setVersionIdx(idx); setZoomLevel(1); setPan({ x: 0, y: 0 }); setConfirmVersionKey(null); }}
                    >
                      <StudioThumb id={ver.thumbnail_path} load={loadBlob} showPlaceholderText={false} cacheScope={cacheScope} />
                      <span>{ver.label}</span>
                    </button>
                  ))}
                </div>
                {(onSetCover || onDeleteVersion) && activeVersion && (
                  <div className="work-version-actions">
                    {onSetCover && (
                      <button
                        type="button"
                        disabled={isCoverVersion || busyAction === "cover"}
                        onClick={() => void handleSetCover()}
                      >
                        {isCoverVersion ? "当前封面" : busyAction === "cover" ? "设置中…" : "设为封面"}
                      </button>
                    )}
                    {onDeleteVersion && (
                      <button
                        type="button"
                        className={confirmVersionKey === activeVersion.key ? "works-confirm-danger" : "work-danger-btn"}
                        disabled={busyAction === "del-ver"}
                        onClick={() => void handleDeleteVersion()}
                      >
                        {confirmVersionKey === activeVersion.key ? "确认删除此版本？" : "删除此版本"}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {work.kind === "presentation" && work.slides.length > 1 && !fullscreenSlide && (
              <div className="work-filmstrip" role="group" aria-label="幻灯片缩略图">
                {work.slides.map((slide, idx) => (
                  <button
                    key={slide.preview_path}
                    type="button"
                    className={`work-slide-chip${idx === slideIdx ? " is-active" : ""}`}
                    aria-pressed={idx === slideIdx}
                    onClick={() => setSlideIdx(idx)}
                  >
                    <StudioThumb id={slide.preview_path} load={loadBlob} showPlaceholderText={false} cacheScope={cacheScope} />
                    <span>{slide.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="studio-detail-info work-lightbox-meta">
            <div className="work-title-row">
              {renaming ? (
                <form className="work-rename-form" onSubmit={event => void submitRename(event)}>
                  <input
                    ref={renameInputRef}
                    type="text"
                    value={titleDraft}
                    maxLength={200}
                    aria-label="作品名称"
                    disabled={busyAction === "rename"}
                    onChange={event => setTitleDraft(event.target.value)}
                  />
                  <button type="submit" className="studio-primary" disabled={busyAction === "rename"}>保存</button>
                  <button type="button" onClick={() => { setRenaming(false); setTitleDraft(work.title); }}>取消</button>
                </form>
              ) : (
                <>
                  <h3>{work.title}</h3>
                  <div className="work-title-actions">
                    <button
                      type="button"
                      ref={infoButton}
                      aria-label="作品信息"
                      title="作品信息"
                      aria-controls={infoId}
                      aria-expanded={showInfo}
                      onClick={() => setShowInfo(v => !v)}
                    >
                      <Info size={15} aria-hidden="true" />
                    </button>
                    <button type="button" aria-label="重命名" title="重命名" onClick={() => setRenaming(true)}>
                      <Pencil size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      aria-pressed={work.starred}
                      aria-label={work.starred ? "取消收藏" : "收藏"}
                      title={work.starred ? "取消收藏 (F)" : "收藏 (F)"}
                      disabled={busyAction === "star"}
                      onClick={() => void handleStar()}
                    >
                      <Star size={14} fill={work.starred ? "currentColor" : "none"} aria-hidden="true" />
                    </button>
                  </div>
                </>
              )}
            </div>

            <section id={infoId} aria-label="作品信息" hidden={!showInfo} className="work-info-panel">
              <dl>
                <dt>来源</dt><dd>{source}</dd>
                {work.filename && <><dt>文件名</dt><dd>{work.filename}</dd></>}
                {displayModel && <><dt>生成模型</dt><dd>{displayModel}</dd></>}
                {work.kind !== "presentation" && requestedSize && <><dt>请求画幅</dt><dd>{requestedSize}</dd></>}
                {displayWidth && displayHeight ? <><dt>实际尺寸</dt><dd>{displayWidth} × {displayHeight} 像素</dd></> : null}
                {work.kind === "presentation" && work.slides.length > 0 && <><dt>幻灯片页数</dt><dd>{work.slides.length} 页</dd></>}
                {displaySize != null && <><dt>文件大小</dt><dd>{formatWorkBytes(displaySize)}</dd></>}
                <dt>创建时间</dt>
                <dd><time dateTime={displayTime}>{new Date(displayTime).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" })}</time></dd>
                {work.conversation_id != null && (
                  <>
                    <dt>来源对话</dt>
                    <dd>{onOpenConversation ? (
                      <button type="button" onClick={() => { onClose(); onOpenConversation(work.conversation_id!); }}>
                        打开对话 #{work.conversation_id}
                      </button>
                    ) : `#${work.conversation_id}`}</dd>
                  </>
                )}
              </dl>
            </section>

            {work.projects.length > 0 && (
              <div className="work-project-tags" aria-label="所属项目">
                {work.projects.map(project => (
                  <span key={project.id} className="work-chip">{project.name}</span>
                ))}
              </div>
            )}

            {promptText && (
              <div className="work-prompt-box">
                <div className="work-prompt-head">
                  <span>{work.kind === "image" ? (versionIdx > 0 ? "本轮修改要求" : "画面描述") : "主题说明"}</span>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard?.writeText(promptText).then(() => {
                        markCopied("prompt");
                        onNotify("已复制描述内容");
                      }).catch(() => {});
                    }}
                  >
                    {copiedState === "prompt"
                      ? <><Check size={13} aria-hidden="true" />已复制</>
                      : <><Copy size={13} aria-hidden="true" />复制</>}
                  </button>
                </div>
                <p className={`studio-prompt-text${longPrompt && !promptExpanded ? " is-clamped" : ""}`}>{promptText}</p>
                {longPrompt && (
                  <button type="button" className="work-link-btn" onClick={() => setPromptExpanded(v => !v)}>
                    {promptExpanded ? "收起" : "展开全部"}
                  </button>
                )}
              </div>
            )}

            {error && <p className="studio-error" role="alert">{error}</p>}

            <div className="work-action-stack">
              <div className="work-action-row">
                {(work.kind === "image" || work.download_path) && (
                  <button
                    type="button"
                    className="studio-primary"
                    disabled={work.kind === "presentation" ? busyAction === "download" : !primaryBlob.file}
                    onClick={() => void downloadCurrent()}
                  >
                    <Download size={15} aria-hidden="true" />
                    {busyAction === "download" ? "正在下载…" : work.kind === "image" ? "下载原图" : work.kind === "video" ? "下载视频" : "下载 PPTX"}
                  </button>
                )}
                {work.kind === "image" && (
                  <button type="button" disabled={!primaryBlob.file} onClick={() => void copyImage()}>
                    {copiedState === "image"
                      ? <><Check size={15} aria-hidden="true" />已复制</>
                      : <><Copy size={15} aria-hidden="true" />复制图片</>}
                  </button>
                )}
                {work.kind === "presentation" && work.slides.length > 0 && onExportPdf && (
                  <button type="button" disabled={busyAction === "pdf"} onClick={() => void handleExportPdf()}>
                    <FileDown size={15} aria-hidden="true" />
                    {busyAction === "pdf" ? "正在导出…" : "导出 PDF"}
                  </button>
                )}
                {work.kind === "presentation" && !work.download_path && work.conversation_id != null && onOpenConversation && (
                  <button type="button" className="studio-primary" onClick={() => { onClose(); onOpenConversation(work.conversation_id!); }}>
                    <MessageCircle size={15} aria-hidden="true" />在原对话中打开
                  </button>
                )}
              </div>

              {work.kind === "image" && (
                <div className="work-action-row">
                  {activeVersion?.task_id && onEditTask && (
                    <button type="button" onClick={() => { onClose(); onEditTask(activeVersion.task_id!, true); }}>
                      <Sparkles size={14} aria-hidden="true" />设为参考图 / 编辑
                    </button>
                  )}
                  {promptText && onReusePrompt && (
                    <button type="button" onClick={() => { onClose(); onReusePrompt(promptText); }}>
                      <RotateCcw size={14} aria-hidden="true" />复用描述生图
                    </button>
                  )}
                </div>
              )}

              <div className="work-action-row work-manage-row">
                {onChooseCover && (
                  <button type="button" onClick={() => onChooseCover(work)}>设置封面</button>
                )}
                {work.conversation_id != null && onOpenConversation && (work.kind === "image" || Boolean(work.download_path)) && (
                  <button type="button" onClick={() => { onClose(); onOpenConversation(work.conversation_id!); }}>
                    查看所属对话
                  </button>
                )}
                {work.kind === "video" && work.task_id && onOpenRecord && (
                  <button type="button" onClick={() => {
                    onClose();
                    onOpenRecord({ kind: "video", id: work.task_id!, conversation_id: null });
                  }}>查看生成记录</button>
                )}
                {work.kind !== "video" && onStartChatWithWork && (
                  <button type="button" disabled={busyAction === "chat"} onClick={() => void startChatWithFile()}>
                    {busyAction === "chat" ? "准备中…" : work.kind === "presentation" ? "围绕 PPT 对话" : "带入新对话"}
                  </button>
                )}
                {work.project_ref && (
                  <div ref={projectPopoverRef} className="work-popover-anchor">
                    <button
                      type="button"
                      aria-expanded={projectPickerOpen}
                      aria-haspopup="menu"
                      onClick={() => {
                        if (!projectPickerOpen) onEnsureProjects();
                        setProjectPickerOpen(v => !v);
                      }}
                    >
                      <FolderPlus size={14} aria-hidden="true" />加入项目
                    </button>
                    {projectPickerOpen && (
                      <div className="work-popover" role="menu" aria-label="选择项目">
                        {projectsLoading ? <p className="studio-muted">正在加载项目…</p>
                          : !projects?.length ? <p className="studio-muted">暂无可用项目</p>
                            : projects.map(project => {
                              const linked = work.projects.some(item => item.id === project.id);
                              return (
                                <button
                                  key={project.id}
                                  type="button"
                                  role="menuitemcheckbox"
                                  aria-checked={linked}
                                  onClick={() => void onToggleProject(work, project, linked)}
                                >
                                  <span>{project.name}</span>
                                  {linked && <Check size={14} aria-hidden="true" />}
                                </button>
                              );
                            })}
                      </div>
                    )}
                  </div>
                )}
                <button
                  type="button"
                  className="work-danger-btn"
                  disabled={busyAction === "trash"}
                  onClick={() => void handleTrash()}
                >
                  <Trash2 size={14} aria-hidden="true" />移入回收站
                </button>
              </div>
            </div>
          </div>
        </div>
        {!fullscreenSlide && items.length > 1 && (
          <div
            ref={stripRef}
            className="work-gallery-strip"
            role="group"
            aria-label="作品缩略图"
            onDragStart={event => event.preventDefault()}
            onPointerDown={event => {
              if (event.button !== 0) return;
              (event.target as Element).setPointerCapture?.(event.pointerId);
              stripDrag.current = { startX: event.clientX, scroll: event.currentTarget.scrollLeft, moved: false };
            }}
            onPointerMove={event => {
              const drag = stripDrag.current;
              if (!drag || !event.buttons) return;
              const delta = event.clientX - drag.startX;
              if (!drag.moved && Math.abs(delta) < 5) return;
              drag.moved = true;
              event.currentTarget.scrollLeft = drag.scroll - delta;
            }}
            onPointerUp={event => {
              if (!stripDrag.current?.moved) return;
              const strip = event.currentTarget;
              const width = strip.children[0].clientWidth;
              const next = Math.round(strip.scrollLeft / width);
              strip.scrollLeft = next * width;
              if (next !== index) onStep(next - index);
            }}
            onPointerCancel={event => {
              stripDrag.current = null;
              event.currentTarget.scrollLeft = index * event.currentTarget.children[0].clientWidth;
            }}
          >
            {items.map((item, i) => (
              <button
                key={item.key}
                type="button"
                aria-label={`第 ${i + 1} 件作品 ${item.title}`}
                title={item.title}
                aria-current={index === i}
                tabIndex={index === i ? 0 : -1}
                onClick={event => {
                  if (event.detail && stripDrag.current?.moved) return;
                  if (index !== i) onStep(i - index);
                }}
              >
                {item.thumbnail_path
                  ? <StudioThumb id={item.thumbnail_path} load={loadBlob} showPlaceholderText={false} cacheScope={cacheScope} />
                  : item.kind === "video" ? <Video aria-hidden="true" /> : <Presentation aria-hidden="true" />}
              </button>
            ))}
          </div>
        )}
      </div>
    </StudioDialog>
  );
}

export function buildProjectItem(work: WorkItem): ProjectItem | null {
  if (!work.project_ref) return null;
  return {
    kind: work.project_ref.kind,
    source_id: work.project_ref.source_id,
    title: work.title,
    conversation_id: work.conversation_id,
  };
}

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
  ArrowUp,
  Ellipsis,
  Image as ImageIcon,
  X,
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
import { WorkPreview, type WorkCover } from "./WorkPreview";
import { StudioDialog, StudioOriginal, StudioThumb, useStudioBlob } from "./StudioMedia";
import { loadSharedStudioBlob, peekCachedStudioBlob } from "./studioBlobCache";
import { useWorkVideo } from "./useWorkVideo";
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
  apiBase?: string;
  accessToken?: string;
  initialRename?: boolean;
  loadBlob: (path: string, signal?: AbortSignal) => Promise<Blob>;
  projects: Project[] | null;
  projectsLoading: boolean;
  onEnsureProjects: () => void;
  items?: WorkItem[];
  covers?: Record<string, WorkCover>;
  onStep: (delta: number) => void;
  onChooseCover?: (work: WorkItem) => void;
  onRename: (work: WorkItem, title: string) => Promise<void>;
  onToggleStar: (work: WorkItem) => Promise<void>;
  onTrash: (work: WorkItem) => void;
  onSetCover?: (work: WorkItem, versionKey: string) => Promise<void>;
  onDeleteVersion?: (work: WorkItem, versionKey: string) => Promise<void>;
  onExportPdf?: (work: WorkItem) => Promise<void>;
  onToggleProject: (work: WorkItem, project: Project, linked: boolean) => Promise<void>;
  onReusePrompt?: (prompt: string) => void;
  onEditTask?: (taskId: string, editInitially: boolean) => void;
  onOpenRecord?: (record: { kind: "video"; id: string; conversation_id: null }) => void;
  onOpenConversation?: (conversationId: number) => void;
  onStartChatWithWork?: (work: WorkItem, file?: File, prompt?: string) => void;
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
  apiBase,
  accessToken,
  initialRename = false,
  loadBlob,
  projects,
  projectsLoading,
  onEnsureProjects,
  items = [work],
  covers,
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
  const [panel, setPanel] = useState<"menu" | "info" | "history" | "chat" | "prompt" | null>(null);
  const [draft, setDraft] = useState("");
  const [fill, setFill] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [drawerSize, setDrawerSize] = useState(1);
  const railY = useRef(0);
  const actionButton = useRef<HTMLButtonElement>(null);
  const creatorButton = useRef<HTMLButtonElement>(null);
  const dismissButton = useRef<HTMLButtonElement>(null);
  const creating = panel === "history" || panel === "chat" || panel === "prompt";
  const showInfo = panel === "info";
  const infoId = useId();
  const infoButton = useRef<HTMLButtonElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const [stripCenter, setStripCenter] = useState(index);
  // 拖动时保留当前焦点按钮，空白区用外边距补齐，维持完整滚动距离。
  const stripStart = Math.max(0, stripCenter - 12);
  const stripEnd = Math.min(items.length, stripCenter + 13);
  const stripIndices = Array.from({ length: stripEnd - stripStart }, (_, i) => stripStart + i);
  if (index < stripStart) stripIndices.unshift(index);
  if (index >= stripEnd) stripIndices.push(index);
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
    setStripCenter(index);
    strip.scrollLeft = index * strip.children[0].clientWidth;
    if (strip.contains(document.activeElement)) {
      strip.querySelector<HTMLButtonElement>('[aria-current="true"]')?.focus({ preventScroll: true });
    }
  }, [index, items.length, fullscreenSlide]);

  useEffect(() => {
    setVersionIdx(Math.max(0, work.versions.length - 1));
    setSlideIdx(0);
    setDraft("");
    setPanel(null);
    setFill(false);
    setSpeed(1);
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

  const returnFocus = useRef<HTMLButtonElement | null>(null);
  const closePanel = useCallback(() => {
    setRenaming(false);
    setTitleDraft(work.title);
    setPanel(null);
    setProjectPickerOpen(false);
    returnFocus.current = (creating ? creatorButton : showInfo ? infoButton : actionButton).current;
  }, [creating, showInfo, work.title]);

  useEffect(() => {
    // 等 React 移除 inert 后再将焦点交还给入口。
    if (!panel && !renaming) {
      returnFocus.current?.focus({ preventScroll: true });
      returnFocus.current = null;
      return;
    }
    if (panel && !renaming) dismissButton.current?.focus({ preventScroll: true });
    if (renaming) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [panel, renaming]);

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

  const originalPath = activeVersion?.file_path ?? work.download_path ?? undefined;
  const movie = useWorkVideo(work.kind === "video" ? originalPath : undefined, loadBlob, apiBase, accessToken);
  const cached = (path?: string | null) => cacheScope && path ? peekCachedStudioBlob(cacheScope, path) : null;
  function imagePreview(version?: WorkItem["versions"][number]) {
    if (!version || Math.max(version.width ?? 0, version.height ?? 0) <= 1600 || cached(version.file_path)) return;
    return version.preview_path;
  }
  function slidePreview(slide?: WorkItem["slides"][number]) {
    return slide && !fullscreenSlide && !cached(slide.preview_path) ? slide.display_path : undefined;
  }
  const previewPath = activeSlide ? slidePreview(activeSlide)
    : !compareMode && zoomLevel === 1 ? imagePreview(activeVersion) : undefined;
  const preview = useStudioBlob(previewPath, loadBlob, cacheScope);
  const usePreview = previewPath && !preview.error;
  const primaryPath = usePreview ? undefined : work.kind === "image" ? originalPath : activeSlide?.preview_path;
  const full = useStudioBlob(primaryPath, loadBlob, cacheScope);
  const primaryBlob = usePreview ? preview : full;
  // 仅使用当前版本或当前页的缓存作占位，自选封面可能属于另一版本或另一页。
  const placeholder = activeSlide ? cached(activeSlide.display_path) ?? cached(slideIdx === 0 ? work.thumbnail_path : activeSlide.thumbnail_path)
    : cached(activeVersion?.preview_path) ?? cached(activeVersion?.thumbnail_path ?? work.thumbnail_path);
  const displayed = primaryBlob.file || !placeholder ? primaryBlob : { ...primaryBlob, file: placeholder };
  const original = work.kind === "video" ? movie.file : cached(originalPath) ?? (work.kind === "image" ? full.file : null);

  // 当前资源就绪后才拉取相邻页，大图只预读受限尺寸的预览，不下载相邻视频。
  function adjacent(delta: number) {
    if (!cacheScope || !primaryBlob.file) return;
    if (activeSlide) {
      const slide = work.slides[slideIdx + delta];
      return slidePreview(slide) ?? slide?.preview_path;
    }
    const item = items[index + delta];
    if (item?.kind !== "image") return;
    return imagePreview(item.versions[item.versions.length - 1]);
  }
  useStudioBlob(adjacent(-1), loadBlob, cacheScope, "prefetch");
  useStudioBlob(adjacent(1), loadBlob, cacheScope, "prefetch");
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
      if (event.target instanceof Element && event.target.closest('[role="alertdialog"]')) return;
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
        if (panel || renaming) {
          event.preventDefault();
          event.stopPropagation();
          closePanel();
        }
        return;
      }
      if (renaming || panel) return;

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
    panel,
    closePanel,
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
    if (next === work.title) return closePanel();
    setBusyAction("rename");
    setError("");
    try {
      await onRename(work, next);
      closePanel();
      setTitleDraft(next);
    } catch (caught) {
      setError(failureMessage(caught));
    } finally {
      setBusyAction("");
    }
  }

  function loadOriginal(path: string) {
    return cacheScope ? loadSharedStudioBlob(cacheScope, path, loadBlob) : loadBlob(path);
  }

  async function downloadCurrent() {
    const outName = downloadFilename(work.title, work.filename, work.kind === "image" ? ".png" : work.kind === "video" ? ".mp4" : ".pptx");
    if (original) {
      downloadBlob(original.blob, outName);
      return;
    }
    if (!originalPath) return;
    setBusyAction("download");
    setError("");
    try {
      downloadBlob(await loadOriginal(originalPath), outName);
    } catch (caught) {
      setError(failureMessage(caught));
    } finally {
      setBusyAction("");
    }
  }

  async function startChatWithFile(prompt?: string) {
    if (!onStartChatWithWork) return;
    setBusyAction("chat");
    setError("");
    try {
      let attached: File | undefined;
      if (originalPath) {
        const blob = original?.blob ?? await loadOriginal(originalPath);
        const name = downloadFilename(work.title, work.filename, work.kind === "image" ? ".png" : ".pptx");
        attached = new File([blob], name, { type: blob.type || "application/octet-stream" });
      }
      onClose();
      onStartChatWithWork(work, attached, prompt);
    } catch {
      // Fallback to text-only handoff if file download fails.
      onClose();
      onStartChatWithWork(work, undefined, prompt);
    } finally {
      setBusyAction("");
    }
  }

  async function copyImage() {
    if (!originalPath) return;
    try {
      const ok = await copyImageBlobToClipboard(original?.blob ?? await loadOriginal(originalPath));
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


  const isCoverVersion = activeVersion?.key === activeCoverKey;
  const kindLabel = work.kind === "image" ? "图片" : work.kind === "video" ? "视频" : "演示文稿";
  const panelTitle = renaming ? "重命名" : creating ? "创作空间" : showInfo ? "作品信息" : "作品操作";
  const overlay = Boolean(panel || renaming);
  const chooseCover = onChooseCover && (
    <button type="button" onClick={() => { closePanel(); onChooseCover(work); }}>
      <ImageIcon size={18} aria-hidden="true" />选择预览封面
    </button>
  );
  const rename = <button type="button" onClick={() => { setPanel(null); setRenaming(true); }}><Pencil size={18} aria-hidden="true" />重命名</button>;
  const zoom = work.kind === "image" && !compareMode && (
    <button type="button" title="空格键切换倍率 (1x / 1.5x / 2x)" onClick={() => { if (panel) closePanel(); cycleZoom(); }}>
      {zoomLevel > 1
        ? <><ZoomOut size={16} aria-hidden="true" />{zoomLevel >= 2 ? "适应窗口" : `放大 ${Math.round(zoomLevel * 100)}%`}</>
        : <><ZoomIn size={16} aria-hidden="true" />放大检视</>}
    </button>
  );
  const compare = canCompare && originVersion && activeVersion && (
    <button type="button" title={`${originVersion.label} ↔ ${activeVersion.label}${keyboardHints ? " (快捷键 C)" : ""}`}
      onClick={() => { if (panel) closePanel(); setCompareMode(v => !v); setZoomLevel(1); setPan({ x: 0, y: 0 }); }}>
      {compareMode ? "退出对比" : "与原图对比"}
    </button>
  );
  const record = work.kind === "video" && work.task_id && onOpenRecord && (
    <button type="button" onClick={() => {
      onClose();
      onOpenRecord({ kind: "video", id: work.task_id!, conversation_id: null });
    }}>查看生成记录</button>
  );
  return (
    <StudioDialog title="作品详情" onClose={overlay ? closePanel : closePreview} immersive>
      <div className={`work-lightbox${creating ? " is-creating" : ""}${fill && !compareMode ? " is-filled" : ""}`} data-size={drawerSize}>
        <header className="work-viewer-bar" inert={overlay}>
          <button type="button" aria-label="关闭详情" title="返回作品" onClick={closePreview}><ChevronLeft /></button>
          <span aria-live="polite">{index + 1} / {total}</span>
          <button type="button" aria-pressed={work.starred} aria-label={work.starred ? "取消收藏" : "收藏"}
            disabled={busyAction === "star"} onClick={() => void handleStar()}>
            <Star size={21} fill={work.starred ? "currentColor" : "none"} aria-hidden="true" />
          </button>
          <button type="button" ref={actionButton} aria-label="更多操作" aria-expanded={panel === "menu"} onClick={() => setPanel("menu")}><Ellipsis /></button>
        </header>
        <div inert={overlay} ref={stageRef} className={`work-lightbox-stage${fullscreenSlide ? " is-fullscreen-slide" : ""}`}>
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
                    <StudioOriginal image={displayed} name={work.title} />
                  </div>
                </div>
              )
            ) : work.kind === "video" ? (
              movie.error ? (
                <div><p role="alert">{movie.error}</p><button type="button" onClick={movie.retry}>重新加载视频</button></div>
              ) : movie.src ? (
                <video key={work.key} controls playsInline preload="metadata" src={movie.src} onError={movie.onError} poster={covers?.[work.key]?.frame?.src ?? cached(work.thumbnail_path)?.url} aria-label={work.title} className="work-video-preview" />
              ) : <p role="status">正在加载视频…</p>
            ) : work.slides.length > 0 ? (
              <div className="work-slide-preview">
                <StudioOriginal image={displayed} name={`${work.title} 第 ${slideIdx + 1} 页`} />
              </div>
            ) : (
              <div className="work-slide-fallback">
                <Presentation size={44} aria-hidden="true" />
                <p>{work.title}</p>
              </div>
            )}
          </div>
          {work.kind === "presentation" && work.slides.length > 0 && (
            <div className="work-viewer-pages">
              <span>第 {slideIdx + 1} / {work.slides.length} 页</span>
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
          )}
        </div>
        <footer className="work-viewer-foot" inert={overlay}>
          <div className="work-viewer-byline">
            <h3 aria-label={work.title}>
              <button type="button" ref={infoButton} title="作品信息" aria-label="作品信息" aria-controls={showInfo ? infoId : undefined}
                aria-expanded={showInfo} onClick={() => setPanel("info")}>
                <strong>{work.title} <ChevronRight size={14} aria-hidden="true" /></strong>
                <small>{kindLabel}{activeVersion && ` · V${versionIdx + 1}`}{displaySize != null && ` · ${formatWorkBytes(displaySize)}`}</small>
              </button>
            </h3>
            {compareMode && compare}
            {zoomLevel > 1 && zoom}
            {work.kind === "image" && !compareMode && (
              <button type="button" aria-label={fill ? "显示完整图片" : "铺满屏幕"} onClick={() => setFill(!fill)}>
                {fill ? <Minimize2 size={19} /> : <Maximize2 size={19} />}
              </button>
            )}
            {work.kind === "video" && (
              <button type="button" title="播放速度" onClick={() => {
                const next = speed === 2 ? 1 : speed + 0.5;
                const video = stageRef.current?.querySelector("video");
                if (video) video.playbackRate = next;
                setSpeed(next);
              }}>{speed}×</button>
            )}
          </div>
          <div className="work-film-track">
            <div
              ref={stripRef}
              className="work-gallery-strip"
              role="group"
              aria-label="作品缩略图"
              onScroll={event => {
                const strip = event.currentTarget;
                const width = strip.children[0].clientWidth;
                if (width) setStripCenter(Math.max(0, Math.min(items.length - 1, Math.round(strip.scrollLeft / width))));
              }}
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
                if (!drag.moved) event.currentTarget.setPointerCapture?.(event.pointerId);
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
              {stripIndices.map((i, position) => {
                const item = items[i];
                const before = i - (stripIndices[position - 1] ?? -1) - 1;
                const after = position === stripIndices.length - 1 ? items.length - i - 1 : 0;
                return <button
                  key={item.key}
                  style={{ marginLeft: before * 46, marginRight: after * 46 }}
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
                  {item.thumbnail_path || covers?.[item.key]
                    ? <WorkPreview work={item} load={loadBlob} compact cacheScope={cacheScope} cover={covers?.[item.key]} />
                    : item.kind === "image" ? <ImageIcon /> : item.kind === "video" ? <Video /> : <Presentation />}
                </button>;
              })}
            </div>
          </div>
          <div className="work-viewer-nav">
            <button type="button" aria-label="上一件作品" disabled={index <= 0} onClick={() => onStep(-1)}><ChevronLeft /></button>
            <button type="button" ref={creatorButton} onClick={() => { setPanel("chat"); setDrawerSize(1); }}><Pencil size={16} />继续创作</button>
            <button type="button" aria-label="下一件作品" disabled={index >= total - 1} onClick={() => onStep(1)}><ChevronRight /></button>
          </div>
        </footer>
        {error && !overlay && <p role="alert" className="studio-error">{error}</p>}
        {overlay && (
          <div className="work-sheet-mask" onClick={event => { if (event.target === event.currentTarget) closePanel(); }}>
            <section id={infoId} aria-label={panelTitle} className="work-viewer-sheet studio-detail-info" data-panel={renaming ? "rename" : panel}>
              {creating && (
                <button type="button" aria-label="调整面板高度" className="work-drawer-rail"
                  onPointerDown={event => { railY.current = event.clientY; event.currentTarget.setPointerCapture(event.pointerId); }}
                  onPointerUp={event => {
                    const distance = railY.current - event.clientY;
                    setDrawerSize(size => Math.abs(distance) < 10 ? (size + 1) % 3 : Math.max(0, Math.min(2, size + Math.sign(distance))));
                  }}
                  onClick={event => { if (!event.detail) setDrawerSize(size => (size + 1) % 3); }} />
              )}
              <div className="work-sheet-head">
                {creating ? (["history", "chat", "prompt"] as const).map((tab, i) => (
                  <button key={tab} type="button" aria-pressed={panel === tab} onClick={() => { setPanel(tab); setDrawerSize(tab === "chat" ? 1 : 2); }}>
                    {["创作历史", "对话修改", "提示词"][i]}
                  </button>
                )) : <h2>{panelTitle}</h2>}
                <button type="button" aria-label="关闭面板" ref={dismissButton} onClick={closePanel}><X size={19} /></button>
              </div>
              {error && <p className="studio-error" role="alert">{error}</p>}
              <div className="work-sheet-content" key={panel}>
                {renaming && (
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
                    <button type="button" onClick={closePanel}>取消</button>
                  </form>
                )}
                {(showInfo || panel === "menu") && (
                  <div className="work-sheet-identity">
                    {work.thumbnail_path && <StudioThumb id={work.thumbnail_path} load={loadBlob} showPlaceholderText={false} cacheScope={cacheScope} />}
                    <strong>{work.title}</strong>
                  </div>
                )}
                {showInfo && <>
                  <dl>
                    {activeVersion && <><dt>当前版本</dt><dd>{activeVersion.label}</dd></>}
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
                  {work.projects.length > 0 && (
                    <div className="work-project-tags" aria-label="所属项目">
                      {work.projects.map(project => (
                        <span key={project.id} className="work-chip">{project.name}</span>
                      ))}
                    </div>
                  )}
                </>}
                {(showInfo || panel === "prompt") && <>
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
                  {!promptText && <p className="studio-muted">该作品没有提示词记录</p>}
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
                  {showInfo && <>{chooseCover}{rename}</>}
                </>}
                {panel === "history" && <>
                  {work.kind === "image" && work.versions.length > 0 && !fullscreenSlide && (
                    <div className="work-filmstrip-wrap">
                      <div className="work-history-preview">
                        <StudioOriginal image={displayed} name={work.title} />
                        <span>V{versionIdx + 1} · {versionIdx === work.versions.length - 1 ? "最新版" : "历史版本"}</span>
                      </div>
                      <div className="work-filmstrip" role="group" aria-label="编辑版本谱系">
                        <span className="studio-muted">{work.versions.length} 个版本 · 点击查看版本</span>
                        {work.versions.map((ver, idx) => (
                          <button
                            key={ver.key}
                            type="button"
                            className={`work-film-chip${idx === versionIdx ? " is-active" : ""}`}
                            aria-pressed={idx === versionIdx}
                            onClick={() => { setCompareMode(false); setVersionIdx(idx); setZoomLevel(1); setPan({ x: 0, y: 0 }); setConfirmVersionKey(null); }}
                          >
                            <StudioThumb id={ver.thumbnail_path} load={loadBlob} showPlaceholderText={false} cacheScope={cacheScope} />
                            <span className="work-version-number" aria-hidden="true">V{idx + 1}</span>
                            <span className="work-version-meta">
                              <strong>{ver.label}</strong>
                              <small aria-hidden="true">{idx === 0 ? "原始创作" : "修改版本"}{idx === work.versions.length - 1 && " · 最新版"}</small>
                            </span>
                            {versionIdx === idx && <small aria-hidden="true">当前</small>}
                          </button>
                        )).reverse()}
                      </div>
                      {work.versions.length > 1 && (onSetCover || onDeleteVersion) && activeVersion && (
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
                          <StudioThumb id={slide.thumbnail_path ?? slide.preview_path} load={loadBlob} showPlaceholderText={false} cacheScope={cacheScope} />
                          <span>{slide.label}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  {!work.versions.length && work.slides.length < 2 && <p>{work.title} · {new Date(displayTime).toLocaleDateString("zh-CN")}</p>}
                  {record}
                </>}
                {panel === "chat" && <>
                  {promptText && <p className="work-chat-prompt">{promptText}</p>}
                  <div className="work-sheet-identity">
                    {(activeVersion?.thumbnail_path || work.thumbnail_path) && <StudioThumb id={activeVersion?.thumbnail_path || work.thumbnail_path!} load={loadBlob} cacheScope={cacheScope} showPlaceholderText={false} />}
                    <strong>{activeVersion?.label ?? work.title}</strong>
                  </div>
                  {record}
                  {work.kind !== "video" && onStartChatWithWork && (
                    <div className="work-draft-chips">
                      {(work.kind === "image" ? ["暖色日落", "黑白胶片", "提亮画面", "冷色调"] : ["缩短标题", "优化节奏"]).map(text => (
                        <button type="button" key={text} onClick={() => setDraft(text)}>{text}</button>
                      ))}
                    </div>
                  )}
                  {work.conversation_id != null && onOpenConversation && (
                    <button type="button" onClick={() => { onClose(); onOpenConversation(work.conversation_id!); }}>查看创作对话</button>
                  )}
                </>}
                {panel === "menu" && <>
                  <button type="button" onClick={() => setPanel("info")}><Info size={18} />作品信息</button>
                  {chooseCover}
                  {rename}
                  <button type="button" onClick={() => { setPanel("history"); setDrawerSize(2); }}><MessageCircle size={18} />查看创作详情</button>
                  {compare}
                  {zoom}
                  {(work.kind === "image" || work.download_path) && (
                    <button
                      type="button"
                      disabled={!originalPath || busyAction === "download"}
                      onClick={() => void downloadCurrent()}
                    >
                      <Download size={15} aria-hidden="true" />
                      {busyAction === "download" ? "正在下载…" : work.kind === "image" ? "下载原图" : work.kind === "video" ? "下载视频" : "下载 PPTX"}
                    </button>
                  )}
                  {work.kind === "image" && (
                    <button type="button" disabled={!originalPath} onClick={() => void copyImage()}>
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
                  {work.conversation_id != null && onOpenConversation && (work.kind === "image" || Boolean(work.download_path)) && (
                    <button type="button" onClick={() => { onClose(); onOpenConversation(work.conversation_id!); }}>
                      查看所属对话
                    </button>
                  )}
                  {record}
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
                    onClick={() => onTrash(work)}
                  >
                    <Trash2 size={14} aria-hidden="true" />移入回收站
                  </button>
                </>}
              </div>
              {panel === "chat" && work.kind !== "video" && onStartChatWithWork && (
                <form className="work-composer" onSubmit={event => { event.preventDefault(); void startChatWithFile(draft.trim()); }}>
                  <textarea aria-label="修改要求" placeholder="描述你想修改的地方…" maxLength={500} value={draft}
                    onChange={event => setDraft(event.target.value)}
                    onKeyDown={event => {
                      if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing && draft.trim()) {
                        event.currentTarget.form?.requestSubmit();
                      }
                    }} />
                  <div><small>{activeVersion && `基于 V${versionIdx + 1} · `}带入新对话</small>
                    <button type="submit" className="studio-primary" aria-label="带入新对话" disabled={!draft.trim() || busyAction === "chat"}><ArrowUp size={19} /></button>
                  </div>
                </form>
              )}
              {creating && panel !== "chat" && (
                <div className="work-creator-dock">
                  {compare}
                  <button className="studio-primary" type="button" onClick={() => { setPanel("chat"); setDrawerSize(1); }}>继续创作</button>
                </div>
              )}
            </section>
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

import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Archive,
  ArrowDownWideNarrow,
  ArrowUpWideNarrow,
  Check,
  Copy,
  Download,
  Ellipsis,
  Layers,
  Pencil,
  LayoutGrid,
  RefreshCw,
  Search,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { PageMemory, useGalleryScroll, usePageState } from "../../app/pageMemory";
import { useMediaQuery } from "../../hooks/useKeyboardHints";
import { Popover, PopoverContent } from "../../components/ui/Popover";
import { PageLoading } from "../../components/PageLoading";
import { ActionButton } from "../../components/ui/ActionButton";
import { downloadBlob } from "../chat/result-files";
import "./ImageWorkspace.css";
import { layoutImageHistory } from "./imageHistoryLayout";
import type { StudioConnection } from "./ImageWorkspacePage";
import { createProjectsApi, type Project } from "./projectsApi";
import { canChooseCover, WorkCoverPicker, WorkPreview, type WorkCover } from "./WorkPreview";
import { failureMessage } from "./useImageWorkspace";
import { buildProjectItem, copyImageBlobToClipboard, formatWorkBytes, WorkLightbox } from "./WorkLightbox";
import { createWorksApi, downloadFilename, type WorkItem, type WorkKind, type WorksListResponse, type WorkSort } from "./worksApi";
import "./WorksPage.css";

const filters: Record<WorkKind, string> = { image: "图片", presentation: "演示文稿", video: "视频" };
const PAGE_SIZE = 24;

type WorksSnapshot = {
  created: number;
  response: WorksListResponse;
};

function timelineLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "更早";
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const targetDay = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startOfToday - targetDay) / 86_400_000);
  if (diffDays <= 0) return "今天";
  if (diffDays < 7) return "本周";
  return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月`;
}

function groupByTimeline(items: WorkItem[]) {
  const groups: Array<{ label: string; items: WorkItem[] }> = [];
  for (const item of items) {
    const label = timelineLabel(item.created_at);
    const existing = groups.find(group => group.label === label);
    if (existing) existing.items.push(item);
    else groups.push({ label, items: [item] });
  }
  return groups;
}

/**
 * 我的作品：统一展示生成的图片（同源版本自动折叠）、演示文稿与生成或导入的视频，
 * 提供搜索、轻收藏、重命名、Shift 连选、多选批量处理及可撤销软删除回收站。
 */
export function WorksPage({
  apiBase,
  accessToken,
  fetchJson,
  ready,
  active = true,
  userScope,
  embedded = false,
  onOpenRecord,
  linkedWork,
  onCloseLinkedWork,
  onReusePrompt,
  onEditTask,
  onOpenConversation,
  onStartChatWithWork,
  onProjectsChanged,
}: StudioConnection & {
  embedded?: boolean;
  workspaceActions?: ReactNode;
  onOpenImages: () => void;
  onOpenRecord?: (record: { kind: "presentation" | "video"; id: string; conversation_id: number | null }) => void;
  linkedWork?: string;
  onCloseLinkedWork?: () => void;
  onReusePrompt?: (prompt: string) => void;
  onEditTask?: (taskId: string, editInitially: boolean) => void;
  onOpenConversation?: (conversationId: number) => void;
  onStartChatWithWork?: (work: WorkItem, file?: File) => void;
  onProjectsChanged?: () => void;
  userScope?: string;
}) {
  const api = useMemo(() => createWorksApi(apiBase, accessToken, fetchJson), [apiBase, accessToken, fetchJson]);
  const projectsApi = useMemo(() => createProjectsApi(fetchJson), [fetchJson]);
  const memory = useContext(PageMemory);
  const cacheScope = `${apiBase}:${userScope || (accessToken ? "auth" : "anon")}`;

  const [filter, setFilter] = usePageState<WorkKind>("works.filter", "image");
  const [starredOnly, setStarredOnly] = useState(false);
  const [trashMode, setTrashMode] = useState(false);
  const [queryInput, setQueryInput] = useState("");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<WorkSort>("newest");
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);

  const canUseSnapshot = ready && !linkedWork && !embedded && filter === "image" && !starredOnly && !trashMode && !query && sort === "newest" && offset === 0;
  const [initialSnapshot] = useState(() => (canUseSnapshot ? memory?.get("works.snapshot.v2") as WorksSnapshot | undefined : undefined));
  const snapshotRef = useRef(initialSnapshot);

  const [items, setItems] = useState<WorkItem[]>(initialSnapshot?.response.items ?? []);
  const [total, setTotal] = useState(initialSnapshot?.response.total ?? 0);
  const [hasMore, setHasMore] = useState(initialSnapshot?.response.has_more ?? false);
  const [counts, setCounts] = useState(() => ({
    image: initialSnapshot?.response.counts.image ?? 0,
    presentation: initialSnapshot?.response.counts.presentation ?? 0,
    video: initialSnapshot?.response.counts.video ?? 0,
    trash: initialSnapshot?.response.counts.trash ?? 0,
  }));
  const [loading, setLoading] = useState(!initialSnapshot);
  const [hasLoadedOnce, setHasLoadedOnce] = useState(Boolean(initialSnapshot));
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [openRename, setOpenRename] = useState(false);
  const [linkedResolved, setLinkedResolved] = useState<{ key: string; item: WorkItem | null } | null>(null);
  const [contextMenu, setContextMenu] = useState<{ work: WorkItem; x: number; y: number } | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchProjectOpen, setBatchProjectOpen] = useState(false);
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [projects, setProjects] = useState<Project[] | null>(null);
  const [projectsLoading, setProjectsLoading] = useState(false);

  const [toast, setToast] = useState<{ message: string; undoKeys?: string[] } | null>(null);
  const toastTimer = useRef<number>(0);
  const confirmTimer = useRef<number>(0);
  const copiedTimer = useRef<number>(0);
  const lastSelectedKey = useRef<string | null>(null);
  const batchPopoverRef = useRef<HTMLDivElement>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const loadMoreRef = useRef<HTMLDivElement>(null);

  const [view, setView] = usePageState("works.view", "comfortable");
  const [covers, setCovers] = usePageState<Record<string, WorkCover>>("works.covers", {});
  const [coverWork, setCoverWork] = useState<WorkItem | null>(null);
  const masonry = filter === "image" && (trashMode || view === "masonry");
  const display = view === "masonry" ? "comfortable" : view;
  const scroll = useGalleryScroll(`${filter}:${trashMode ? "trash" : view}`);
  const searchRef = useRef<HTMLInputElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const compact = useMediaQuery("(max-width: 820px)");
  const [searching, setSearching] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);

  useEffect(() => {
    if (!compact || !active) setToolsOpen(false);
  }, [compact, active]);

  function closeSearch() {
    setSearching(false);
    setQueryInput("");
    setQuery("");
    setOffset(0);
    requestAnimationFrame(() => searchButton.current?.focus());
  }
  const timelineHost = useRef<HTMLDivElement>(null);
  const [gallerySize, setGallerySize] = useState({ width: 0, gap: 8 });

  const showToast = useCallback((message: string, undoKeys?: string[]) => {
    window.clearTimeout(toastTimer.current);
    setToast({ message, undoKeys });
    toastTimer.current = window.setTimeout(() => setToast(null), undoKeys?.length ? 5000 : 2400);
  }, []);

  const armConfirm = useCallback((key: string) => {
    window.clearTimeout(confirmTimer.current);
    setConfirmKey(key);
    confirmTimer.current = window.setTimeout(() => setConfirmKey(null), 3500);
  }, []);

  const markCardCopied = useCallback((key: string) => {
    window.clearTimeout(copiedTimer.current);
    setCopiedKey(key);
    copiedTimer.current = window.setTimeout(() => setCopiedKey(null), 1400);
  }, []);

  useEffect(() => () => {
    window.clearTimeout(toastTimer.current);
    window.clearTimeout(confirmTimer.current);
    window.clearTimeout(copiedTimer.current);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setQuery(queryInput);
      setOffset(0);
    }, queryInput.trim() ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  useEffect(() => {
    const host = timelineHost.current;
    if (!host || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const width = Math.floor(entry.contentRect.width);
      setGallerySize(old => (old.width === width ? old : { ...old, width }));
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, [filter, trashMode, items.length]);

  useEffect(() => {
    if (!batchProjectOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!batchPopoverRef.current?.contains(event.target as Node)) {
        setBatchProjectOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [batchProjectOpen]);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onPointerDown = (event: PointerEvent) => {
      if (!contextMenuRef.current?.contains(event.target as Node)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    const scroller = scroll.current;
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    scroller?.addEventListener("scroll", close, { passive: true });
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      scroller?.removeEventListener("scroll", close);
    };
  }, [contextMenu, scroll]);

  useEffect(() => {
    if (!active || !hasMore || loading || loadingMore || error) return;
    const node = loadMoreRef.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          setOffset(items.length);
        }
      },
      { root: scroll.current, rootMargin: "240px 0px" }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [active, hasMore, loading, loadingMore, error, items.length, scroll]);

  const invalidateSnapshot = useCallback(() => {
    snapshotRef.current = undefined;
    if (!embedded) memory?.delete("works.snapshot.v2");
  }, [embedded, memory]);

  useEffect(() => {
    if (!active || !ready) return;
    const freshSnapshot = snapshotRef.current;
    const defaultView = filter === "image" && !starredOnly && !trashMode && !query && sort === "newest" && offset === 0 && !linkedWork;
    if (freshSnapshot && defaultView && !retry && Date.now() - freshSnapshot.created < 15_000) {
      setLoading(false);
      setHasLoadedOnce(true);
      return;
    }
    snapshotRef.current = undefined;

    const controller = new AbortController();
    if (offset === 0) setLoading(true);
    else setLoadingMore(true);
    setError("");

    api.list({ kind: filter, q: query, starred: starredOnly, trashed: trashMode, sort, limit: PAGE_SIZE, offset, signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        setItems(previous => (offset === 0 ? result.items : [...new Map([...previous, ...result.items].map(item => [item.key, item])).values()]));
        setTotal(result.total);
        setHasMore(result.has_more);
        setCounts({ ...result.counts, video: result.counts.video ?? 0 });
        if (defaultView && !embedded) {
          memory?.set("works.snapshot.v2", { created: Date.now(), response: result } satisfies WorksSnapshot);
        }
      })
      .catch(caught => {
        if (!controller.signal.aborted) setError(failureMessage(caught));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setHasLoadedOnce(true);
          setLoading(false);
          setLoadingMore(false);
        }
      });

    return () => controller.abort();
  }, [active, ready, api, filter, starredOnly, trashMode, query, sort, offset, retry, linkedWork, embedded, memory]);

  useEffect(() => {
    if (!active || !ready || !linkedWork) {
      setLinkedResolved(null);
      return;
    }
    const existing = items.find(item => item.key === linkedWork);
    if (existing) {
      setLinkedResolved({ key: linkedWork, item: existing });
      return;
    }
    const controller = new AbortController();
    api.item(linkedWork, controller.signal)
      .then(item => { if (!controller.signal.aborted) setLinkedResolved({ key: linkedWork, item }); })
      .catch(() => { if (!controller.signal.aborted) setLinkedResolved({ key: linkedWork, item: null }); });
    return () => controller.abort();
  }, [active, ready, linkedWork, api, items]);

  const ensureProjects = useCallback(() => {
    if (projects !== null || projectsLoading) return;
    const controller = new AbortController();
    setProjectsLoading(true);
    projectsApi.list(controller.signal)
      .then(result => setProjects(result.items.filter(project => project.status === "active")))
      .catch(() => setProjects([]))
      .finally(() => setProjectsLoading(false));
  }, [projects, projectsLoading, projectsApi]);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || toolsOpen) return;
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return;
      const target = document.activeElement as HTMLElement | null;
      const inInput = target?.tagName === "INPUT" || target?.tagName === "TEXTAREA" || target?.tagName === "SELECT";

      if (event.key === "Escape") {
        if (compact && (searching || target === searchRef.current)) {
          event.preventDefault();
          closeSearch();
          return;
        }
        if (batchProjectOpen) {
          setBatchProjectOpen(false);
          return;
        }
        if (selectMode) {
          setSelectMode(false);
          setSelectedIds(new Set());
          lastSelectedKey.current = null;
          return;
        }
        if (target === searchRef.current) {
          searchRef.current?.blur();
        }
        return;
      }

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a" && selectMode && !trashMode && !inInput) {
        event.preventDefault();
        setSelectedIds(new Set(items.map(item => item.key)));
        return;
      }

      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey || inInput) return;
      event.preventDefault();
      if (compact) setSearching(true);
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, batchProjectOpen, selectMode, trashMode, items, compact, searching, toolsOpen]);

  const openedIndex = selectedKey ? items.findIndex(item => item.key === selectedKey) : -1;
  const openedWork = openedIndex >= 0
    ? items[openedIndex]
    : (linkedWork && linkedResolved?.key === linkedWork ? linkedResolved.item : null);

  function closeWork() {
    setSelectedKey(null);
    setOpenRename(false);
    if (linkedWork) onCloseLinkedWork?.();
  }

  function refreshAll() {
    invalidateSnapshot();
    setOffset(0);
    setRetry(value => value + 1);
  }

  function switchFilter(next: WorkKind) {
    if (next === filter) return;
    setFilter(next);
    setOffset(0);
    setSelectedIds(new Set());
    lastSelectedKey.current = null;
    setConfirmKey(null);
    setSelectedKey(null);
    setOpenRename(false);
    setContextMenu(null);
  }

  function updateItemState(workKey: string, updated: WorkItem) {
    setItems(prev => prev.map(item => (item.key === workKey ? updated : item)));
    setLinkedResolved(prev => (prev?.key === workKey ? { key: workKey, item: updated } : prev));
  }

  async function handleRename(work: WorkItem, title: string) {
    const updated = await api.patch(work.key, { title });
    invalidateSnapshot();
    updateItemState(work.key, updated);
    showToast("已重命名作品");
  }

  async function handleToggleStar(work: WorkItem) {
    const nextStar = !work.starred;
    const updated = await api.patch(work.key, { starred: nextStar });
    invalidateSnapshot();
    setItems(prev => {
      if (starredOnly && !nextStar) return prev.filter(item => item.key !== work.key);
      return prev.map(item => (item.key === work.key ? updated : item));
    });
    showToast(nextStar ? "已加入收藏" : "已取消收藏");
  }

  async function handleTrashItems(keys: string[]) {
    if (!keys.length) return;
    await api.batchTrash(keys, true);
    invalidateSnapshot();
    setItems(prev => prev.filter(item => !keys.includes(item.key)));
    if (selectedKey && keys.includes(selectedKey)) setSelectedKey(null);
    setSelectedIds(new Set());
    lastSelectedKey.current = null;
    showToast(`已将 ${keys.length} 件作品移入回收站`, keys);
    setOffset(0);
    setRetry(value => value + 1);
  }

  async function handleUndoTrash(keys: string[]) {
    await api.batchTrash(keys, false);
    invalidateSnapshot();
    showToast(`已恢复 ${keys.length} 件作品`);
    setOffset(0);
    setRetry(value => value + 1);
  }

  async function handleRestoreItem(work: WorkItem) {
    await api.patch(work.key, { trashed: false });
    invalidateSnapshot();
    setConfirmKey(null);
    showToast(`已恢复「${work.title}」`);
    setOffset(0);
    setRetry(value => value + 1);
  }

  async function handlePurgeItem(work: WorkItem) {
    await api.purge(work.key);
    invalidateSnapshot();
    setConfirmKey(null);
    showToast("已彻底删除");
    setOffset(0);
    setRetry(value => value + 1);
  }

  async function handleEmptyTrash() {
    await api.emptyTrash();
    invalidateSnapshot();
    setConfirmKey(null);
    showToast("已清空回收站");
    setOffset(0);
    setRetry(value => value + 1);
  }

  async function handleSetCover(work: WorkItem, versionKey: string) {
    const updated = await api.setCover(work.key, versionKey);
    invalidateSnapshot();
    updateItemState(work.key, updated);
    showToast("已设为主封面");
  }

  async function handleDeleteVersion(work: WorkItem, versionKey: string) {
    const updated = await api.deleteVersion(versionKey);
    invalidateSnapshot();
    updateItemState(work.key, updated);
    if (updated.key !== work.key) {
      if (selectedKey === work.key) setSelectedKey(updated.key);
      if (linkedResolved?.key === work.key) setLinkedResolved({ key: updated.key, item: updated });
    }
    if (work.projects.length > 0) onProjectsChanged?.();
    showToast("已删除该版本");
  }

  async function handleExportPdf(work: WorkItem) {
    const pdf = await api.exportPdf(work.key);
    downloadBlob(pdf, downloadFilename(work.title, work.filename, "", ".pdf"));
    showToast("已导出 PDF");
  }

  async function handleToggleProject(work: WorkItem, project: Project, linked: boolean) {
    const refItem = buildProjectItem(work);
    if (!refItem) return;
    const controller = new AbortController();
    if (linked) await projectsApi.removeItem(project.id, refItem, controller.signal);
    else await projectsApi.addItem(project.id, refItem, controller.signal);
    invalidateSnapshot();
    onProjectsChanged?.();
    const nextProjects = linked
      ? work.projects.filter(item => item.id !== project.id)
      : [...work.projects, { id: project.id, name: project.name }];
    setItems(prev => prev.map(item => (item.key === work.key ? { ...item, projects: nextProjects } : item)));
    showToast(linked ? `已从「${project.name}」移除` : `已加入项目「${project.name}」`);
  }

  async function handleBatchProject(project: Project) {
    const targets = items.filter(item => selectedIds.has(item.key) && item.project_ref);
    if (!targets.length) return;
    setBatchBusy(true);
    const controller = new AbortController();
    try {
      await Promise.all(targets.map(work => projectsApi.addItem(project.id, buildProjectItem(work)!, controller.signal)));
      invalidateSnapshot();
      onProjectsChanged?.();
      setItems(prev => prev.map(work => {
        if (!selectedIds.has(work.key) || !work.project_ref) return work;
        if (work.projects.some(p => p.id === project.id)) return work;
        return { ...work, projects: [...work.projects, { id: project.id, name: project.name }] };
      }));
      setBatchProjectOpen(false);
      showToast(`已将 ${targets.length} 件作品加入项目「${project.name}」`);
    } catch (caught) {
      showToast(failureMessage(caught));
    } finally {
      setBatchBusy(false);
    }
  }

  async function handleBatchZip() {
    const keys = [...selectedIds];
    if (!keys.length) return;
    setBatchBusy(true);
    try {
      const zip = await api.batchDownload(keys);
      downloadBlob(zip, "tuantuan-works.zip");
      showToast(`已打包下载 ${keys.length} 件作品`);
    } catch (caught) {
      showToast(failureMessage(caught));
    } finally {
      setBatchBusy(false);
    }
  }

  async function quickDownload(work: WorkItem) {
    if (!work.download_path) return;
    try {
      const file = await api.blob(work.download_path);
      downloadBlob(file, downloadFilename(work.title, work.filename));
    } catch (caught) {
      showToast(failureMessage(caught));
    }
  }

  async function quickCopyImage(work: WorkItem) {
    if (!work.download_path) return;
    try {
      const file = await api.blob(work.download_path);
      const ok = await copyImageBlobToClipboard(file);
      if (ok) {
        markCardCopied(work.key);
        showToast("已复制图片到剪贴板");
      } else {
        showToast("当前浏览器不支持直接复制图片");
      }
    } catch (caught) {
      showToast(failureMessage(caught));
    }
  }

  function toggleSelection(key: string, shiftKey = false) {
    if (shiftKey && lastSelectedKey.current) {
      const start = items.findIndex(item => item.key === lastSelectedKey.current);
      const end = items.findIndex(item => item.key === key);
      if (start >= 0 && end >= 0) {
        const [low, high] = start < end ? [start, end] : [end, start];
        setSelectedIds(prev => {
          const next = new Set(prev);
          for (let idx = low; idx <= high; idx++) next.add(items[idx].key);
          return next;
        });
        lastSelectedKey.current = key;
        return;
      }
    }
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    lastSelectedKey.current = key;
  }

  const groups = useMemo(() => groupByTimeline(items), [items]);
  const hasActiveFilters = starredOnly || query.trim().length > 0;
  const isEmptyView = !items.length && !hasActiveFilters && !trashMode && !counts.trash;
  const linkedMissing = Boolean(linkedWork && linkedResolved?.key === linkedWork && linkedResolved.item === null);
  const dockVisible = selectMode && !trashMode;

  const searchBox = (
    <label className="works-search-box">
      <Search size={14} aria-hidden="true" />
      <input
        ref={searchRef}
        autoFocus={compact}
        type="search"
        aria-label="搜索作品"
        placeholder="搜索文件名、描述或模型"
        title="搜索文件名、描述或模型"
        value={queryInput}
        maxLength={120}
        onChange={event => setQueryInput(event.target.value)}
      />
      {!queryInput && <kbd className="works-kbd" aria-hidden="true">/</kbd>}
      {queryInput && (
        <button type="button" aria-label="清空搜索" onClick={() => { setQueryInput(""); setQuery(""); setOffset(0); }}>
          <X size={13} aria-hidden="true" />
        </button>
      )}
    </label>
  );
  const tools = (
    <>
      <button
        type="button"
        className="works-chip-toggle"
        aria-pressed={starredOnly}
        onClick={() => { setToolsOpen(false); setStarredOnly(v => !v); setOffset(0); }}
      >
        <Star size={14} fill={starredOnly ? "currentColor" : "none"} aria-hidden="true" />
        <span>收藏</span>
      </button>

      {!trashMode && (
        <label className="works-sort" title="显示方式">
          <LayoutGrid aria-hidden="true" />
          {compact && <span>显示</span>}
          <select aria-label="显示方式" className="works-sort-select" value={masonry ? view : display}
            onChange={event => setView(event.target.value)}>
            <option value="comfortable">舒适列表</option>
            <option value="compact">紧凑列表</option>
            <option value="dual">双列网格</option>
            <option value="triple">三列网格</option>
            <option value="pure">纯图模式</option>
            {filter === "image" && <option value="masonry">瀑布流</option>}
          </select>
        </label>
      )}
      <label className="works-sort" title={sort === "newest" ? "最新优先" : "最早优先"}>
        {sort === "newest" ? <ArrowDownWideNarrow aria-hidden="true" /> : <ArrowUpWideNarrow aria-hidden="true" />}
        {compact && <span>排序</span>}
        <select
          aria-label="排序方式"
          className="works-sort-select"
          value={sort}
          onChange={event => { setSort(event.target.value as WorkSort); setOffset(0); }}
        >
          <option value="newest">最新优先</option>
          <option value="oldest">最早优先</option>
        </select>
      </label>

      {!trashMode && (
        <button
          type="button"
          className="works-chip-toggle"
          aria-pressed={selectMode}
          onClick={() => {
            setToolsOpen(false);
            setSelectMode(v => !v);
            setSelectedIds(new Set());
            lastSelectedKey.current = null;
            setBatchProjectOpen(false);
          }}
        >
          <Check size={14} aria-hidden="true" />
          <span>选择</span>
        </button>
      )}

      <button
        type="button"
        className="works-chip-toggle"
        aria-pressed={trashMode}
        onClick={() => {
          setToolsOpen(false);
          setTrashMode(v => !v);
          setSelectMode(false);
          setSelectedIds(new Set());
          lastSelectedKey.current = null;
          setConfirmKey(null);
          setOffset(0);
        }}
      >
        <Trash2 size={14} aria-hidden="true" />
        <span>回收站</span>
        {counts.trash > 0 && <span className="works-tab-count">{counts.trash}</span>}
      </button>

      <button
        type="button"
        className="works-refresh"
        aria-label="刷新作品"
        title="刷新作品"
        disabled={loading}
        onClick={() => { setToolsOpen(false); refreshAll(); }}
      >
        <RefreshCw size={15} aria-hidden="true" />{compact && "刷新作品"}
      </button>
    </>
  );

  return (
    <section className="studio works-upgraded" aria-label="我的作品">
      <header className="studio-head works-page-head">
        <div className="works-page-heading">
          <p className="studio-kicker">创作空间</p>
          {embedded ? <h2>我的作品</h2> : <h1>我的作品</h1>}
          <p>生成的图片、演示文稿和视频都会汇集在这里，随时查看、对比版本、整理或继续创作。</p>
        </div>
      </header>

      <div ref={scroll} className={`studio-scroll${dockVisible ? " has-batch-dock" : ""}`} aria-busy={loading}>
        <div className={`works-filter-bar${isEmptyView ? " is-empty" : ""}`}>
          {compact && (searching || queryInput) ? <>
            {searchBox}
            <button type="button" className="works-cancel-search" onClick={closeSearch}>取消</button>
          </> : <div className="works-filter-left">
              <div className="final-work-filters" role="group" aria-label="作品类型">
                {(Object.keys(filters) as WorkKind[]).map(value => (
                  <ActionButton
                    key={value}
                    variant="secondary"
                    aria-pressed={filter === value}
                    onClick={() => switchFilter(value)}
                  >
                    <span>{filters[value]}</span>
                    {counts[value] > 0 && <span className="works-tab-count">{counts[value]}</span>}
                  </ActionButton>
                ))}
              </div>
          </div>}
          {compact ? <>
            {!searching && !queryInput && !isEmptyView && <button type="button" className="works-quick" aria-label="搜索作品" ref={searchButton}
              onClick={() => setSearching(true)}><Search size={19} /></button>}
            <Popover.Root open={toolsOpen} onOpenChange={setToolsOpen}>
              <Popover.Trigger className="works-quick" aria-label="更多操作" data-filtered={starredOnly || sort === "oldest"}>
                <Ellipsis size={21} />
              </Popover.Trigger>
              <PopoverContent align="end" className="works-tools-popup" aria-label="作品操作">
                {tools}
              </PopoverContent>
            </Popover.Root>
          </> : !isEmptyView && <div className="works-filter-right">{searchBox}{tools}</div>}
        </div>

        {trashMode && (
          <div className="works-trash-banner">
            <div>
              <strong>回收站</strong>
              <span>移入回收站的作品可随时恢复；彻底删除后将不再展示。</span>
            </div>
            <div className="works-trash-actions">
              <button
                type="button"
                className={confirmKey === "empty-trash" ? "works-confirm-danger" : "work-danger-btn"}
                data-confirm={confirmKey === "empty-trash" ? "true" : undefined}
                disabled={counts.trash === 0}
                onClick={() => {
                  if (confirmKey === "empty-trash") void handleEmptyTrash();
                  else armConfirm("empty-trash");
                }}
              >
                {confirmKey === "empty-trash" ? "确认清空？" : "清空回收站"}
              </button>
              <button type="button" className="studio-primary" onClick={() => { setTrashMode(false); setConfirmKey(null); setOffset(0); }}>返回作品</button>
            </div>
          </div>
        )}

        {linkedMissing && <p role="status" className="works-status-note">关联的作品已不存在。</p>}
        {error && <p role="alert" className="studio-error">作品列表未能读取：{error} <button type="button" onClick={refreshAll}>重新加载</button></p>}

        {loading && !items.length && !hasLoadedOnce ? (
          <PageLoading label="正在读取作品…" layout="gallery" />
        ) : !error && !items.length ? (
          <div className="studio-empty">
            <Archive aria-hidden="true" />
            <h2>{trashMode ? `回收站里没有${filters[filter]}` : hasActiveFilters ? "没有符合条件的作品" : `还没有${filters[filter]}`}</h2>
            <p>
              {trashMode
                ? "删除的作品会暂存在这里，随时可恢复。"
                : hasActiveFilters
                  ? "尝试调整搜索关键词或关闭收藏筛选。"
                  : filter === "video"
                    ? "生成成功或导入到我的文件的视频会显示在这里。"
                    : "在工作台生成图片或 PPT 后，会自动出现在这里。"}
            </p>
            {trashMode ? (
              <button type="button" onClick={() => { setTrashMode(false); setConfirmKey(null); setOffset(0); }}>
                返回作品
              </button>
            ) : hasActiveFilters ? (
              <button
                type="button"
                onClick={() => { setStarredOnly(false); setQueryInput(""); setQuery(""); setOffset(0); }}
              >
                清空筛选条件
              </button>
            ) : null}
          </div>
        ) : null}

        <div ref={timelineHost} className={`works-timeline-host${loading && items.length ? " is-refreshing" : ""}`}>
          {groups.map(group => {
            const layout = masonry && gallerySize.width >= 100
              ? layoutImageHistory(
                group.items.map(item => (item.width && item.height ? item.width / item.height : 0)),
                gallerySize.width,
                { gap: gallerySize.gap, captionHeight: 0 },
              )
              : null;
            const tiles = layout
              ? layout.tiles.map(tile => ({ work: group.items[tile.index], tile }))
              : group.items.map(work => ({ work, tile: null }));

            return (
              <section key={group.label} className="works-timeline-group" aria-label={group.label}>
                <div className="works-timeline-head">
                  <h2>{group.label}</h2>
                  <span>{group.items.length}</span>
                  <div className="works-timeline-line" aria-hidden="true" />
                </div>

                <div
                  className={`studio-grid ${masonry ? "studio-image-gallery" : trashMode ? "works-ppt-grid" : `works-gallery is-${display}`}${layout ? " studio-image-gallery-packed" : ""}`}
                  style={layout ? { height: layout.height } : undefined}
                >
                  {tiles.map(({ work, tile }) => {
                    const selected = selectedIds.has(work.key);
                    const verCount = work.versions.length;
                    const showPptSummary = work.kind === "presentation" && Boolean(work.summary.trim()) && work.summary.trim() !== work.title.trim();
                    const confirmArmed = confirmKey === work.key;

                    return (
                      <article
                        key={work.key}
                        className={`studio-card works-card${selected ? " is-selected" : ""}${selectMode ? " is-selecting" : ""}${work.starred ? " is-starred" : ""}${work.kind === "image" && verCount > 1 ? " has-versions" : ""}`}
                        style={tile ? { insetInlineStart: tile.x, top: tile.y, width: tile.width, height: tile.height } : undefined}
                        onContextMenu={trashMode ? undefined : event => {
                          event.preventDefault();
                          const x = Math.min(event.clientX, Math.max(12, window.innerWidth - 196));
                          const y = Math.min(event.clientY, Math.max(12, window.innerHeight - 360));
                          setContextMenu({ work, x, y });
                        }}
                      >
                        <button
                          type="button"
                          className="studio-gallery-open"
                          aria-label={`打开 ${work.title}`}
                          onClick={event => {
                            if (selectMode && !trashMode) {
                              toggleSelection(work.key, event.shiftKey);
                              return;
                            }
                            if (trashMode) return;
                            if (work.kind === "presentation" && work.origin === "record" && !work.slides.length && onOpenRecord) {
                              const rawId = work.key.split(":")[1] || work.key;
                              onOpenRecord({ kind: "presentation", id: rawId, conversation_id: work.conversation_id });
                              return;
                            }
                            setOpenRename(false);
                            setSelectedKey(work.key);
                          }}
                        >
                          <span className="studio-card-cover">
                            <WorkPreview work={work} load={api.blob} cacheScope={cacheScope} cover={covers[work.key]}
                              compact={display === "compact" || trashMode || selectMode} />
                          </span>
                          {!masonry && (
                            <span className="studio-card-body studio-gallery-title">
                              <strong>{work.title}</strong>
                              {!trashMode && (
                                <span className="works-file-meta">
                                  {work.size_bytes != null ? `${formatWorkBytes(work.size_bytes)} · ` : ""}
                                  {work.created_at.slice(0, 10)}
                                </span>
                              )}
                              {work.kind === "video" && (
                                <span className="works-ppt-summary">{work.origin === "library" ? "我的文件导入" : work.origin === "archived" ? "生成 · 已归档" : "视频生成"}</span>
                              )}
                              {showPptSummary && <span className="works-ppt-summary">{work.summary}</span>}
                              {work.projects.length > 0 && (
                                <span className="works-card-projects">
                                  {work.projects.slice(0, 2).map(proj => (
                                    <span key={proj.id}>{proj.name}</span>
                                  ))}
                                  {work.projects.length > 2 && <span>+{work.projects.length - 2}</span>}
                                </span>
                              )}
                            </span>
                          )}
                        </button>

                        {!trashMode && (
                          <div className="works-card-top">
                            <button
                              type="button"
                              className={`works-icon-pill${selected ? " is-checked" : ""}`}
                              aria-label={selected ? `取消选择 ${work.title}` : `选择 ${work.title}`}
                              onClick={event => {
                                event.stopPropagation();
                                if (!selectMode) setSelectMode(true);
                                toggleSelection(work.key, event.shiftKey);
                              }}
                            >
                              {selected ? <Check size={13} aria-hidden="true" /> : <span className="works-checkbox-ring" />}
                            </button>
                            <button
                              type="button"
                              className={`works-icon-pill${work.starred ? " is-starred" : ""}`}
                              aria-label={work.starred ? `取消收藏 ${work.title}` : `收藏 ${work.title}`}
                              aria-pressed={work.starred}
                              onClick={event => {
                                event.stopPropagation();
                                void handleToggleStar(work).catch(caught => showToast(failureMessage(caught)));
                              }}
                            >
                              <Star size={13} fill={work.starred ? "currentColor" : "none"} aria-hidden="true" />
                            </button>
                          </div>
                        )}

                        {work.starred && !selectMode && !trashMode && (
                          <span className="works-star-badge" aria-hidden="true">
                            <Star size={11} fill="currentColor" />
                          </span>
                        )}

                        {work.kind === "image" && verCount > 1 && (
                          <span className="works-stack-badge">
                            <Layers size={11} aria-hidden="true" />
                            <span>{verCount} 版本</span>
                          </span>
                        )}

                        {work.kind === "image" && !selectMode && !trashMode && (
                          <div className="works-image-overlay">
                            {masonry && <p>{work.summary || work.title}</p>}
                            <div className="works-overlay-actions">
                              {work.download_path && (
                                <button
                                  type="button"
                                  aria-label={`复制 ${work.title}`}
                                  title="复制图片"
                                  onClick={event => { event.stopPropagation(); void quickCopyImage(work); }}
                                >
                                  {copiedKey === work.key ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                                </button>
                              )}
                              {work.task_id && onEditTask && (
                                <button
                                  type="button"
                                  aria-label={`编辑 ${work.title}`}
                                  title="设为参考图 / 编辑"
                                  onClick={event => { event.stopPropagation(); onEditTask(work.task_id!, true); }}
                                >
                                  <Pencil size={13} aria-hidden="true" />
                                </button>
                              )}
                              {work.download_path && (
                                <button
                                  type="button"
                                  aria-label={`下载 ${work.title}`}
                                  title="下载原图"
                                  onClick={event => { event.stopPropagation(); void quickDownload(work); }}
                                >
                                  <Download size={13} aria-hidden="true" />
                                </button>
                              )}
                            </div>
                          </div>
                        )}

                        {work.kind === "image" && trashMode && (
                          <div className="works-trash-overlay">
                            <span>{work.title}</span>
                            <div>
                              <button type="button" onClick={() => void handleRestoreItem(work).catch(c => showToast(failureMessage(c)))}>恢复</button>
                              <button
                                type="button"
                                className={confirmArmed ? "works-confirm-danger" : "is-danger"}
                                data-confirm={confirmArmed ? "true" : undefined}
                                onClick={() => {
                                  if (confirmArmed) void handlePurgeItem(work).catch(c => showToast(failureMessage(c)));
                                  else armConfirm(work.key);
                                }}
                              >
                                {confirmArmed ? "确认删除？" : "删除"}
                              </button>
                            </div>
                          </div>
                        )}

                        {work.kind !== "image" && (
                          <div className="studio-card-body studio-gallery-meta works-ppt-footer">
                            {trashMode && <p>{work.created_at.slice(0, 10)}</p>}
                            {trashMode ? (
                              <div className="works-ppt-trash-btns">
                                <button type="button" onClick={() => void handleRestoreItem(work).catch(c => showToast(failureMessage(c)))}>恢复</button>
                                <button
                                  type="button"
                                  className={confirmArmed ? "works-confirm-danger" : "is-danger"}
                                  data-confirm={confirmArmed ? "true" : undefined}
                                  onClick={() => {
                                    if (confirmArmed) void handlePurgeItem(work).catch(c => showToast(failureMessage(c)));
                                    else armConfirm(work.key);
                                  }}
                                >
                                  {confirmArmed ? "确认删除？" : "删除"}
                                </button>
                              </div>
                            ) : work.download_path ? (
                              <button type="button" className="works-ppt-quick" onClick={() => void quickDownload(work)}>下载</button>
                            ) : work.conversation_id != null && onOpenConversation ? (
                              <button type="button" className="works-ppt-quick" onClick={() => onOpenConversation(work.conversation_id!)}>打开对话</button>
                            ) : null}
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>

        {(hasMore || items.length > PAGE_SIZE) && (
          <div className="works-pagination">
            {hasMore && <div ref={loadMoreRef} className="works-load-sentinel" aria-hidden="true" />}
            <p>已展示 {items.length} / {total} 项</p>
            {hasMore && (
              <button type="button" disabled={loadingMore} onClick={() => setOffset(items.length)}>
                {loadingMore ? "正在加载…" : `加载更多作品（剩余 ${Math.max(0, total - items.length)}）`}
              </button>
            )}
          </div>
        )}
      </div>

      {dockVisible && (
        <div className="works-batch-dock" role="region" aria-label="批量操作">
          <div className="works-batch-left">
            <strong>已选 {selectedIds.size} 项</strong>
            <button
              type="button"
              onClick={() => {
                const allKeys = items.map(item => item.key);
                const allSelected = allKeys.length > 0 && allKeys.every(key => selectedIds.has(key));
                setSelectedIds(allSelected ? new Set() : new Set(allKeys));
              }}
            >
              全选当前
            </button>
          </div>
          <div className="works-batch-actions">
            <button type="button" disabled={batchBusy || selectedIds.size === 0} onClick={() => void handleBatchZip()}>
              打包下载 ZIP
            </button>
            <div ref={batchPopoverRef} className="work-popover-anchor">
              <button
                type="button"
                aria-expanded={batchProjectOpen}
                aria-haspopup="menu"
                disabled={batchBusy || selectedIds.size === 0}
                onClick={() => {
                  if (!batchProjectOpen) ensureProjects();
                  setBatchProjectOpen(v => !v);
                }}
              >
                加入项目
              </button>
              {batchProjectOpen && (
                <div className="work-popover" role="menu" aria-label="批量加入项目">
                  {projectsLoading ? <p className="studio-muted">正在加载项目…</p>
                    : !projects?.length ? <p className="studio-muted">暂无可用项目</p>
                      : projects.map(project => (
                        <button key={project.id} type="button" role="menuitem" onClick={() => void handleBatchProject(project)}>
                          {project.name}
                        </button>
                      ))}
                </div>
              )}
            </div>
            <button
              type="button"
              className="work-danger-btn"
              disabled={batchBusy || selectedIds.size === 0}
              onClick={() => void handleTrashItems([...selectedIds]).catch(c => showToast(failureMessage(c)))}
            >
              移入回收站
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectMode(false);
                setSelectedIds(new Set());
                lastSelectedKey.current = null;
                setBatchProjectOpen(false);
              }}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {toast && (
        <div className={`works-toast${dockVisible ? " is-above-dock" : ""}`} role="status" aria-live="polite">
          <span>{toast.message}</span>
          {toast.undoKeys?.length ? (
            <button type="button" onClick={() => void handleUndoTrash(toast.undoKeys!).catch(c => showToast(failureMessage(c)))}>
              撤销
            </button>
          ) : null}
        </div>
      )}

      {contextMenu && (
        <div
          ref={contextMenuRef}
          className="works-context-menu"
          role="menu"
          aria-label="作品操作菜单"
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          <button type="button" role="menuitem" onClick={() => {
            const target = contextMenu.work;
            setContextMenu(null);
            if (target.kind === "presentation" && target.origin === "record" && !target.slides.length && onOpenRecord) {
              const rawId = target.key.split(":")[1] || target.key;
              onOpenRecord({ kind: "presentation", id: rawId, conversation_id: target.conversation_id });
              return;
            }
            setOpenRename(false);
            setSelectedKey(target.key);
          }}>打开详情</button>
          {canChooseCover(contextMenu.work) && (
            <button type="button" role="menuitem" onClick={() => {
              setCoverWork(contextMenu.work);
              setContextMenu(null);
            }}>设置封面</button>
          )}
          {contextMenu.work.kind === "image" && contextMenu.work.download_path && (
            <button type="button" role="menuitem" onClick={() => {
              const target = contextMenu.work;
              setContextMenu(null);
              void quickCopyImage(target);
            }}>复制图片</button>
          )}
          {contextMenu.work.download_path && (
            <button type="button" role="menuitem" onClick={() => {
              const target = contextMenu.work;
              setContextMenu(null);
              void quickDownload(target);
            }}>下载文件</button>
          )}
          <button type="button" role="menuitem" onClick={() => {
            const target = contextMenu.work;
            setContextMenu(null);
            void handleToggleStar(target).catch(caught => showToast(failureMessage(caught)));
          }}>{contextMenu.work.starred ? "取消收藏" : "加入收藏"}</button>
          <button type="button" role="menuitem" onClick={() => {
            const target = contextMenu.work;
            setContextMenu(null);
            setOpenRename(true);
            setSelectedKey(target.key);
          }}>重命名</button>
          <button type="button" role="menuitem" onClick={() => {
            const target = contextMenu.work;
            setContextMenu(null);
            if (!selectMode) setSelectMode(true);
            toggleSelection(target.key);
          }}>选择此项</button>
          <button type="button" role="menuitem" className="is-danger" onClick={() => {
            const target = contextMenu.work;
            setContextMenu(null);
            void handleTrashItems([target.key]).catch(caught => showToast(failureMessage(caught)));
          }}>移入回收站</button>
        </div>
      )}

      {active && openedWork && (
        <WorkLightbox
          work={openedWork}
          items={openedIndex >= 0 ? items : [openedWork]}
          onChooseCover={canChooseCover(openedWork) ? setCoverWork : undefined}
          index={openedIndex >= 0 ? openedIndex : 0}
          total={openedIndex >= 0 ? items.length : 1}
          cacheScope={cacheScope}
          initialRename={openRename}
          loadBlob={api.blob}
          projects={projects}
          projectsLoading={projectsLoading}
          onEnsureProjects={ensureProjects}
          onStep={delta => {
            const next = items[openedIndex + delta];
            setOpenRename(false);
            if (next) setSelectedKey(next.key);
          }}
          onRename={handleRename}
          onToggleStar={handleToggleStar}
          onTrash={work => handleTrashItems([work.key])}
          onSetCover={handleSetCover}
          onDeleteVersion={handleDeleteVersion}
          onExportPdf={handleExportPdf}
          onToggleProject={handleToggleProject}
          onReusePrompt={onReusePrompt}
          onEditTask={onEditTask}
          onOpenRecord={onOpenRecord}
          onOpenConversation={onOpenConversation}
          onStartChatWithWork={onStartChatWithWork}
          onNotify={message => showToast(message)}
          onClose={closeWork}
        />
      )}
      {active && coverWork && (
        <WorkCoverPicker work={coverWork} load={api.blob} cacheScope={cacheScope} cover={covers[coverWork.key]}
          onChange={cover => setCovers({ ...covers, [coverWork.key]: cover })}
          onClose={() => setCoverWork(null)} />
      )}
    </section>
  );
}

import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Archive,
  ChevronLeft,
  ChevronRight,
  FolderPlus,
  List,
  Menu,
  SlidersHorizontal,
  Check,
  Download,
  LayoutGrid,
  Search,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { PageMemory, useGalleryScroll, usePageState } from "../../app/pageMemory";
import { defaultWorksFilters, WorksMenu, type WorksFilters } from "./WorksMenu";
import { AlertDialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "../../components/ui/Dialog";
import { PageLoading } from "../../components/PageLoading";
import { downloadBlob } from "../chat/result-files";
import "./ImageWorkspace.css";
import { layoutImageHistory, type HistoryTile } from "./imageHistoryLayout";
import type { StudioConnection } from "./ImageWorkspacePage";
import { createProjectsApi, type Project } from "./projectsApi";
import { canChooseCover, WorkCoverPicker, WorkPreview, type WorkCover } from "./WorkPreview";
import { failureMessage } from "./useImageWorkspace";
import { buildProjectItem, copyImageBlobToClipboard, formatWorkBytes, WorkLightbox } from "./WorkLightbox";
import { createWorksApi, downloadFilename, type WorkItem, type WorkKind, type WorksListResponse } from "./worksApi";
import "./WorksPage.css";

type WorkFilter = WorkKind | "all";
type GalleryTile = { work: WorkItem; tile: HistoryTile | null };
type GalleryWindow = { top: number; bottom: number; columns: number; rowHeight: number; gap: number };

// 瀑布流沿用绝对坐标。普通网格只裁剪完整行，合并连续空行并保留原行距。
function visibleCards(tiles: GalleryTile[], viewport: GalleryWindow, focus: string, pointer: string) {
  const { top, bottom, columns, rowHeight, gap } = viewport;
  const focused = focus ? tiles.findIndex(item => item.work.key === focus) : -1;
  const held = pointer ? tiles.findIndex(item => item.work.key === pointer) : -1;
  const result: (GalleryTile | { spacer: number; height: number })[] = [];
  for (let i = 0; i < tiles.length; i += columns) {
    const { tile } = tiles[i];
    const y = tile ? tile.y : i / columns * (rowHeight + gap);
    // 保留拖选起点、焦点及前后卡片，使 Tab 可以跨过窗口边界。
    if ((y <= bottom && y + (tile?.height ?? rowHeight) >= top)
      || (focused >= 0 && focused >= i - 1 && focused <= i + columns) || (held >= i && held < i + columns)) {
      result.push(...tiles.slice(i, i + columns));
      continue;
    }
    if (tile) continue;
    const last = result.at(-1);
    if (last && "spacer" in last) {
      last.height += rowHeight + gap;
      continue;
    }
    result.push({ spacer: i, height: rowHeight });
  }
  return result;
}
const filters: Record<WorkFilter, string> = { all: "全部", image: "图片", presentation: "PPT", video: "视频" };


const CardTitle = memo(function CardTitle({ work, trashMode, grid }: { work: WorkItem; trashMode: boolean; grid: boolean }) {
  return <span className="studio-card-body studio-gallery-title">
    <strong>{work.title}</strong>
    {!trashMode && <span className="works-file-meta">
      {filters[work.kind]}
      {work.kind === "image" && work.versions.length > 1 && ` · ${work.versions.length} 个版本`}
      {work.kind === "presentation" && work.slides.length > 0 && ` · ${work.slides.length} 页`}
      {!grid && work.size_bytes != null && ` · ${formatWorkBytes(work.size_bytes)}`}
    </span>}
  </span>;
});

// 按本地日历计算日期边界，避免时区和夏令时导致跨日。
function queryFilters({ sort, starredOnly, period, from, to }: WorksFilters, query: string) {
  const options = { sort, starred: starredOnly, q: query.replace(/今天|最近/g, " ").trim() };
  const days = query.includes("今天") ? 1 : query.includes("最近") ? 7 : 0;
  if (!period && !days) return options;
  const start = period === 4 ? new Date(`${from}T00:00`) : new Date();
  const end = period === 4 ? new Date(`${to}T00:00`) : new Date();
  start.setHours(0, 0, 0, 0);
  if (period === 2) start.setDate(start.getDate() - 6);
  if (period === 3) start.setDate(1);
  end.setHours(24, 0, 0, 0);
  if (!days) return { ...options, createdFrom: start.toISOString(), createdTo: end.toISOString() };
  // 自然语言时间与菜单日期取交集。
  const tomorrow = new Date();
  tomorrow.setHours(24, 0, 0, 0);
  const since = new Date(tomorrow);
  since.setDate(since.getDate() - days);
  return {
    ...options,
    createdFrom: (period && start > since ? start : since).toISOString(),
    createdTo: (end < tomorrow ? end : tomorrow).toISOString(),
  };
}
const PAGE_SIZE = 24;
const SNAPSHOT_KEY = "works.snapshot.v3";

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
  if (diffDays === 1) return "昨天";
  const year = date.getFullYear() === now.getFullYear() ? "" : `${date.getFullYear()} 年 `;
  return `${year}${String(date.getMonth() + 1).padStart(2, "0")} 月 ${String(date.getDate()).padStart(2, "0")} 日`;
}

function groupByTimeline(items: WorkItem[]) {
  const groups: Array<{ label: string; items: WorkItem[] }> = [];
  for (const item of items) {
    const label = timelineLabel(item.created_at);
    const existing = groups.find(group => group.label === label);
    if (existing) existing.items.push(item);
    if (!existing) groups.push({ label, items: [item] });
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
  onStartChatWithWork?: (work: WorkItem, file?: File, prompt?: string) => void;
  onProjectsChanged?: () => void;
  userScope?: string;
}) {
  const api = useMemo(() => createWorksApi(apiBase, accessToken, fetchJson), [apiBase, accessToken, fetchJson]);
  const projectsApi = useMemo(() => createProjectsApi(fetchJson), [fetchJson]);
  const memory = useContext(PageMemory);
  const cacheScope = `${apiBase}:${userScope || (accessToken ? "auth" : "anon")}`;

  const [filter, setFilter] = usePageState<WorkFilter>("works.filter", "all");
  const [options, setOptions] = useState(defaultWorksFilters);
  const { starredOnly, sort, period } = options;
  const [folded, setFolded] = useState<string[]>([]);
  const [trashMode, setTrashMode] = useState(false);
  const [pendingTrash, setPendingTrash] = useState<string[]>([]);
  const [lastGrid, setLastGrid] = usePageState("works.grid", "grid");
  const [queryInput, setQueryInput] = useState("");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);

  // 分类各自缓存默认首页，创作入口仍可用同一个页面内存键清空全部分类。
  const snapshots = useMemo(() => {
    const saved = memory?.get(SNAPSHOT_KEY) as { scope: string; pages: Map<WorkFilter, WorksSnapshot> } | undefined;
    return saved?.scope === cacheScope ? saved.pages : new Map<WorkFilter, WorksSnapshot>();
  }, [memory, cacheScope]);
  const canUseSnapshot = ready && !linkedWork && !embedded && !period && !starredOnly && !trashMode && !query && sort === "newest" && offset === 0;
  const initialSnapshot = canUseSnapshot ? snapshots.get(filter) : undefined;
  const previousView = useRef({ filter, snapshots });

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

  const [projects, setProjects] = useState<Project[] | null>(null);
  const [projectsLoading, setProjectsLoading] = useState(false);

  const [toast, setToast] = useState<{ message: string; undoKeys?: string[] } | null>(null);
  const toastTimer = useRef<number>(0);
  const confirmTimer = useRef<number>(0);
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
  const [searching, setSearching] = useState(false);
  const [toolsOpen, setToolsOpen] = useState<"menu" | "filters" | null>(null);
  const grid = masonry || ["dual", "triple", "pure", "grid"].includes(display);
  const [scrolled, setScrolled] = useState(false);
  const [quickKey, setQuickKey] = useState("");
  const press = useRef({ timer: 0, x: 0, y: 0, held: false, base: new Set<string>() });
  useEffect(() => () => window.clearTimeout(press.current.timer), []);
  const count = useCallback(async (draft: WorksFilters) => {
    const result = await api.list({ kind: filter, trashed: trashMode, ...queryFilters(draft, query), limit: 1, offset: 0 });
    return result.total;
  }, [api, filter, query, trashMode]);

  const [recents, setRecents] = usePageState<string[]>("works.recentSearches", []);
  function rememberSearch() {
    const term = queryInput.trim();
    if (term) setRecents(previous => [term, ...previous.filter(item => item !== term)].slice(0, 4));
  }

  function closeSearch() {
    rememberSearch();
    setSearching(false);
    setQueryInput("");
    setQuery("");
    setOffset(0);
    requestAnimationFrame(() => searchButton.current?.focus());
  }
  const timelineHost = useRef<HTMLDivElement>(null);
  const [gallerySize, setGallerySize] = useState({ width: 0, gap: 8 });
  const [windows, setWindows] = useState(() => new Map<string, GalleryWindow>());
  const [focusedCard, setFocusedCard] = useState("");
  const pointerCard = useRef("");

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

  useEffect(() => () => {
    window.clearTimeout(toastTimer.current);
    window.clearTimeout(confirmTimer.current);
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
  }, []);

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
    snapshots.clear();
    memory?.delete(SNAPSHOT_KEY);
  }, [memory, snapshots]);

  useEffect(() => {
    if (!active || !ready) return;
    const snapshot = canUseSnapshot ? snapshots.get(filter) : undefined;
    const scopeChanged = previousView.current.snapshots !== snapshots;
    const changedView = previousView.current.filter !== filter || scopeChanged;
    previousView.current = { filter, snapshots };
    setError("");
    setLoadingMore(offset > 0);

    function applyPage(result: WorksListResponse) {
      setItems(previous => (offset === 0 ? result.items : [...new Map([...previous, ...result.items].map(item => [item.key, item])).values()]));
      setTotal(result.total);
      setHasMore(result.has_more);
      setCounts({ ...result.counts, video: result.counts.video ?? 0 });
    }

    if (snapshot) {
      applyPage(snapshot.response);
      setHasLoadedOnce(true);
      if (Date.now() - snapshot.created < 15_000) {
        setLoading(false);
        return;
      }
    }
    if (changedView && !snapshot) {
      setItems([]);
      setHasMore(false);
      setHasLoadedOnce(false);
      if (scopeChanged) setCounts({ image: 0, presentation: 0, video: 0, trash: 0 });
    }

    const controller = new AbortController();
    setLoading(offset === 0);

    api.list({ kind: filter, ...queryFilters(options, query), trashed: trashMode, limit: PAGE_SIZE, offset, signal: controller.signal })
      .then(result => {
        // 刷新期间的重命名、收藏等操作已使旧快照失效，不能用迟到的结果覆盖。
        if (controller.signal.aborted || (snapshot && snapshot !== snapshots.get(filter))) return;
        applyPage(result);
        if (canUseSnapshot) {
          snapshots.set(filter, { created: Date.now(), response: result });
          memory?.set(SNAPSHOT_KEY, { scope: cacheScope, pages: snapshots });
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
  }, [active, ready, api, filter, options, trashMode, query, offset, retry, linkedWork, canUseSnapshot, snapshots, cacheScope, memory]);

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
        if (quickKey) {
          setQuickKey("");
          return;
        }
        if (searching && !selectMode) {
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
      if (!selectMode) setSearching(true);
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, batchProjectOpen, selectMode, trashMode, items, searching, queryInput, toolsOpen, quickKey]);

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

  function switchFilter(next: WorkFilter) {
    if (next === filter) return;
    setFilter(next);
    setFolded([]);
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
    setSelectMode(false);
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
      setSelectMode(false);
      setSelectedIds(new Set());
      lastSelectedKey.current = null;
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

  const groups = useMemo(() => sort === "name" || sort === "size"
    ? items.length ? [{ label: "全部作品", items }] : []
    : groupByTimeline(items), [items, sort]);
  const galleries = useMemo(() => groups.map(group => {
    const layout = masonry && gallerySize.width >= 100
      ? layoutImageHistory(group.items.map(item => item.width && item.height ? item.width / item.height : 0),
        gallerySize.width, { gap: gallerySize.gap, captionHeight: 0 }) : null;
    const tiles = layout ? layout.tiles.map(tile => ({ work: group.items[tile.index], tile }))
      : group.items.map(work => ({ work, tile: null }));
    return { ...group, layout, tiles };
  }), [groups, masonry, gallerySize]);
  const virtual = items.length >= PAGE_SIZE && (masonry ? gallerySize.width >= 100 : !trashMode);
  useLayoutEffect(() => {
    const root = scroll.current;
    const host = timelineHost.current;
    if (!virtual || !root || !host) return;
    const grids = [...host.querySelectorAll<HTMLElement>("[data-gallery]")];
    // 分组头、搜索提示和折叠会改变网格起点，以滚动容器为基准一次测量。
    let lastTop = -Infinity;
    const measure = () => {
      const height = root.clientHeight;
      if (!height) return;
      const top = root.getBoundingClientRect().top;
      const next = new Map<string, GalleryWindow>();
      const sample = host.querySelector<HTMLElement>(".works-card");
      const rowHeight = masonry ? 0 : sample?.getBoundingClientRect().height ?? 0;
      const style = !masonry && grids.length ? getComputedStyle(grids[0]) : null;
      const columns = style ? style.gridTemplateColumns.split(" ").length : 1;
      const gap = Number.parseFloat(style?.rowGap ?? "") || 0;
      for (const grid of grids) {
        const start = top - grid.getBoundingClientRect().top;
        next.set(grid.dataset.gallery!, { top: start - 360, bottom: start + height + 360, columns, rowHeight, gap });
      }
      lastTop = root.scrollTop;
      setWindows(next);
    };
    // 预留上下各 360px，滚动跨过约半个缓冲区时才更新渲染窗口。
    const update = () => { if (Math.abs(root.scrollTop - lastTop) >= 160) measure(); };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(root);
    observer?.observe(host);
    root.addEventListener("scroll", update, { passive: true });
    return () => {
      observer?.disconnect();
      root.removeEventListener("scroll", update);
    };
  }, [virtual, galleries, scroll, masonry, display, folded, searching, options, query]);
  const hasActiveFilters = starredOnly || period !== 0 || query.trim().length > 0;
  const selected = items.filter(item => selectedIds.has(item.key));
  const allStarred = selected.length > 0 && selected.every(item => item.starred);

  function applyFilters(value: WorksFilters) {
    setOptions(value);
    setOffset(0);
    setFolded([]);
    setToolsOpen(null);
  }

  async function batchStar() {
    setBatchBusy(true);
    try {
      for (const item of selected) {
        if (item.starred === allStarred) await handleToggleStar(item);
      }
      setSelectedIds(new Set());
      lastSelectedKey.current = null;
      setSelectMode(false);
    } catch (error) {
      showToast(failureMessage(error));
    } finally {
      setBatchBusy(false);
    }
  }
  const linkedMissing = Boolean(linkedWork && linkedResolved?.key === linkedWork && linkedResolved.item === null);
  const dockVisible = selectMode && !trashMode;

  return (
    <section className="studio works-upgraded" aria-label="我的作品">
      <header className={`works-bar${scrolled ? " scrolled" : ""}`}>
        {dockVisible ? (
          <div className="works-selection" role="region" aria-label="批量操作">
            <button type="button" onClick={() => {
              setSelectMode(false);
              setSelectedIds(new Set());
              lastSelectedKey.current = null;
              setBatchProjectOpen(false);
            }}>完成</button>
            <strong>已选 {selectedIds.size}</strong>
            <button type="button" onClick={() => setSelectedIds(new Set(selectedIds.size === items.length ? [] : items.map(item => item.key)))}>
              {selectedIds.size === items.length ? "取消全选" : "全选"}
            </button>
            <button type="button" aria-label={allStarred ? "取消收藏" : "收藏"} disabled={batchBusy || !selectedIds.size} onClick={() => void batchStar()}>
              <Star size={19} fill={allStarred ? "currentColor" : "none"} />
            </button>
            <button type="button" aria-label="打包下载 ZIP" disabled={batchBusy || !selectedIds.size} onClick={() => void handleBatchZip()}>
              <Download size={19} />
            </button>
            <div ref={batchPopoverRef} className="work-popover-anchor">
              <button
                type="button"
                aria-label="加入项目"
                aria-expanded={batchProjectOpen}
                aria-haspopup="menu"
                disabled={batchBusy || selectedIds.size === 0}
                onClick={() => {
                  if (!batchProjectOpen) ensureProjects();
                  setBatchProjectOpen(v => !v);
                }}
              >
                <FolderPlus size={19} />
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
            <button type="button" className="work-danger-btn" aria-label="移入回收站" disabled={batchBusy || !selectedIds.size}
              onClick={() => setPendingTrash([...selectedIds])}>
              <Trash2 size={19} />
            </button>
          </div>
        ) : searching ? <>
          <button type="button" aria-label="退出搜索" onClick={closeSearch}><ChevronLeft /></button>
          <input ref={searchRef} autoFocus type="search" aria-label="搜索作品" placeholder="搜索作品、提示词、对话"
            value={queryInput} maxLength={120} onChange={event => setQueryInput(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                rememberSearch();
                event.currentTarget.blur();
              }
            }} />
          <button type="button" aria-label="筛选与排序" onClick={() => setToolsOpen("filters")}><SlidersHorizontal /></button>
        </> : <>
          <button type="button" aria-label="作品菜单" onClick={() => setToolsOpen("menu")}><Menu /></button>
          {embedded ? <h2 className="works-brand">我的作品</h2> : <h1 className="works-brand">我的作品</h1>}
          <div className="final-work-filters" role="group" aria-label="作品类型">
            {(Object.keys(filters) as WorkFilter[]).map(value => (
              <button type="button" key={value} aria-pressed={filter === value} onClick={() => switchFilter(value)}>{filters[value]}</button>
            ))}
          </div>
          <button type="button" aria-label="搜索作品" ref={searchButton} onClick={() => setSearching(true)}><Search /></button>
          {!trashMode && <button type="button" aria-label={grid ? "切换到列表" : "切换到网格"} onClick={() => setView(grid ? "comfortable" : lastGrid)}>
            {grid ? <List /> : <LayoutGrid />}
          </button>}
        </>}
      </header>
      {active && toolsOpen && <WorksMenu initial={toolsOpen} onClose={() => setToolsOpen(null)} filters={options} onApply={applyFilters}
        view={masonry ? view : display === "grid" ? "dual" : display} onView={next => {
          if (["dual", "triple", "pure"].includes(next)) setLastGrid(next);
          setView(next);
        }} allowMasonry={filter === "image"} trashMode={trashMode} trashCount={counts.trash}
        onTrash={() => { setTrashMode(!trashMode); setConfirmKey(null); setOffset(0); setFolded([]); setToolsOpen(null); }}
        onRefresh={() => { refreshAll(); setToolsOpen(null); }} onSelect={() => { setSelectMode(true); setToolsOpen(null); }} count={count} />}
      <div ref={scroll} className="studio-scroll" onScroll={event => setScrolled(event.currentTarget.scrollTop > 4)}>
        {searching && !selectMode && !queryInput.trim() && (
          <div className="works-suggest">
            {recents.length > 0 && <>
              <small>最近搜索</small>
              <div>{recents.map(term => <span key={term}>
                <button type="button" onClick={() => setQueryInput(term)}>{term}</button>
                <button type="button" aria-label={`移除该记录 ${term}`} onClick={() => setRecents(recents.filter(item => item !== term))}><X size={14} /></button>
              </span>)}</div>
            </>}
            <small>试试搜索提示词或类型</small>
            <div>{(filter === "all" ? ["我收藏的图片", "视频", "今天", "最近生成的 PPT"] : ["收藏", "今天", "最近"]).map(term => (
              <button type="button" key={term} onClick={() => setQueryInput(term)}>{term}</button>
            ))}</div>
          </div>
        )}
        {!selectMode && (hasActiveFilters || sort !== "newest") && <div className="works-flags">
          {query && `找到 ${total} 件`}
          {starredOnly && <button type="button" onClick={() => applyFilters({ ...options, starredOnly: false })}>只看收藏 ×</button>}
          {period > 0 && <button type="button" onClick={() => applyFilters({ ...options, period: 0 })}>{["", "今天", "近 7 天", "本月", "自定义"][period]} ×</button>}
          {sort !== "newest" && <button type="button" onClick={() => applyFilters({ ...options, sort: "newest" })}>
            {{ oldest: "最早优先", name: "按名称排序", size: "文件从大到小" }[sort]} ×
          </button>}
        </div>}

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
            <h2>{trashMode ? `回收站里没有${filter === "all" ? "作品" : filters[filter]}` : hasActiveFilters ? "没有符合条件的作品" : `还没有${filter === "all" ? "作品" : filters[filter]}`}</h2>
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
                onClick={() => { applyFilters(defaultWorksFilters()); setQueryInput(""); setQuery(""); setOffset(0); }}
              >
                清空筛选条件
              </button>
            ) : null}
          </div>
        ) : null}

        <div ref={timelineHost} className={`works-timeline-host${loading && items.length ? " is-refreshing" : ""}`}
          onFocusCapture={event => setFocusedCard(event.target.closest<HTMLElement>("[data-work]")?.dataset.work ?? "")}
          onBlurCapture={() => setFocusedCard("")}
          onPointerDownCapture={event => { pointerCard.current = (event.target as HTMLElement).closest<HTMLElement>("[data-work]")?.dataset.work ?? ""; }}
          onPointerUpCapture={() => { pointerCard.current = ""; }}
          onPointerCancelCapture={() => { pointerCard.current = ""; }}>
          {galleries.map((group, index) => {
            const layout = group.layout;
            const viewport = virtual && windows.get(group.label);
            const tiles = viewport && (layout || viewport.rowHeight)
              ? visibleCards(group.tiles, viewport, focusedCard, pointerCard.current) : group.tiles;

            const collapsed = folded.includes(group.label);
            const picked = group.items.every(item => selectedIds.has(item.key));
            return (
              <section key={group.label} className="works-timeline-group" aria-label={group.label}>
                <div className="works-timeline-head">
                  <button type="button" aria-expanded={!collapsed} onClick={() => {
                    if (!selectMode) {
                      setFolded(collapsed ? folded.filter(label => label !== group.label) : [...folded, group.label]);
                      return;
                    }
                    const next = new Set(selectedIds);
                    for (const item of group.items) picked ? next.delete(item.key) : next.add(item.key);
                    setSelectedIds(next);
                  }}>
                    {group.label}<small>{group.items.length}</small>
                    {selectMode ? (picked ? "取消本组" : "选本组") : collapsed && <ChevronRight size={13} />}
                  </button>
                  {!index && !selectMode && !trashMode && <button type="button" onClick={() => setSelectMode(true)}>选择</button>}
                </div>

                {!collapsed && <div
                  className={`studio-grid ${masonry ? "studio-image-gallery" : trashMode ? "works-ppt-grid" : `works-gallery is-${display}`}${layout ? " studio-image-gallery-packed" : ""}`}
                  data-gallery={group.label}
                  style={layout ? { height: layout.height } : undefined}
                >
                  {tiles.map(entry => {
                    if ("spacer" in entry) return <div key={`spacer-${entry.spacer}`} aria-hidden="true" style={{ gridColumn: "1 / -1", height: entry.height }} />;
                    const { work, tile } = entry;
                    const selected = selectedIds.has(work.key);
                    const verCount = work.versions.length;
                    const confirmArmed = confirmKey === work.key;

                    return (
                      <article
                        key={work.key}
                        data-work={work.key}
                        className={`studio-card works-card${selected ? " is-selected" : ""}${selectMode ? " is-selecting" : ""}${work.starred ? " is-starred" : ""}${work.kind === "image" && verCount > 1 ? " has-versions" : ""}`}
                        style={tile ? { insetInlineStart: tile.x, top: tile.y, width: tile.width, height: tile.height } : undefined}
                        onContextMenu={trashMode ? undefined : event => {
                          event.preventDefault();
                          if (press.current.held || selectMode) return;
                          const x = Math.min(event.clientX, Math.max(12, window.innerWidth - 196));
                          const y = Math.min(event.clientY, Math.max(12, window.innerHeight - 360));
                          setContextMenu({ work, x, y });
                        }}
                      >
                        <button
                          type="button"
                          className="studio-gallery-open"
                          aria-label={`打开 ${work.title}`}
                          onPointerDown={event => {
                            const touch = press.current;
                            touch.held = false;
                            if (trashMode || event.button || event.ctrlKey || event.shiftKey || event.metaKey) return;
                            setQuickKey("");
                            // 触屏由浏览器隐式捕获，鼠标需跨卡片保持拖选。
                            if (event.pointerType === "mouse") event.currentTarget.setPointerCapture(event.pointerId);
                            touch.x = event.clientX;
                            touch.y = event.clientY;
                            touch.timer = window.setTimeout(() => {
                              touch.held = true;
                              touch.base = selectedIds;
                              setSelectMode(true);
                              toggleSelection(work.key);
                            }, 460);
                          }}
                          onPointerMove={event => {
                            const touch = press.current;
                            if (!touch.held) {
                              if (Math.hypot(event.clientX - touch.x, event.clientY - touch.y) > 10) window.clearTimeout(touch.timer);
                              return;
                            }
                            if (!event.buttons) return;
                            const key = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-work]")?.dataset.work;
                            if (!key || key === lastSelectedKey.current) return;
                            // 每次从长按前的选区重算，反向拖动时撤回经过的项。
                            const start = items.findIndex(item => item.key === work.key);
                            const end = items.findIndex(item => item.key === key);
                            const next = new Set(touch.base);
                            for (const item of items.slice(Math.min(start, end), Math.max(start, end) + 1)) {
                              touch.base.has(work.key) ? next.delete(item.key) : next.add(item.key);
                            }
                            lastSelectedKey.current = key;
                            setSelectedIds(next);
                          }}
                          onPointerUp={event => {
                            const touch = press.current;
                            window.clearTimeout(touch.timer);
                            if (trashMode || selectMode || touch.held || event.pointerType !== "touch") return;
                            const dx = touch.x - event.clientX;
                            if (dx > 38 && dx > Math.abs(event.clientY - touch.y)) {
                              touch.held = true;
                              setQuickKey(work.key);
                            }
                          }}
                          onPointerCancel={() => window.clearTimeout(press.current.timer)}
                          onClick={event => {
                            if (press.current.held && event.detail) return;
                            if ((selectMode || event.ctrlKey || event.metaKey || event.shiftKey) && !trashMode) {
                              setSelectMode(true);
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
                            <WorkPreview work={work} apiBase={apiBase} accessToken={accessToken} load={api.blob} cacheScope={cacheScope} cover={covers[work.key]}
                              compact={trashMode || selectMode || Boolean(coverWork || openedWork)} />
                          </span>
                          {!masonry && !(trashMode && work.kind === "image") && (
                            <CardTitle work={work} trashMode={trashMode} grid={grid} />
                          )}
                        </button>
                        {quickKey === work.key && !trashMode && !selectMode && <div className="works-quick">
                          <span>{work.title}</span>
                          <button type="button" aria-label={work.starred ? "取消收藏" : "收藏"} onClick={() => {
                            setQuickKey("");
                            void handleToggleStar(work).catch(c => showToast(failureMessage(c)));
                          }}><Star size={18} fill={work.starred ? "currentColor" : "none"} /></button>
                          {work.download_path && <button type="button" aria-label="下载" onClick={() => void quickDownload(work)}><Download size={18} /></button>}
                          <button type="button" aria-label="删除" onClick={() => { setQuickKey(""); setPendingTrash([work.key]); }}><Trash2 size={18} /></button>
                          <button type="button" aria-label="关闭快捷操作" onClick={() => setQuickKey("")}><X size={18} /></button>
                        </div>}
                        {!trashMode && !selectMode && !grid && <span className="works-hover-tools">
                          {work.download_path && <button type="button" aria-label={`下载 ${work.title}`} onClick={() => void quickDownload(work)}><Download size={18} /></button>}
                          <button type="button" aria-label={`删除 ${work.title}`} onClick={() => setPendingTrash([work.key])}><Trash2 size={18} /></button>
                        </span>}
                        {!trashMode && (selectMode ? (
                          <button type="button" className="works-mark" aria-label={`${selected ? "取消选择" : "选择"} ${work.title}`}
                            aria-pressed={selected} onClick={event => toggleSelection(work.key, event.shiftKey)}>
                            <span className="works-tick">{selected && <Check size={14} />}</span>
                          </button>
                        ) : (
                          <button type="button" className="works-mark" aria-label={`${work.starred ? "取消收藏" : "收藏"} ${work.title}`}
                            aria-pressed={work.starred} onClick={() => void handleToggleStar(work).catch(c => showToast(failureMessage(c)))}>
                            <Star size={18} />
                          </button>
                        ))}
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

                        {trashMode && work.kind !== "image" && (
                          <div className="studio-card-body studio-gallery-meta works-ppt-footer">
                            <p>{work.created_at.slice(0, 10)}</p>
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
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>}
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
            setPendingTrash([target.key]);
          }}>移入回收站</button>
        </div>
      )}

      {active && pendingTrash.length > 0 && (
        <AlertDialog open onOpenChange={open => { if (!open) setPendingTrash([]); }}>
          <DialogContent backdropClassName="works-delete-mask" className="works-menu-sheet works-delete"
            container={openedWork ? document.querySelector<HTMLDialogElement>("dialog[open]:has(.work-lightbox)") : undefined}>
            <DialogTitle>删除{pendingTrash.length === 1 ? "这件作品" : `这 ${pendingTrash.length} 件作品`}？</DialogTitle>
            <DialogDescription>移入回收站后，可以随时恢复。</DialogDescription>
            <footer>
              <DialogClose>取消</DialogClose>
              <button type="button" onClick={() => {
                setPendingTrash([]);
                void handleTrashItems(pendingTrash).catch(caught => showToast(failureMessage(caught)));
              }}>确认删除</button>
            </footer>
          </DialogContent>
        </AlertDialog>
      )}

      {active && openedWork && (
        <WorkLightbox
          apiBase={apiBase}
          accessToken={accessToken}
          work={openedWork}
          covers={covers}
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
          onTrash={work => setPendingTrash([work.key])}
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
        <WorkCoverPicker work={coverWork} apiBase={apiBase} accessToken={accessToken} load={api.blob} cacheScope={cacheScope} cover={covers[coverWork.key]}
          onChange={cover => { setCovers({ ...covers, [coverWork.key]: cover }); showToast("列表封面已更新"); }}
          onClose={() => setCoverWork(null)} />
      )}
    </section>
  );
}

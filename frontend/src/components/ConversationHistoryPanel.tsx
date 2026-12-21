import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Archive, ChevronRight, FolderKanban, FolderPlus, History, MessageCircle, MoreHorizontal, Pencil, Pin, Plus, Search, Trash2, X } from "lucide-react";
import type { Conversation } from "../types";
import { DropdownMenu, DropdownMenuContent } from "./ui/DropdownMenu";

export type ConversationTimeGroup = {
  label: string;
  items: Conversation[];
  folderId?: string;
};

function parseConversationDate(value: string): Date | null {
  const normalized = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

function startOfLocalDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function conversationGroupLabel(value: string, now = new Date()): string {
  const date = parseConversationDate(value);
  if (!date) return "更早";
  const dayDiff = Math.round((startOfLocalDay(now) - startOfLocalDay(date)) / 86_400_000);
  if (dayDiff <= 0) return "今天";
  if (dayDiff === 1) return "昨天";
  if (dayDiff < 7) return "最近 7 天";
  return "更早";
}

const TIME_FORMATTER = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const MONTH_DAY_FORMATTER = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric" });
const FULL_DATE_FORMATTER = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "numeric", day: "numeric" });

export function formatConversationTime(value: string, now = new Date()): string {
  const date = parseConversationDate(value);
  if (!date) return value;
  const dayDiff = Math.round((startOfLocalDay(now) - startOfLocalDay(date)) / 86_400_000);
  const time = TIME_FORMATTER.format(date);
  if (dayDiff <= 0) return time;
  if (dayDiff === 1) return `昨天 ${time}`;
  return (date.getFullYear() === now.getFullYear() ? MONTH_DAY_FORMATTER : FULL_DATE_FORMATTER).format(date);
}

export function groupConversationsByTime(
  conversations: Conversation[],
  now = new Date(),
  pinnedIds: number[] = [],
  folders: Array<{ id: string; name: string }> = [],
  assignments: Record<number, string> = {}
): ConversationTimeGroup[] {
  const pinned = new Set(pinnedIds);
  const filed = new Set(Object.keys(assignments).map(Number));
  const order = ["今天", "昨天", "最近 7 天", "更早"];
  const buckets = new Map<string, Conversation[]>();
  for (const conversation of conversations) {
    if (pinned.has(conversation.id) || filed.has(conversation.id)) continue;
    const label = conversationGroupLabel(conversation.last_message_at || conversation.updated_at, now);
    const items = buckets.get(label) ?? [];
    items.push(conversation);
    buckets.set(label, items);
  }
  const groups = order.flatMap((label) => {
    const items = buckets.get(label);
    return items?.length ? [{ label, items }] : [];
  });
  const folderGroups = folders.flatMap((folder) => {
    const items = conversations.filter((conversation) => !pinned.has(conversation.id) && assignments[conversation.id] === folder.id);
    return items.length ? [{ label: folder.name, items, folderId: folder.id }] : [];
  });
  const pinnedItems = pinnedIds.flatMap((id) => {
    const item = conversations.find((conversation) => conversation.id === id);
    return item ? [item] : [];
  });
  return [
    ...(pinnedItems.length ? [{ label: "置顶", items: pinnedItems }] : []),
    ...folderGroups,
    ...groups
  ];
}

function FolderHeading({ label, folder, renaming, onStartRename, onRename, onRemove, onCancelRename }: {
  label: string;
  folder?: { id: string; name: string };
  renaming: boolean;
  onStartRename: (folderId: string) => void;
  onRename?: (folderId: string, name: string) => void;
  onRemove?: (folderId: string) => void;
  onCancelRename: () => void;
}) {
  if (!folder) return <h3>{label}</h3>;
  if (renaming) {
    return <h3><input aria-label={`重命名 ${folder.name}`} defaultValue={folder.name} autoFocus maxLength={40} onKeyDown={(event) => {
      if (event.key === "Escape") { event.stopPropagation(); onCancelRename(); }
      if (event.key === "Enter") { onRename?.(folder.id, event.currentTarget.value); onCancelRename(); }
    }} onBlur={onCancelRename} /></h3>;
  }
  return <h3><span className="conversation-folder-heading">{folder.name}{onRename ? <button type="button" aria-label={`重命名文件夹 ${folder.name}`} onClick={() => onStartRename(folder.id)}>重命名</button> : null}{onRemove ? <button type="button" aria-label={`删除文件夹 ${folder.name}`} onClick={() => onRemove(folder.id)}>删除</button> : null}</span></h3>;
}

function conversationSubtitle(conversation: Conversation, now = new Date(), runStatus?: "running" | "unread", hasDraft = false): string {
  if (runStatus === "running") return "生成中…";
  if (runStatus === "unread") return "有新回复";
  if (hasDraft) return "草稿";
  if (conversation.status === "archived") return "已归档";
  return formatConversationTime(conversation.last_message_at || conversation.updated_at, now);
}

function renderHighlightedSnippet(snippet: string, needle: string) {
  if (!needle) return snippet;
  const idx = snippet.toLocaleLowerCase().indexOf(needle.toLocaleLowerCase());
  if (idx < 0) return snippet;
  return (
    <>
      {snippet.slice(0, idx)}
      <mark>{snippet.slice(idx, idx + needle.length)}</mark>
      {snippet.slice(idx + needle.length)}
    </>
  );
}

type Props = {
  conversations: Conversation[];
  runStatuses?: Record<number, "running" | "unread">;
  draftConversationIds?: ReadonlySet<number>;
  currentConversationId: number | null;
  busy: boolean;
  open?: boolean;
  onClose?: () => void;
  onSelect: (conversationId: number, targetMessageId?: number | null) => void;
  onPrefetch?: (conversationId: number) => void;
  onCreate: () => void;
  onRename: (conversation: Conversation) => void;
  onArchive: (conversation: Conversation) => void;
  onRemove: (conversation: Conversation) => void;
  onSearch?: (query: string) => Promise<Conversation[] | null>;
  projects?: Array<{ id: string; name: string; status: "active" | "archived" }>;
  onOpenProjects?: (id?: string, startChat?: boolean) => void;
  /**
   * Whether the open drawer covers the surrounding content. When omitted it is
   * read from the drawer's own computed position (fixed/absolute = overlay), so
   * the inline wide layout stays non-modal and every overlay host is isolated.
   */
  overlay?: boolean;
  pinnedIds?: number[];
  onTogglePin?: (conversation: Conversation) => void;
  folders?: Array<{ id: string; name: string }>;
  folderAssignments?: Record<number, string>;
  onCreateFolder?: (name: string) => void;
  onRenameFolder?: (folderId: string, name: string) => void;
  onRemoveFolder?: (folderId: string) => void;
  onAssignFolder?: (conversation: Conversation, folderId: string | null) => void;
};

// 抽屉收起且未开启前保持惰性占位，避免在流式输出期间每帧重算列表与日期格式。
export const ConversationHistoryPanel = memo(
  function ConversationHistoryPanel(props: Props) {
    const hasOpenedRef = useRef(Boolean(props.open));
    if (props.open) hasOpenedRef.current = true;
    if (!hasOpenedRef.current) {
      return <aside id="conversation-history-drawer" className="conversation-history-panel" hidden aria-label="对话记录" />;
    }
    return <ConversationHistoryPanelBody {...props} />;
  },
  (prev, next) => !prev.open && !next.open
);

function ConversationHistoryPanelBody({
  conversations,
  runStatuses,
  draftConversationIds,
  currentConversationId,
  busy,
  open = false,
  onClose,
  onSelect,
  onPrefetch,
  onCreate,
  onRename,
  onArchive,
  onRemove,
  onSearch,
  projects,
  onOpenProjects,
  overlay,
  pinnedIds = [],
  onTogglePin,
  folders = [],
  folderAssignments = {},
  onCreateFolder,
  onRenameFolder,
  onRemoveFolder,
  onAssignFolder
}: Props) {
  const [openMenuId, setOpenMenuId] = useState<number | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [folderDraft, setFolderDraft] = useState("");
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [remoteResults, setRemoteResults] = useState<Conversation[] | null>(null);
  const [searchPending, setSearchPending] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  const [searchAttempt, setSearchAttempt] = useState(0);
  const panelRef = useRef<HTMLElement>(null);
  const lastQuery = useRef("");
  const seenIds = useRef(new Set<number>());
  const returnFocus = useRef<HTMLElement | null>(null);
  const prefetchTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    if (prefetchTimer.current !== undefined) window.clearTimeout(prefetchTimer.current);
  }, []);
  function cancelPrefetch() {
    if (prefetchTimer.current !== undefined) {
      window.clearTimeout(prefetchTimer.current);
      prefetchTimer.current = undefined;
    }
  }
  function schedulePrefetch(conversationId: number) {
    if (!onPrefetch || conversationId === currentConversationId) return;
    cancelPrefetch();
    prefetchTimer.current = window.setTimeout(() => {
      prefetchTimer.current = undefined;
      onPrefetch(conversationId);
    }, 120);
  }
  const [measuredOverlay, setMeasuredOverlay] = useState(false);
  const modal = open && (overlay ?? measuredOverlay);

  useEffect(() => {
    if (!open || overlay !== undefined) return;
    const measure = () => {
      const position = panelRef.current ? window.getComputedStyle(panelRef.current).position : "";
      setMeasuredOverlay(position === "fixed" || position === "absolute");
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open, overlay]);

  const openRef = useRef(open);
  openRef.current = open;

  // While an overlay drawer covers the page, the content behind it must not be
  // reachable by Tab. Closing hands focus back to the opener so it is never
  // stranded on a hidden control. Both live in one effect so the opener is
  // captured before focus moves in and un-inerted before focus goes back.
  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && !panel?.contains(active)) returnFocus.current = active;
    const siblings = modal
      ? Array.from(panel?.parentElement?.children ?? []).filter(
        (element): element is HTMLElement => element !== panel && element instanceof HTMLElement
          && !element.matches(".chat-session-header, .conversation-history-backdrop") && !element.hasAttribute("inert")
      )
      : [];
    for (const element of siblings) element.setAttribute("inert", "");
    if (modal) panel?.querySelector<HTMLElement>(".conversation-history-close")?.focus({ preventScroll: true });
    return () => {
      for (const element of siblings) element.removeAttribute("inert");
      if (openRef.current) return;
      const current = document.activeElement;
      const lost = !current || current === document.body || Boolean(panel?.contains(current));
      if (!lost) return;
      const opener = returnFocus.current?.isConnected ? returnFocus.current : document.querySelector<HTMLElement>('[aria-controls="conversation-history-drawer"]');
      opener?.focus({ preventScroll: true });
    };
  }, [open, modal]);

  // Re-run the server search whenever the list changes (rename, archive, delete)
  // so an old hit cannot outlive the write that made it stale.
  useEffect(() => {
    const needle = query.trim();
    const queryChanged = lastQuery.current !== needle;
    lastQuery.current = needle;
    if (!onSearch || !needle) {
      setRemoteResults(null);
      setSearchPending(false);
      setSearchFailed(false);
      return;
    }
    setSearchPending(true);
    setSearchFailed(false);
    if (queryChanged) setRemoteResults(null);
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void onSearch(needle).then((items) => {
        // null: a newer write or refresh superseded this response; the list
        // change that caused it re-triggers this effect.
        if (!cancelled && items) setRemoteResults(items);
      }).catch(() => {
        if (!cancelled) { setRemoteResults(null); setSearchFailed(true); }
      }).finally(() => {
        if (!cancelled) setSearchPending(false);
      });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [onSearch, query, conversations, searchAttempt]);
  const filtered = useMemo(() => {
    if (remoteResults) {
      // Drop hits that no longer exist and show the current title/status of the rest.
      const current = new Map(conversations.map((conversation) => [conversation.id, conversation]));
      for (const id of current.keys()) seenIds.current.add(id);
      return remoteResults.flatMap((hit) => {
        const live = current.get(hit.id);
        if (live) return [{ ...hit, title: live.title, status: live.status }];
        // Seen in the list before but gone now: deleted since the search ran.
        return seenIds.current.has(hit.id) ? [] : [hit];
      });
    }
    const needle = query.trim().toLocaleLowerCase();
    return conversations.filter((conversation) => !needle || `${conversation.title} ${conversation.summary}`.toLocaleLowerCase().includes(needle));
  }, [conversations, query, remoteResults]);
  const searching = Boolean(query.trim());
  const hasProjects = Boolean(onOpenProjects);
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string | null>>(() => new Set());
  const projectGroups = useMemo(() => {
    const now = new Date();
    const groupItems = (items: Conversation[]) => groupConversationsByTime(items, now, pinnedIds, searching ? [] : folders, searching ? {} : folderAssignments);
    if (!hasProjects) return [{ id: null, name: "", archived: false, count: filtered.length, groups: groupItems(filtered) }];
    const projectsById = new Map<string | null, { name: string; archived: boolean; items: Conversation[] }>();
    for (const project of projects ?? []) {
      if (project.status === "active") projectsById.set(project.id, { name: project.name, archived: false, items: [] });
    }
    for (const conversation of filtered) {
      const project = conversation.project_context;
      const id = project?.id ?? null;
      const group = projectsById.get(id) ?? { name: project?.name ?? "未归类", archived: projects?.some(item => item.id === id && item.status === "archived") ?? false, items: [] };
      group.items.push(conversation);
      projectsById.set(id, group);
    }
    const uncategorized = projectsById.get(null);
    if (uncategorized) { projectsById.delete(null); projectsById.set(null, uncategorized); }
    return Array.from(projectsById).filter(([, group]) => !searching || group.items.length > 0).map(([id, group]) => ({
      id, name: group.name, archived: group.archived, count: group.items.length, groups: groupItems(group.items)
    }));
  }, [filtered, folders, folderAssignments, hasProjects, pinnedIds, projects, searching]);
  const renderNow = new Date();
  useEffect(() => setOpenMenuId(null), [currentConversationId, open, query]);

  function openConversationDialog(action: (conversation: Conversation) => void, conversation: Conversation) {
    // Restore the row trigger before the dialog captures focus for its close behavior.
    panelRef.current?.querySelector<HTMLButtonElement>(`[data-menu-trigger="${conversation.id}"][aria-expanded="true"]`)?.focus({ preventScroll: true });
    action(conversation);
  }

  function closeDrawer() {
    onClose?.();
  }

  return (
    <aside
      ref={panelRef}
      id="conversation-history-drawer"
      className={`conversation-history-panel ${open ? "drawer-open" : ""}`}
      hidden={!open}
      role={modal ? "dialog" : undefined}
      aria-modal={modal || undefined}
      aria-label="对话记录"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !modal || event.defaultPrevented || openMenuId !== null) return;
        // Escape inside a row menu closes that menu first; only a bare Escape closes the drawer.
        if (event.target instanceof Element && event.target.closest('[role="menu"]')) return;
        event.stopPropagation();
        closeDrawer();
      }}
    >
      <header>
        <div><History size={15} /><strong>对话记录</strong></div>
        <button className="conversation-history-close" type="button" onClick={closeDrawer} aria-label="关闭对话记录"><X size={16} /></button>
      </header>
      <button className="conversation-history-new" type="button" onClick={() => { onCreate(); closeDrawer(); }} disabled={busy}>
        <Plus size={15} /><span>{busy ? "正在创建…" : "新建对话"}</span>
      </button>
      {onCreateFolder ? (
        creatingFolder ? (
          <form className="conversation-folder-create" onSubmit={(event) => {
            event.preventDefault();
            const name = folderDraft.trim();
            if (!name) return;
            onCreateFolder(name);
            setFolderDraft("");
            setCreatingFolder(false);
          }}>
            <input aria-label="文件夹名称" maxLength={40} value={folderDraft} autoFocus onChange={(event) => setFolderDraft(event.target.value)} onKeyDown={(event) => {
              if (event.key === "Escape") { event.stopPropagation(); setCreatingFolder(false); setFolderDraft(""); }
            }} />
            <button type="submit" disabled={!folderDraft.trim()}>创建</button>
          </form>
        ) : <button className="conversation-history-folder" type="button" onClick={() => setCreatingFolder(true)}><FolderPlus size={15} /><span>新建文件夹</span></button>
      ) : null}
      {onOpenProjects && <button className="conversation-history-folder" type="button" onClick={() => onOpenProjects()}><FolderKanban size={15} /><span>管理项目</span></button>}
      <label className="conversation-history-search">
        <Search size={14} aria-hidden="true" />
        <input type="search" aria-label="搜索对话标题、摘要或正文" placeholder="搜索对话…" value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => {
          if (event.key === "Escape" && query) { event.stopPropagation(); setQuery(""); }
        }} />
      </label>
      <div className="conversation-history-list" onScroll={(event) => {
        if (openMenuId === null) return;
        const list = event.currentTarget;
        const trigger = list.querySelector<HTMLButtonElement>(`[data-menu-trigger="${openMenuId}"]`);
        if (!trigger) return;
        const listBounds = list.getBoundingClientRect();
        const triggerBounds = trigger.getBoundingClientRect();
        if (triggerBounds.bottom <= listBounds.top || triggerBounds.top >= listBounds.bottom) {
          setOpenMenuId(null);
        }
      }}>
        {searchFailed && query.trim() ? (
          <p className="conversation-history-empty" role="alert">
            全文搜索暂时不可用，下面只匹配标题和摘要。
            <button type="button" onClick={() => setSearchAttempt((attempt) => attempt + 1)}>重试</button>
          </p>
        ) : null}
        {!projectGroups.some(group => group.count || group.id !== null) && !searchPending ? <p className="conversation-history-empty" role="status">{searching ? (searchFailed ? "标题和摘要中没有匹配项" : "没有匹配的对话，试试其他关键词") : "还没有对话，点击上方开始"}</p> : null}
        {projectGroups.map(({ id, name, archived, count, groups }) => {
          const expanded = searching || !collapsedProjects.has(id);
          return <section key={id ?? "unassigned"} className="conversation-project-group" aria-label={onOpenProjects ? name : undefined}>
            {onOpenProjects && <div className="conversation-project-header">
              <button type="button" className="conversation-project-toggle" aria-expanded={expanded} aria-label={name} onClick={() => {
                if (searching) return;
                setOpenMenuId(null);
                setCollapsedProjects(previous => {
                  const next = new Set(previous);
                  if (next.has(id)) next.delete(id);
                  else next.add(id);
                  return next;
                });
              }}><ChevronRight size={14} aria-hidden="true" /><strong>{name}</strong><small>{archived ? `已归档 · ${count}` : count}</small></button>
              {id !== null && <>
                {!archived && <button type="button" aria-label={`在${name}中新建对话`} title="新建项目对话" disabled={busy} onClick={() => onOpenProjects(id, true)}><Plus size={15} /></button>}
                <button type="button" aria-label={`打开项目 ${name}`} title="项目详情" onClick={() => onOpenProjects(id)}><MoreHorizontal size={15} /></button>
              </>}
            </div>}
            {expanded && id !== null && !count && <p className="conversation-history-empty">暂无项目对话</p>}
            {expanded && groups.map((group) => (
          <section className="conversation-history-group" key={group.folderId ? `folder:${group.folderId}` : group.label} aria-label={group.label}>
            <FolderHeading
              label={group.label}
              folder={folders.find((item) => item.id === group.folderId)}
              renaming={renamingFolderId === group.folderId}
              onStartRename={setRenamingFolderId}
              onRename={onRenameFolder}
              onRemove={onRemoveFolder}
              onCancelRename={() => setRenamingFolderId(null)}
            />
            {group.items.map((conversation) => {
              const runStatus = runStatuses?.[conversation.id];
              const hasDraft = Boolean(draftConversationIds?.has(conversation.id) && conversation.id !== currentConversationId);
              const snippet = searching ? conversation.match_snippet : undefined;
              const targetMessageId = searching ? conversation.match_message_id : undefined;
              return (
              <div className={`conversation-history-item ${conversation.id === currentConversationId ? "active" : ""} ${conversation.status}`} data-run-status={runStatus} data-has-draft={hasDraft ? "true" : undefined} key={conversation.id}>
                <button
                  className="conversation-history-select"
                  title={conversation.title}
                  aria-current={conversation.id === currentConversationId ? "page" : undefined}
                  type="button"
                  onMouseEnter={() => schedulePrefetch(conversation.id)}
                  onMouseLeave={cancelPrefetch}
                  onFocus={() => schedulePrefetch(conversation.id)}
                  onClick={() => {
                    cancelPrefetch();
                    if (targetMessageId) onSelect(conversation.id, targetMessageId);
                    else onSelect(conversation.id);
                    closeDrawer();
                    setOpenMenuId(null);
                  }}
                >
                  <MessageCircle size={14} />
                  <span>
                    <strong>{conversation.title}</strong>
                    {snippet ? <span className="conversation-history-snippet">{renderHighlightedSnippet(snippet, query.trim())}</span> : null}
                    <small>{conversationSubtitle(conversation, renderNow, runStatus, hasDraft)}</small>
                  </span>
                </button>
                <div className="conversation-history-actions">
                  <DropdownMenu.Root
                    modal={false}
                    open={open && openMenuId === conversation.id}
                    onOpenChange={(next, details) => {
                      if (details.reason === "escape-key") details.event.stopPropagation();
                      setOpenMenuId((current) => next ? conversation.id : current === conversation.id ? null : current);
                    }}
                  >
                    <DropdownMenu.Trigger data-menu-trigger={conversation.id} title="更多操作" aria-label={`${conversation.title} 的更多操作`}>
                      <MoreHorizontal size={16} aria-hidden="true" />
                    </DropdownMenu.Trigger>
                    <DropdownMenuContent
                      className="conversation-history-menu"
                      aria-label={`${conversation.title} 的操作`}
                      align="end"
                      container={panelRef}
                      collisionBoundary={panelRef.current ?? undefined}
                    >
                      <DropdownMenu.Item onClick={() => openConversationDialog(onRename, conversation)}><Pencil size={13} aria-hidden="true" />重命名</DropdownMenu.Item>
                      <DropdownMenu.Item onClick={() => onArchive(conversation)}><Archive size={13} aria-hidden="true" />{conversation.status === "active" ? "归档" : "恢复"}</DropdownMenu.Item>
                      {onTogglePin && <DropdownMenu.Item onClick={() => onTogglePin(conversation)}><Pin size={13} aria-hidden="true" />{pinnedIds.includes(conversation.id) ? "取消置顶" : "置顶"}</DropdownMenu.Item>}
                      {onAssignFolder && folders.map((folder) => {
                        const assigned = folderAssignments[conversation.id] === folder.id;
                        return (
                          <DropdownMenu.Item key={folder.id} onClick={() => onAssignFolder(conversation, assigned ? null : folder.id)}>
                            <FolderPlus size={13} aria-hidden="true" />{assigned ? `移出${folder.name}` : `放入${folder.name}`}
                          </DropdownMenu.Item>
                        );
                      })}
                      <DropdownMenu.Item className="danger" onClick={() => openConversationDialog(onRemove, conversation)}><Trash2 size={13} aria-hidden="true" />删除</DropdownMenu.Item>
                    </DropdownMenuContent>
                  </DropdownMenu.Root>
                </div>
              </div>
              );
            })}
          </section>
            ))}
          </section>;
        })}
      </div>
    </aside>
  );
}

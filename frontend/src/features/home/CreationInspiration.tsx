import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "../../components/ui/Dialog";
import { dailyBatch, loadPreferences, recommend, recordUse, savePreferences, type Preferences } from "./inspirationPreferences";
import { DropdownMenu, DropdownMenuContent } from "../../components/ui/DropdownMenu";
import { Switch } from "../../components/ui/Switch";
import { ArrowUpLeft, Check, Maximize, Minimize, MoreHorizontal, Copy, Pencil, LayoutGrid, Sparkles, Pin, RefreshCw, X, Bookmark, BookmarkPlus, ChevronDown, ChevronUp, ChevronLeft, ChevronRight, SendHorizontal, Trash2 } from "lucide-react";
import { readStorageItem, writeStorageItem } from "../../storage";
import { galleryCategories, templateCategories, examples, type Category, type InspirationExample } from "./inspirationExamples";

function CopyPrompt({ prompt }: { prompt: string }) {
  const [notice, setNotice] = useState("");
  return <button className="inspiration-copy" type="button" disabled={!prompt.trim()} aria-label={notice || "复制提示词"} aria-live="polite" onClick={async () => {
    try {
      await navigator.clipboard.writeText(prompt);
      setNotice("已复制");
    } catch {
      setNotice("复制失败，请手动复制");
    }
  }}><Copy size={14} />{notice || "复制"}</button>;
}

const MAX_CUSTOM_TEMPLATES = 12;
const covers = examples.filter(item => item.image);

type CustomTemplate = {
  id: string;
  title: string;
  prompt: string;
};

// 按本地日历换算连续日序，避免夏令时使相邻两天相差 23 或 25 小时。
function localDay() {
  const now = new Date();
  return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86_400_000;
}

function inspirationStorageKey(accountKey?: string) {
  return accountKey ? `tuantuan-home-inspiration-collapsed:${accountKey}` : "";
}

function customTemplatesStorageKey(accountKey?: string) {
  return `tuantuan-home-custom-templates:${accountKey || "default"}`;
}

function loadCustomTemplates(accountKey?: string): CustomTemplate[] {
  try {
    const parsed: unknown = JSON.parse(readStorageItem(customTemplatesStorageKey(accountKey)) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is CustomTemplate =>
      Boolean(item && typeof item === "object" && typeof item.id === "string" && typeof item.title === "string" && typeof item.prompt === "string")
    ).slice(0, MAX_CUSTOM_TEMPLATES);
  } catch {
    return [];
  }
}

type CreationInspirationProps = {
  accountKey?: string;
  hasDraft: boolean;
  getCurrentDraft: () => string;
  onChoose: (prompt: string, title: string, onUsed: () => void, image: boolean) => void;
  onQuickSend?: (prompt: string, image: boolean) => void;
  quickSendDisabled?: boolean;
  isQuickSendDisabled?: (image: boolean) => boolean;
};

/** 首页探索创作灵感区：支持按能力分类筛选、个人自定义模板、折叠收纳、填入草稿或一键直发。 */
export function CreationInspiration({ accountKey, hasDraft, getCurrentDraft, onChoose, onQuickSend, quickSendDisabled, isQuickSendDisabled }: CreationInspirationProps) {
  const [category, setCategory] = useState<Category>("为你推荐");
  const [collapsed, setCollapsed] = useState(() => {
    const key = inspirationStorageKey(accountKey);
    return key ? readStorageItem(key) === "1" : false;
  });
  const [customTemplates, setCustomTemplates] = useState<CustomTemplate[]>(() => loadCustomTemplates(accountKey));
  const [preferences, setPreferences] = useState(() => loadPreferences(accountKey));
  const latest = useRef(preferences);
  const [day, setDay] = useState(localDay);
  const [offset, setOffset] = useState(0);
  const [batchSize, setBatchSize] = useState(6);
  const gridRef = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<InspirationExample | null>(null);
  const [zoomed, setZoomed] = useState(false);
  const [editingArt, setEditingArt] = useState(false);
  const [sequence, setSequence] = useState<InspirationExample[]>([]);
  const edits = useRef(new Map<string, { title: string; prompt: string }>());
  const trigger = useRef<HTMLButtonElement>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [customTitle, setCustomTitle] = useState("");
  const [customPrompt, setCustomPrompt] = useState("");
  const [customError, setCustomError] = useState("");

  const filtersRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    const timer = window.setTimeout(() => {
      setDay(localDay());
      setOffset(0);
    }, midnight.getTime() - Date.now());
    return () => window.clearTimeout(timer);
  }, [day]);

  useLayoutEffect(() => {
    const filters = filtersRef.current;
    if (!filters) return;

    const updateEdges = () => {
      filters.classList.toggle("can-scroll-left", filters.scrollLeft > 1);
      filters.classList.toggle("can-scroll-right", filters.scrollWidth - filters.clientWidth - filters.scrollLeft > 1);
    };
    // 只移动分类栏，避免切换分类时把工作台滚出视口。
    const centerSelected = () => {
      const selected = filters.querySelector<HTMLButtonElement>('[aria-pressed="true"]')!;
      filters.scrollLeft = selected.offsetLeft + (selected.offsetWidth - filters.clientWidth) / 2;
      updateEdges();
    };
    centerSelected();
    filters.addEventListener("scroll", updateEdges);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(centerSelected);
    observer?.observe(filters);
    return () => {
      filters.removeEventListener("scroll", updateEdges);
      observer?.disconnect();
    };
  }, [category, collapsed, customTemplates.length, preferences.favorites.length]);

  function toggleCollapsed() {
    const next = !collapsed;
    setCollapsed(next);
    const key = inspirationStorageKey(accountKey);
    if (key) writeStorageItem(key, next ? "1" : "0");
  }

  const custom: InspirationExample[] = customTemplates.map(item => ({
    ...item, category: "我的模板", description: item.prompt, tag: "个人模板", icon: Bookmark,
  }));
  const all = [...custom, ...examples];
  const saved = all.filter(item => item.category === "我的模板" || preferences.favorites.includes(item.id))
    .sort((a, b) => Number(preferences.pinned.includes(b.id)) - Number(preferences.pinned.includes(a.id)));
  const gallery = galleryCategories.some(item => item === category);
  const isCustomTab = category === "我的模板";
  const isRecommended = category === "为你推荐";

  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!isRecommended || !grid) return;

    const content = grid.closest(".home-content");
    const measure = () => {
      // 拼图用 16 条网格轨道，按实际换行位置区分两列和三列，并兼容高 DPI 亚像素偏移。
      if (grid.children.length < 4) return;
      const first = grid.children[0].getBoundingClientRect();
      if (first.height <= 0) return;
      const columns = Math.abs(grid.children[2].getBoundingClientRect().top - first.top) < 2 ? 3 : 2;
      const step = grid.children[columns].getBoundingClientRect().top - first.top;
      if (!Number.isFinite(step) || step <= 0) return;
      // 按页面未滚动时的位置计算，保留首页底部内边距；忽略无效样式值避免算出 NaN。
      const top = first.top + window.scrollY + (content?.scrollTop ?? 0);
      const rawPadding = content ? parseFloat(getComputedStyle(content).paddingBottom) : 0;
      const padding = Number.isFinite(rawPadding) ? rawPadding : 0;
      const rows = 1 + Math.floor((window.innerHeight - top - padding - first.height) / step);
      if (!Number.isFinite(rows)) return;
      setBatchSize(Math.max(6, Math.min(12, rows * columns)));
    };
    measure();
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(grid.closest(".creation-entry") ?? grid);
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [isRecommended, collapsed]);

  function visibleItems() {
    if (isCustomTab) return saved;
    if (category === "最近使用") return preferences.recent.flatMap(id => all.find(item => item.id === id) ?? []);
    if (category === "更多灵感") return covers;
    if (!isRecommended) return examples.filter(item => item.category === category);
    return recommend(dailyBatch(covers, day, offset, batchSize), preferences);
  }
  const visible = visibleItems();

  const position = sequence.findIndex(item => item.id === preview?.id);
  const stripStart = Math.max(0, Math.min(position - 2, sequence.length - 6));
  const favorited = !!preview && preferences.favorites.includes(preview.id);
  const canBrowse = !!preview?.image && sequence.length > 1;

  function showPreview(item: InspirationExample) {
    const draft = edits.current.get(item.id) ?? item;
    setCustomTitle(draft.title);
    setCustomPrompt(draft.prompt);
    setCustomError("");
    setEditingArt(false);
    setPreview(item);
  }

  function browse(offset: number) {
    if (!preview) return;
    edits.current.set(preview.id, { title: customTitle, prompt: customPrompt });
    showPreview(sequence[(position + offset + sequence.length) % sequence.length]);
  }

  function updatePreferences(next: Preferences) {
    if (!savePreferences(next, accountKey)) {
      setCustomError("偏好保存失败，请检查浏览器存储空间或权限");
      return;
    }
    latest.current = next;
    setPreferences(next);
    setCustomError("");
  }

  function toggleSaved(id: string, field: "favorites" | "pinned") {
    const ids = preferences[field];
    const removing = ids.includes(id);
    const pinned = field === "favorites" && removing ? preferences.pinned.filter(key => key !== id) : preferences.pinned;
    updatePreferences({ ...preferences, pinned, [field]: removing ? ids.filter(key => key !== id) : [id, ...ids] });
  }

  function useItem(item: InspirationExample, prompt: string, send = false) {
    // 草稿确认可能晚于收藏或清空历史，按确认时的最新偏好写入。
    const remember = () => updatePreferences(recordUse(latest.current, item.id));
    setPreview(null);
    if (!send) return onChoose(prompt, item.title, remember, !!item.image);
    onQuickSend?.(prompt, !!item.image);
    remember();
  }

  function updateCustomTemplates(next: CustomTemplate[]) {
    if (!writeStorageItem(customTemplatesStorageKey(accountKey), JSON.stringify(next))) {
      setCustomError("模板保存失败，请检查浏览器存储空间或权限");
      return false;
    }
    setCustomTemplates(next);
    setCustomError("");
    return true;
  }

  function openCustomForm(item?: CustomTemplate) {
    if (!item && customTemplates.length >= MAX_CUSTOM_TEMPLATES) {
      setCustomError("已达 12 条模板上限，请先删除不再需要的模板");
      return;
    }
    const prompt = item?.prompt ?? getCurrentDraft();
    setEditing(item?.id ?? null);
    setCustomTitle(item?.title ?? prompt.trim().slice(0, 18));
    setCustomPrompt(prompt);
    setCustomError("");
    setFormOpen(true);
  }

  function saveCustomTemplate() {
    const title = customTitle.trim().slice(0, 40);
    const prompt = customPrompt.trim();
    if (!title || !prompt) {
      setCustomError("请填写模板名称和提示词");
      return;
    }
    if (!editing && customTemplates.length >= MAX_CUSTOM_TEMPLATES) {
      setCustomError("已达 12 条模板上限，请先删除不再需要的模板");
      return;
    }
    const next = editing ? customTemplates.map(item => item.id === editing ? { ...item, title, prompt } : item)
      : [{ id: `tpl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, title, prompt }, ...customTemplates];
    if (!updateCustomTemplates(next)) return;
    setFormOpen(false);
    setPreview(null);
    setCategory("我的模板");
  }

  function deleteCustomTemplate(id: string) {
    if (!updateCustomTemplates(customTemplates.filter(item => item.id !== id))) return;
    if (editing === id) setFormOpen(false);
    updatePreferences({ ...preferences, recent: preferences.recent.filter(key => key !== id), pinned: preferences.pinned.filter(key => key !== id) });
  }

  const error = customError && <p className="creation-custom-error" role="alert">{customError}</p>;
  const form = (
    <form className="creation-custom-form" onSubmit={event => { event.preventDefault(); saveCustomTemplate(); }}>
      <label>模板名称<input maxLength={40} value={customTitle} onChange={event => setCustomTitle(event.target.value)} /></label>
      <label>{preview ? "提示词内容" : "模板提示词"}
        <textarea maxLength={4000} rows={preview ? 7 : 3} value={customPrompt} onChange={event => setCustomPrompt(event.target.value)} />
      </label>
      {preview && error}
      <div className="creation-draft-confirm-actions">
        {preview && <>
          {preview.category !== "我的模板" && <button type="button" onClick={() => toggleSaved(preview.id, "favorites")}>
            <Bookmark size={15} fill={preferences.favorites.includes(preview.id) ? "currentColor" : "none"} />
            {preferences.favorites.includes(preview.id) ? "取消收藏" : "收藏模板"}
          </button>}
        </>}
        <button type="submit" className={preview ? "" : "is-primary"}>{preview ? "另存模板" : "保存模板"}</button>
        {preview && <div className="inspiration-use">
          <button type="button" className="is-primary" disabled={!customPrompt.trim()} onClick={() => useItem(preview, customPrompt)}>
            <ArrowUpLeft size={16} />填入草稿
          </button>
          {onQuickSend && <button type="button" disabled={(isQuickSendDisabled ? isQuickSendDisabled(!!preview.image) : Boolean(quickSendDisabled)) || !customPrompt.trim()} onClick={() => useItem(preview, customPrompt, true)}>
            <SendHorizontal size={15} />直接发送
          </button>}
        </div>}
        {!preview && <button type="button" onClick={() => { setFormOpen(false); setCustomError(""); }}>取消</button>}
      </div>
    </form>
  );

  return (
    <section className="creation-inspiration" aria-labelledby="creation-inspiration-title">
      <div className="creation-inspiration-head">
        <h2 id="creation-inspiration-title"><Sparkles size={21} aria-hidden="true" />探索创作灵感</h2>
        <div className="creation-inspiration-right">
          {!collapsed && isRecommended && <>
            <label className="inspiration-personalize">
              <Switch.Root checked={preferences.personalized} aria-label="个性化推荐" onCheckedChange={personalized => {
                updatePreferences({ ...preferences, personalized });
                setOffset(0);
              }}><Switch.Thumb /></Switch.Root>
              <span>个性化<span>推荐</span></span>
            </label>
            <button type="button" className="inspiration-refresh" onClick={() => setOffset(offset + batchSize)}>
              <RefreshCw size={15} aria-hidden="true" />换一换
            </button>
          </>}
          <button type="button" className="creation-inspiration-toggle" aria-label={collapsed ? "展开" : "收起"}
            title={collapsed ? "展开" : "收起"} aria-expanded={!collapsed} onClick={toggleCollapsed}>
            {collapsed ? <ChevronDown size={18} /> : <ChevronUp size={18} />}
          </button>
        </div>
      </div>
      {!collapsed && <>
        <div className="inspiration-navigation">
          <div ref={filtersRef} className="creation-inspiration-filters" role="group" aria-label="灵感分类">
            {(gallery ? galleryCategories : templateCategories).map(item => (
              <button key={item} type="button" aria-pressed={item === category} onClick={() => {
                setCategory(item);
                setFormOpen(false);
                setCustomError("");
                setOffset(0);
              }}>
                {item === "我的模板" && saved.length > 0 ? `我的模板（${saved.length}）` : item}
              </button>
            ))}
          </div>
          <button type="button" className="inspiration-switch" onClick={() => {
            setCategory(gallery ? "效率与分析" : "为你推荐");
            setFormOpen(false);
            setCustomError("");
          }}>
            <LayoutGrid size={14} aria-hidden="true" />{gallery ? "实用模板" : "返回作品"}
          </button>
        </div>
        {isCustomTab && <div className="creation-custom-section">
          <div className="creation-custom-bar">
            <button type="button" className="creation-custom-add" onClick={() => openCustomForm()}>
              <BookmarkPlus size={14} />{hasDraft ? "将当前草稿存为模板" : "新建模板"}
            </button>
            <small>仅保存在当前浏览器账号下 · 自建 {custom.length}/{MAX_CUSTOM_TEMPLATES}</small>
          </div>
          {formOpen && !preview && form}
          {!saved.length && !formOpen && <div className="creation-custom-empty"><p>还没有自定义模板，可新建或在预览中收藏模板。</p></div>}
        </div>}
        {category === "最近使用" && <div className="creation-custom-bar inspiration-toolbar">
          <small>{visible.length ? "仅保留本机最近使用的 10 个模板" : "暂无使用记录"}</small>
          {visible.length > 0 && <button className="creation-custom-add" type="button" onClick={() => updatePreferences({ ...preferences, recent: [] })}>清空记录</button>}
        </div>}
        {!preview && error}
        <div ref={gridRef} aria-live="polite" className={`creation-inspiration-grid${gallery ? " has-covers" : ""}`}>
          {visible.map(item => {
            const cover = gallery && item.image;
            const Icon = item.icon ?? Bookmark;
            const personal = item.category === "我的模板";
            const pinned = preferences.pinned.includes(item.id);
            return (
              <article className={`creation-inspiration-card${cover ? " is-visual" : ""}`} key={item.id} data-category={item.category} data-work={cover ? item.id : undefined}>
                <button className="creation-inspiration-main" type="button" aria-haspopup="dialog"
                  aria-label={`预览提示词：${item.title}`} onClick={event => {
                    trigger.current = event.currentTarget;
                    setFormOpen(false);
                    setEditing(null);
                    // 固定本次浏览顺序，防止收藏排序或跨日换批时跳到其他作品。
                    setZoomed(false);
                    setSequence(item.image ? visible.filter(work => work.image) : []);
                    edits.current.clear();
                    showPreview(item);
                  }}>
                  {cover ? <img src={item.image} alt="" /> : <span className="creation-inspiration-icon" aria-hidden="true"><Icon size={18} /></span>}
                  <span className="creation-inspiration-copy">
                    <span className="creation-inspiration-top"><strong>{item.title}</strong>{!cover && <small>{item.tag}</small>}</span>
                    {!cover && <span className="creation-inspiration-desc">{item.description}</span>}
                  </span>
                </button>
                {cover && <button type="button" className="inspiration-remix" aria-label={`做同款：${item.title}`}
                  onClick={() => useItem(item, item.prompt)}>做同款</button>}
                {isCustomTab && <div className="inspiration-manage">
                  <button type="button" aria-pressed={pinned} onClick={() => toggleSaved(item.id, "pinned")}><Pin size={13} />{pinned ? "取消置顶" : "置顶"}</button>
                  {personal ? <>
                    <button type="button" onClick={() => openCustomForm(item)}>编辑模板</button>
                    <button className="creation-inspiration-delete" type="button" aria-label="删除模板" title={`删除「${item.title}」`} onClick={() => deleteCustomTemplate(item.id)}><Trash2 size={14} /></button>
                  </> : <button type="button" onClick={() => toggleSaved(item.id, "favorites")}>取消收藏</button>}
                </div>}
              </article>
            );
          })}
        </div>
      </>}
      <Dialog open={!!preview} onOpenChange={(open, details) => {
        if (open) return;
        if (zoomed && details.reason === "escape-key") {
          details.cancel();
          setZoomed(false);
          return;
        }
        setPreview(null);
        setCustomError("");
      }}>
        {preview && <DialogContent className={`home-dialog inspiration-dialog${preview.image ? " has-art" : ""}${zoomed && preview.image ? " is-zoomed" : ""}`} backdropClassName={preview.image ? "home-modal-backdrop art-backdrop" : "home-modal-backdrop"} finalFocus={trigger}
          aria-label={zoomed && preview.image ? preview.title : undefined}
          onKeyDown={event => {
            if (!event.currentTarget.contains(event.target as Node) || !canBrowse || event.altKey || event.ctrlKey || event.metaKey || event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            browse(event.key === "ArrowLeft" ? -1 : 1);
          }}>
          {preview.image ? <>
            <div className="art-stage">
              <img className="inspiration-art" src={preview.image} alt={preview.title} />
              <button type="button" className="art-zoom" aria-label={zoomed ? "退出大图" : "查看原图"} onClick={() => setZoomed(!zoomed)}>
                {zoomed ? <Minimize size={18} /> : <Maximize size={18} />}
              </button>
            </div>
            {canBrowse && <>
              <button type="button" className="art-prev" aria-label="上一张" onClick={() => browse(-1)}><ChevronLeft /></button>
              <button type="button" className="art-next" aria-label="下一张" onClick={() => browse(1)}><ChevronRight /></button>
            </>}
            <div className="art-panel" hidden={zoomed}>
              <header>
                <span>{preview.category}　/　{preview.tag}</span>
                <button type="button" aria-label={favorited ? "取消收藏" : "收藏模板"} aria-pressed={favorited} onClick={() => toggleSaved(preview.id, "favorites")}>
                  <Bookmark size={18} fill={favorited ? "currentColor" : "none"} />
                </button>
                <DialogClose aria-label="关闭预览"><X size={18} /></DialogClose>
              </header>
              <DialogTitle aria-label={preview.title}>
                {editingArt ? <input aria-label="模板名称" maxLength={40} value={customTitle} onChange={event => setCustomTitle(event.target.value)} /> : customTitle || preview.title}
              </DialogTitle>
              <p>{preview.description}</p>
              <div className="art-tools">
                <strong>创作提示词</strong>
                <button type="button" onClick={() => setEditingArt(!editingArt)}>
                  {editingArt ? <><Check size={16} />完成</> : <><Pencil size={16} />编辑</>}
                </button>
                <CopyPrompt key={preview.id + customPrompt} prompt={customPrompt} />
              </div>
              <div className="art-text" key={preview.id}>
                {editingArt ? <textarea autoFocus aria-label="提示词内容" maxLength={4000} value={customPrompt} onChange={event => setCustomPrompt(event.target.value)} />
                  : <p>{customPrompt || "点击编辑填写提示词"}</p>}
              </div>
              {error}
              {canBrowse && <div className="art-strip" role="group" aria-label="作品缩略图">
                {sequence.slice(stripStart, stripStart + 6).map((item, index) =>
                  <button type="button" key={item.id} aria-label={`查看作品：${item.title}`} aria-pressed={item.id === preview.id}
                    onClick={() => browse(stripStart + index - position)}>
                    <img alt="" src={item.image} />
                  </button>
                )}
                <span aria-live="polite">{position + 1}/{sequence.length}</span>
              </div>}
              <footer>
                <button className="art-use" type="button" disabled={!customPrompt.trim()} onClick={() => useItem(preview, customPrompt)}>
                  <Sparkles size={18} />做同款
                </button>
                <DropdownMenu.Root modal={false}>
                  <DropdownMenu.Trigger aria-label="更多操作"><MoreHorizontal size={19} /></DropdownMenu.Trigger>
                  <DropdownMenuContent className="home-menu" align="end" side="top" sideOffset={8}>
                    <DropdownMenu.Item nativeButton render={<button type="button" />} onClick={() => saveCustomTemplate()}>
                      <BookmarkPlus size={16} />另存模板
                    </DropdownMenu.Item>
                    {onQuickSend && <DropdownMenu.Item nativeButton render={<button type="button" />} disabled={(isQuickSendDisabled ? isQuickSendDisabled(!!preview.image) : Boolean(quickSendDisabled)) || !customPrompt.trim()} onClick={() => useItem(preview, customPrompt, true)}>
                      <SendHorizontal size={16} />直接发送
                    </DropdownMenu.Item>}
                  </DropdownMenuContent>
                </DropdownMenu.Root>
              </footer>
            </div>
          </> : <div className="inspiration-editor">
            <header className="home-dialog-head">
              <div><small>{preview.tag}</small><DialogTitle>{preview.title}</DialogTitle></div>
              <DialogClose aria-label="关闭预览"><X size={18} /></DialogClose>
            </header>
            {form}
          </div>}
        </DialogContent>}
      </Dialog>
    </section>
  );
}

import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "../../components/ui/Dialog";
import { loadPreferences, recommend, recordUse, savePreferences, type Preferences } from "./inspirationPreferences";
import { Eye, Pin, RefreshCw, X, Bookmark, BookmarkPlus, Bug, CalendarRange, ChevronDown, ChevronUp, Code2, FileCode2, FileText, GitBranch, LayoutGrid, Presentation, SendHorizontal, Trash2, type LucideIcon } from "lucide-react";
import { readStorageItem, writeStorageItem } from "../../storage";
import readingRoom from "./inspiration/reading-room.webp";
import skincare from "./inspiration/skincare.webp";
import treasureChests from "./inspiration/treasure-chests.webp";

const categories = ["为你推荐", "效率与分析", "代码与研发", "PPT 与文档", "视觉创作", "最近使用", "我的模板"] as const;
type Category = (typeof categories)[number];
const MAX_CUSTOM_TEMPLATES = 12;

type CustomTemplate = {
  id: string;
  title: string;
  prompt: string;
};

type InspirationExample = {
  id: string;
  category: Exclude<Category, "为你推荐" | "最近使用">;
  title: string;
  tag: string;
  description: string;
  prompt: string;
  image?: string;
  icon?: LucideIcon;
  featured?: boolean;
};

const examples: readonly InspirationExample[] = [
  {
    category: "效率与分析",
    id: "trip",
    title: "出行与日程规划",
    tag: "时间轴 + 对比",
    description: "按时间节点规划一日游动线并附避坑要点",
    icon: CalendarRange,
    featured: true,
    prompt: "帮我规划一份上海迪士尼亲子一日高效游玩攻略，优先用时间轴和对比卡片整理。",
  },
  {
    category: "效率与分析",
    id: "compare",
    title: "多方案架构对比",
    tag: "对比卡片 + 图表",
    description: "结构化拆解优缺点、预算与适用场景",
    icon: LayoutGrid,
    featured: true,
    prompt: "请用对比卡片和数据图表帮我对比几个主流云原生部署方案的成本与适用场景。",
  },
  {
    category: "效率与分析",
    id: "flow",
    title: "业务流程与导图",
    tag: "流程图 / 导图",
    description: "梳理业务链路、异常处理与知识层级",
    icon: GitBranch,
    prompt: "请画一张清晰的流程图说明用户下单到支付回调的完整异步状态流转，并给出关键异常分支。",
  },
  {
    category: "代码与研发",
    id: "review",
    title: "代码评审与重构",
    tag: "Code Review",
    description: "排查边界条件、性能瓶颈与最小重构方案",
    icon: Code2,
    prompt: "请帮我评审下面这段代码的可维护性、边界条件与性能瓶颈，并给出最小改动的重构建议：",
  },
  {
    category: "代码与研发",
    id: "debug",
    title: "报错定位与排障",
    tag: "排障分析",
    description: "分析错误堆栈、定位根因并给出排查步骤",
    icon: Bug,
    prompt: "我遇到了以下报错日志，请帮我分析根因、列出最可能的排查步骤，并给出修复方案：",
  },
  {
    category: "代码与研发",
    id: "rfc",
    title: "技术方案 RFC",
    tag: "架构设计",
    description: "输出目标、方案对比、接口设计与验证计划",
    icon: FileCode2,
    prompt: "请帮我起草一份清晰的技术方案 RFC，包含背景目标、架构权衡、接口设计、风险与验证计划，主题是：",
  },
  {
    category: "PPT 与文档",
    id: "slides",
    title: "演示文稿制作",
    tag: "做 PPT",
    description: "从主题或资料直接生成结构化演示文稿",
    icon: Presentation,
    featured: true,
    prompt: "帮我制作一份面向团队的季度工作复盘 PPT，包含核心成果、问题复盘、关键数据图表与下季度计划。",
  },
  {
    category: "PPT 与文档",
    id: "document",
    title: "长文档提炼与评审",
    tag: "文档分析",
    description: "快速提炼核心结论、风险点与行动项",
    icon: FileText,
    prompt: "请帮我精读并评审这份方案材料，提炼核心结论、潜在风险、遗漏前提以及可执行行动清单。",
  },
  {
    category: "视觉创作",
    id: "room",
    title: "治愈系游戏场景",
    tag: "游戏美术",
    description: "暖色阁楼与窗边书架的等距视角插画",
    image: readingRoom,
    prompt: "画一张等距视角的治愈系游戏场景。暖色阁楼里有窗边书架、木地板和一张小床，一位角色坐在床上读书。用细密线稿和柔和的午后阳光表现空间层次。",
  },
  {
    category: "视觉创作",
    id: "poster",
    title: "商品宣传海报",
    tag: "电商设计",
    description: "鼠尾草绿护肤精华竖版产品宣传图",
    image: skincare,
    prompt: "为一款护肤精华制作竖版产品图。浅鼠尾草绿的滴管瓶和纸盒摆在浅绿背景前，搭配圆形绿叶与柔和侧光，突出磨砂玻璃和纸盒的材质。",
  },
  {
    category: "视觉创作",
    id: "treasure",
    title: "3D 奇幻道具设定",
    tag: "3D 设计",
    description: "冷灰背景下的橡木宝箱与发光提灯陈列",
    image: treasureChests,
    prompt: "设计一组 3D 奇幻游戏道具。用冷灰背景陈列一组橡木宝箱、发光的黄铜提灯和散落的彩色小饰品，以柔光突出木纹和金属铆钉。",
  },
];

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
  onChoose: (prompt: string, title: string, onUsed: () => void) => void;
  onQuickSend?: (prompt: string) => void;
  quickSendDisabled?: boolean;
};

/** 首页探索创作灵感区：支持按能力分类筛选、个人自定义模板、折叠收纳、填入草稿或一键直发。 */
export function CreationInspiration({ accountKey, hasDraft, getCurrentDraft, onChoose, onQuickSend, quickSendDisabled }: CreationInspirationProps) {
  const [category, setCategory] = useState<Category>("为你推荐");
  const [collapsed, setCollapsed] = useState(() => {
    const key = inspirationStorageKey(accountKey);
    return key ? readStorageItem(key) === "1" : false;
  });
  const [customTemplates, setCustomTemplates] = useState<CustomTemplate[]>(() => loadCustomTemplates(accountKey));
  const [preferences, setPreferences] = useState(() => loadPreferences(accountKey));
  const latest = useRef(preferences);
  const [page, setPage] = useState(0);
  const [preview, setPreview] = useState<InspirationExample | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [customTitle, setCustomTitle] = useState("");
  const [customPrompt, setCustomPrompt] = useState("");
  const [customError, setCustomError] = useState("");

  const filtersRef = useRef<HTMLDivElement>(null);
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
  const isCustomTab = category === "我的模板";
  const isRecommended = category === "为你推荐";
  const ranked = recommend(examples.filter(item => !item.image), preferences);

  function visibleItems() {
    if (isCustomTab) return saved;
    if (category === "最近使用") return preferences.recent.flatMap(id => all.find(item => item.id === id) ?? []);
    if (!isRecommended) return examples.filter(item => item.category === category);
    // 步长为三，跨过末尾时从头补齐，八个示例都能轮到。
    return [...examples.filter(item => item.image), ...[0, 1, 2].map(i => ranked[(page * 3 + i) % ranked.length])];
  }
  const visible = visibleItems();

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
    if (!send) return onChoose(prompt, item.title, remember);
    onQuickSend?.(prompt);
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

  function saveCustomTemplate(event: FormEvent) {
    event.preventDefault();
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
    <form className="creation-custom-form" onSubmit={saveCustomTemplate}>
      <label>模板名称<input maxLength={40} value={customTitle} onChange={event => setCustomTitle(event.target.value)} /></label>
      <label>{preview ? "提示词内容" : "模板提示词"}
        <textarea maxLength={4000} rows={preview ? 7 : 3} value={customPrompt} onChange={event => setCustomPrompt(event.target.value)} />
      </label>
      {preview && error}
      <div className="creation-draft-confirm-actions">
        {preview && <>
          <button type="button" className="is-primary" disabled={!customPrompt.trim()} onClick={() => useItem(preview, customPrompt)}>填入草稿</button>
          {onQuickSend && <button type="button" disabled={quickSendDisabled || !customPrompt.trim()} onClick={() => useItem(preview, customPrompt, true)}>直接发送</button>}
          {preview.category !== "我的模板" && <button type="button" onClick={() => toggleSaved(preview.id, "favorites")}>
            {preferences.favorites.includes(preview.id) ? "取消收藏" : "收藏模板"}
          </button>}
        </>}
        <button type="submit" className={preview ? "" : "is-primary"}>{preview ? "另存模板" : "保存模板"}</button>
        {!preview && <button type="button" onClick={() => { setFormOpen(false); setCustomError(""); }}>取消</button>}
      </div>
    </form>
  );

  return (
    <section className="creation-inspiration" aria-labelledby="creation-inspiration-title">
      <div className="creation-inspiration-head">
        <h2 id="creation-inspiration-title">探索创作灵感</h2>
        <div className="creation-inspiration-right">
          {!collapsed && (
            <div ref={filtersRef} className="creation-inspiration-filters" role="group" aria-label="灵感分类">
              {categories.map(item => (
                <button key={item} type="button" aria-pressed={item === category} onClick={() => {
                  setCategory(item);
                  setFormOpen(false);
                  setCustomError("");
                  setPage(0);
                }}>
                  {item === "我的模板" && saved.length > 0 ? `我的模板（${saved.length}）` : item}
                </button>
              ))}
            </div>
          )}
          <button type="button" className="creation-inspiration-toggle" aria-expanded={!collapsed} onClick={toggleCollapsed}>
            <span>{collapsed ? "展开" : "收起"}</span>
            {collapsed ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronUp size={14} aria-hidden="true" />}
          </button>
        </div>
      </div>
      {!collapsed && <>
        {isRecommended && <div className="creation-custom-bar inspiration-toolbar">
          <label><input type="checkbox" checked={preferences.personalized} onChange={event => {
            updatePreferences({ ...preferences, personalized: event.target.checked });
            setPage(0);
          }} />个性化推荐</label>
          <button type="button" className="creation-custom-add" onClick={() => setPage(page + 1)}><RefreshCw size={14} />换一换</button>
        </div>}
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
        <div className={`creation-inspiration-grid${isRecommended || category === "视觉创作" ? " has-covers" : ""}`}>
          {visible.map(item => {
            const cover = item.image && (isRecommended || category === "视觉创作");
            const Icon = item.icon ?? Bookmark;
            const personal = item.category === "我的模板";
            const pinned = preferences.pinned.includes(item.id);
            return (
              <article className={`creation-inspiration-card${cover ? " is-visual" : ""}`} key={item.id}>
                <button className="creation-inspiration-main" type="button" onClick={() => useItem(item, item.prompt)}>
                  {cover ? <img src={item.image} alt="" /> : <span className="creation-inspiration-icon" aria-hidden="true"><Icon size={18} /></span>}
                  <span className="creation-inspiration-copy">
                    <span className="creation-inspiration-top"><strong>{item.title}</strong><small>{item.tag}</small></span>
                    <span className="creation-inspiration-desc">{item.description}</span>
                  </span>
                </button>
                <div className="inspiration-actions">
                  <button type="button" className="inspiration-preview" aria-label="预览提示词" title="预览提示词" onClick={event => {
                    trigger.current = event.currentTarget;
                    setFormOpen(false);
                    setEditing(null);
                    setCustomTitle(item.title);
                    setCustomPrompt(item.prompt);
                    setCustomError("");
                    setPreview(item);
                  }}><Eye size={15} /></button>
                  {onQuickSend && <button className="creation-inspiration-send" type="button" aria-label="直接发送" title={`直接发送「${item.title}」`}
                    disabled={quickSendDisabled} onClick={() => useItem(item, item.prompt, true)}><SendHorizontal size={14} /></button>}
                </div>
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
      <Dialog open={!!preview} onOpenChange={open => { if (!open) { setPreview(null); setCustomError(""); } }}>
        {preview && <DialogContent className="home-dialog inspiration-dialog" backdropClassName="home-modal-backdrop" finalFocus={trigger}>
          <header className="home-dialog-head"><DialogTitle>{preview.title}</DialogTitle><DialogClose aria-label="关闭预览"><X size={18} /></DialogClose></header>
          {form}
        </DialogContent>}
      </Dialog>
    </section>
  );
}

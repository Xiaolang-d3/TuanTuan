import { useState, type FormEvent } from "react";
import { Bookmark, BookmarkPlus, Bug, CalendarRange, ChevronDown, ChevronUp, Code2, FileCode2, FileText, GitBranch, LayoutGrid, Presentation, SendHorizontal, Trash2, type LucideIcon } from "lucide-react";
import { readStorageItem, writeStorageItem } from "../../storage";
import readingRoom from "./inspiration/reading-room.webp";
import skincare from "./inspiration/skincare.webp";
import treasureChests from "./inspiration/treasure-chests.webp";

const categories = ["为你推荐", "效率与分析", "代码与研发", "PPT 与文档", "视觉创作", "我的模板"] as const;
type Category = (typeof categories)[number];
const MAX_CUSTOM_TEMPLATES = 12;

type CustomTemplate = {
  id: string;
  title: string;
  prompt: string;
};

type InspirationExample = {
  category: Exclude<Category, "为你推荐" | "我的模板">;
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
    title: "出行与日程规划",
    tag: "时间轴 + 对比",
    description: "按时间节点规划一日游动线并附避坑要点",
    icon: CalendarRange,
    featured: true,
    prompt: "帮我规划一份上海迪士尼亲子一日高效游玩攻略，优先用时间轴和对比卡片整理。",
  },
  {
    category: "效率与分析",
    title: "多方案架构对比",
    tag: "对比卡片 + 图表",
    description: "结构化拆解优缺点、预算与适用场景",
    icon: LayoutGrid,
    featured: true,
    prompt: "请用对比卡片和数据图表帮我对比几个主流云原生部署方案的成本与适用场景。",
  },
  {
    category: "效率与分析",
    title: "业务流程与导图",
    tag: "流程图 / 导图",
    description: "梳理业务链路、异常处理与知识层级",
    icon: GitBranch,
    prompt: "请画一张清晰的流程图说明用户下单到支付回调的完整异步状态流转，并给出关键异常分支。",
  },
  {
    category: "代码与研发",
    title: "代码评审与重构",
    tag: "Code Review",
    description: "排查边界条件、性能瓶颈与最小重构方案",
    icon: Code2,
    prompt: "请帮我评审下面这段代码的可维护性、边界条件与性能瓶颈，并给出最小改动的重构建议：",
  },
  {
    category: "代码与研发",
    title: "报错定位与排障",
    tag: "排障分析",
    description: "分析错误堆栈、定位根因并给出排查步骤",
    icon: Bug,
    prompt: "我遇到了以下报错日志，请帮我分析根因、列出最可能的排查步骤，并给出修复方案：",
  },
  {
    category: "代码与研发",
    title: "技术方案 RFC",
    tag: "架构设计",
    description: "输出目标、方案对比、接口设计与验证计划",
    icon: FileCode2,
    prompt: "请帮我起草一份清晰的技术方案 RFC，包含背景目标、架构权衡、接口设计、风险与验证计划，主题是：",
  },
  {
    category: "PPT 与文档",
    title: "演示文稿制作",
    tag: "做 PPT",
    description: "从主题或资料直接生成结构化演示文稿",
    icon: Presentation,
    featured: true,
    prompt: "帮我制作一份面向团队的季度工作复盘 PPT，包含核心成果、问题复盘、关键数据图表与下季度计划。",
  },
  {
    category: "PPT 与文档",
    title: "长文档提炼与评审",
    tag: "文档分析",
    description: "快速提炼核心结论、风险点与行动项",
    icon: FileText,
    prompt: "请帮我精读并评审这份方案材料，提炼核心结论、潜在风险、遗漏前提以及可执行行动清单。",
  },
  {
    category: "视觉创作",
    title: "治愈系游戏场景",
    tag: "游戏美术",
    description: "暖色阁楼与窗边书架的等距视角插画",
    image: readingRoom,
    prompt: "画一张等距视角的治愈系游戏场景。暖色阁楼里有窗边书架、木地板和一张小床，一位角色坐在床上读书。用细密线稿和柔和的午后阳光表现空间层次。",
  },
  {
    category: "视觉创作",
    title: "商品宣传海报",
    tag: "电商设计",
    description: "鼠尾草绿护肤精华竖版产品宣传图",
    image: skincare,
    prompt: "为一款护肤精华制作竖版产品图。浅鼠尾草绿的滴管瓶和纸盒摆在浅绿背景前，搭配圆形绿叶与柔和侧光，突出磨砂玻璃和纸盒的材质。",
  },
  {
    category: "视觉创作",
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
  onChoose: (prompt: string, title?: string) => void;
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
  const [formOpen, setFormOpen] = useState(false);
  const [customTitle, setCustomTitle] = useState("");
  const [customPrompt, setCustomPrompt] = useState("");
  const [customError, setCustomError] = useState("");

  function toggleCollapsed() {
    const next = !collapsed;
    setCollapsed(next);
    const key = inspirationStorageKey(accountKey);
    if (key) writeStorageItem(key, next ? "1" : "0");
  }

  function updateCustomTemplates(next: CustomTemplate[]) {
    setCustomTemplates(next);
    writeStorageItem(customTemplatesStorageKey(accountKey), JSON.stringify(next));
  }

  function openCustomForm() {
    const currentDraft = getCurrentDraft();
    const trimmed = currentDraft.trim();
    setCustomTitle(trimmed ? trimmed.slice(0, 18) : "");
    setCustomPrompt(currentDraft);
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
    const created: CustomTemplate = { id: `tpl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, title, prompt };
    updateCustomTemplates([created, ...customTemplates].slice(0, MAX_CUSTOM_TEMPLATES));
    setFormOpen(false);
    setCustomError("");
  }

  function deleteCustomTemplate(id: string) {
    updateCustomTemplates(customTemplates.filter(item => item.id !== id));
  }

  const isCustomTab = category === "我的模板";
  const visible = category === "为你推荐"
    ? [...examples.filter(item => item.image), ...examples.filter(item => item.featured && !item.image)]
    : isCustomTab
      ? []
      : examples.filter(item => item.category === category);

  return (
    <section className="creation-inspiration" aria-labelledby="creation-inspiration-title">
      <div className="creation-inspiration-head">
        <h2 id="creation-inspiration-title">探索创作灵感</h2>
        <div className="creation-inspiration-right">
          {!collapsed && (
            <div className="creation-inspiration-filters" role="group" aria-label="灵感分类">
              {categories.map(item => (
                <button key={item} type="button" aria-pressed={item === category} onClick={() => setCategory(item)}>
                  {item === "我的模板" && customTemplates.length > 0 ? `我的模板（${customTemplates.length}）` : item}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            className="creation-inspiration-toggle"
            aria-expanded={!collapsed}
            onClick={toggleCollapsed}
          >
            <span>{collapsed ? "展开" : "收起"}</span>
            {collapsed ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronUp size={14} aria-hidden="true" />}
          </button>
        </div>
      </div>
      {!collapsed && isCustomTab && (
        <div className="creation-custom-section">
          <div className="creation-custom-bar">
            <button type="button" className="creation-custom-add" onClick={openCustomForm}>
              <BookmarkPlus size={14} aria-hidden="true" />
              <span>{hasDraft ? "将当前草稿存为模板" : "新建模板"}</span>
            </button>
            <small>仅保存在当前浏览器账号下 · 最多 {MAX_CUSTOM_TEMPLATES} 条</small>
          </div>
          {formOpen && (
            <form className="creation-custom-form" onSubmit={saveCustomTemplate}>
              <label>
                <span>模板名称</span>
                <input
                  type="text"
                  aria-label="模板名称"
                  placeholder="例如：周报总结 / Bug 排查"
                  maxLength={40}
                  value={customTitle}
                  onChange={event => { setCustomTitle(event.target.value); setCustomError(""); }}
                />
              </label>
              <label>
                <span>模板提示词</span>
                <textarea
                  aria-label="模板提示词"
                  placeholder="输入常用提示词内容…"
                  rows={3}
                  maxLength={4000}
                  value={customPrompt}
                  onChange={event => { setCustomPrompt(event.target.value); setCustomError(""); }}
                />
              </label>
              {customError && <p className="creation-custom-error" role="alert">{customError}</p>}
              <div className="creation-draft-confirm-actions">
                <button type="submit" className="is-primary">保存模板</button>
                <button type="button" onClick={() => setFormOpen(false)}>取消</button>
              </div>
            </form>
          )}
          {customTemplates.length > 0 ? (
            <div className="creation-inspiration-grid">
              {customTemplates.map(item => (
                <article className="creation-inspiration-card" key={item.id}>
                  <button
                    className="creation-inspiration-main"
                    type="button"
                    onClick={() => onChoose(item.prompt, item.title)}
                  >
                    <span className="creation-inspiration-icon" aria-hidden="true">
                      <Bookmark size={18} />
                    </span>
                    <span className="creation-inspiration-copy">
                      <span className="creation-inspiration-top">
                        <strong>{item.title}</strong>
                        <small>个人模板</small>
                      </span>
                      <span className="creation-inspiration-desc">{item.prompt}</span>
                    </span>
                  </button>
                  {onQuickSend && (
                    <button
                      className="creation-inspiration-send"
                      type="button"
                      aria-label="直接发送"
                      title={`直接发送「${item.title}」`}
                      disabled={quickSendDisabled}
                      onClick={() => onQuickSend(item.prompt)}
                    >
                      <SendHorizontal size={14} aria-hidden="true" />
                    </button>
                  )}
                  <button
                    className="creation-inspiration-delete"
                    type="button"
                    aria-label="删除模板"
                    title={`删除「${item.title}」`}
                    onClick={() => deleteCustomTemplate(item.id)}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </button>
                </article>
              ))}
            </div>
          ) : !formOpen && (
            <div className="creation-custom-empty">
              <p>还没有自定义模板，可将常用提示词或当前草稿保存为一键复用模板。</p>
            </div>
          )}
        </div>
      )}
      {!collapsed && !isCustomTab && (
        <div className={`creation-inspiration-grid${visible[0]?.image ? " has-covers" : ""}`}>
          {visible.map(item => {
            const Icon = item.icon;
            return (
              <article className={`creation-inspiration-card${item.image ? " is-visual" : ""}`} key={item.title}>
                <button
                  className="creation-inspiration-main"
                  type="button"
                  onClick={() => onChoose(item.prompt, item.title)}
                >
                  {item.image ? (
                    <img src={item.image} alt="" />
                  ) : Icon ? (
                    <span className="creation-inspiration-icon" aria-hidden="true">
                      <Icon size={18} />
                    </span>
                  ) : null}
                  <span className="creation-inspiration-copy">
                    <span className="creation-inspiration-top">
                      <strong>{item.title}</strong>
                      <small>{item.tag}</small>
                    </span>
                    <span className="creation-inspiration-desc">{item.description}</span>
                  </span>
                </button>
                {onQuickSend && (
                  <button
                    className="creation-inspiration-send"
                    type="button"
                    aria-label="直接发送"
                    title={`直接发送「${item.title}」`}
                    disabled={quickSendDisabled}
                    onClick={() => onQuickSend(item.prompt)}
                  >
                    <SendHorizontal size={14} aria-hidden="true" />
                  </button>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

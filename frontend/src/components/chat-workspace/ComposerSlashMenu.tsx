import { useEffect, useLayoutEffect, useRef } from "react";
import { BarChart3, CalendarRange, GitBranch, LayoutGrid, Network, type LucideIcon } from "lucide-react";

export type SlashCommandGroup = "skill" | "tool" | "format";

export type SlashCommand = {
  id: string;
  group: SlashCommandGroup;
  command: string;
  label: string;
  aliases: string[];
  description: string;
  template?: string;
  onExecute?: () => void;
  active?: boolean;
  icon: LucideIcon;
};

export type SlashFormatCommand = SlashCommand & {
  group: "format";
  template: string;
};

const GROUP_LABELS: Record<SlashCommandGroup, string> = {
  skill: "技能",
  tool: "工具",
  format: "格式"
};

const GROUP_KEYWORDS: Record<SlashCommandGroup, string[]> = {
  skill: ["技能", "skill", "skills", "jineng"],
  tool: ["工具", "tool", "tools", "gongju"],
  format: ["格式", "format", "geshi"]
};

export const SLASH_FORMAT_COMMANDS: SlashFormatCommand[] = [
  {
    id: "cards",
    group: "format",
    command: "/对比卡片",
    label: "对比卡片",
    aliases: ["cards", "card", "kapian", "duibi", "卡片"],
    description: "用结构化要点卡片整理方案对比",
    template: "请用对比卡片整理：",
    icon: LayoutGrid
  },
  {
    id: "chart",
    group: "format",
    command: "/数据图表",
    label: "数据图表",
    aliases: ["chart", "echarts", "tubiao", "tu", "图表"],
    description: "输出柱状图、折线图、饼图或雷达图",
    template: "请整理数据并用图表可视化：",
    icon: BarChart3
  },
  {
    id: "timeline",
    group: "format",
    command: "/时间轴",
    label: "时间轴",
    aliases: ["timeline", "shijianzhou", "xingcheng", "行程"],
    description: "按时间节点或阶段顺序规划动线",
    template: "请按时间轴顺序规划：",
    icon: CalendarRange
  },
  {
    id: "mermaid",
    group: "format",
    command: "/流程图",
    label: "流程图",
    aliases: ["mermaid", "flowchart", "liucheng", "流程"],
    description: "绘制清晰的流程图或时序图",
    template: "请画一张流程图说明：",
    icon: GitBranch
  },
  {
    id: "mindmap",
    group: "format",
    command: "/思维导图",
    label: "思维导图",
    aliases: ["mindmap", "siweidaotu", "daotu", "导图"],
    description: "生成可展开缩放的层级思维导图",
    template: "请用思维导图梳理：",
    icon: Network
  }
];

/** 识别输入框首部的 `/指令` 查询前缀；非 `/` 指令态时返回 null。 */
export function matchSlashQuery(text: string): string | null {
  const match = /^\/([^\s\n]*)$/.exec(text);
  return match ? match[1] : null;
}

/** 按命令名、别名、说明或分组关键词过滤快捷指令。 */
export function filterSlashCommands(query: string, commands: SlashCommand[] = SLASH_FORMAT_COMMANDS): SlashCommand[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return commands;
  return commands.filter((item) =>
    item.label.toLowerCase().includes(normalized)
    || item.command.toLowerCase().includes(normalized)
    || item.aliases.some((alias) => alias.toLowerCase().includes(normalized))
    || item.description.toLowerCase().includes(normalized)
    || GROUP_KEYWORDS[item.group].some((keyword) => keyword.includes(normalized))
  );
}

/** 输入 `/` 后弹出的技能、工具与可视化格式指令菜单。 */
export function ComposerSlashMenu({
  commands,
  activeIndex,
  loadingSkills = false,
  skillsError = "",
  onHoverIndex,
  onSelect
}: {
  commands: SlashCommand[];
  activeIndex: number;
  loadingSkills?: boolean;
  skillsError?: string;
  onHoverIndex: (index: number) => void;
  onSelect: (command: SlashCommand) => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    const anchor = menu?.closest<HTMLElement>('[data-slash-placement="top"]');
    const panel = anchor?.closest<HTMLElement>(".chat-main");
    if (!menu || !anchor || !panel) return;
    // 横屏键盘打开时，菜单最多只能使用表单上方到聊天面板顶部的空间。
    const measure = () => {
      const space = anchor.getBoundingClientRect().top - panel.getBoundingClientRect().top;
      menu.style.setProperty("--slash-space", `${space}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    observer.observe(anchor);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]')[activeIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex]);

  if (!commands.length && !loadingSkills && !skillsError) return null;
  const showGroups = new Set(commands.map((item) => item.group)).size > 1 || commands.some((item) => item.group !== "format");

  return (
    <div ref={menuRef} className="composer-slash-menu" role="listbox" aria-label="快捷指令">
      {commands.map((item, index) => {
        const Icon = item.icon;
        const active = index === activeIndex;
        const showGroupHeader = showGroups && (index === 0 || commands[index - 1].group !== item.group);
        return (
          <div key={item.id} className="composer-slash-entry">
            {showGroupHeader ? <div className="composer-slash-group" role="presentation">{GROUP_LABELS[item.group]}</div> : null}
            <button
              type="button"
              role="option"
              aria-selected={active}
              data-skill-active={item.active ? "true" : undefined}
              className={`composer-slash-item${active ? " is-active" : ""}`}
              onMouseEnter={() => onHoverIndex(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onSelect(item)}
            >
              <span className="composer-slash-icon" aria-hidden="true"><Icon size={15} /></span>
              <span className="composer-slash-copy">
                <strong>
                  {item.command}
                  {item.active ? <span className="composer-slash-badge">已启用</span> : null}
                </strong>
                <small>{item.description}</small>
              </span>
            </button>
          </div>
        );
      })}
      {loadingSkills ? <div className="composer-slash-status" role="status">正在读取技能…</div> : null}
      {skillsError ? <div className="composer-slash-status is-error" role="alert">{skillsError}</div> : null}
      <div className="composer-slash-hint" aria-hidden="true">↑↓ 选择 · Enter 确认 · Esc 关闭</div>
    </div>
  );
}

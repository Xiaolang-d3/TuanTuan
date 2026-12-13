import { BarChart3, CalendarRange, GitBranch, LayoutGrid, Network, type LucideIcon } from "lucide-react";

export type SlashFormatCommand = {
  id: string;
  command: string;
  label: string;
  aliases: string[];
  description: string;
  template: string;
  icon: LucideIcon;
};

export const SLASH_FORMAT_COMMANDS: SlashFormatCommand[] = [
  {
    id: "cards",
    command: "/对比卡片",
    label: "对比卡片",
    aliases: ["cards", "card", "kapian", "duibi", "卡片"],
    description: "用结构化要点卡片整理方案对比",
    template: "请用对比卡片整理：",
    icon: LayoutGrid
  },
  {
    id: "chart",
    command: "/数据图表",
    label: "数据图表",
    aliases: ["chart", "echarts", "tubiao", "tu", "图表"],
    description: "输出柱状图、折线图、饼图或雷达图",
    template: "请整理数据并用图表可视化：",
    icon: BarChart3
  },
  {
    id: "timeline",
    command: "/时间轴",
    label: "时间轴",
    aliases: ["timeline", "shijianzhou", "xingcheng", "行程"],
    description: "按时间节点或阶段顺序规划动线",
    template: "请按时间轴顺序规划：",
    icon: CalendarRange
  },
  {
    id: "mermaid",
    command: "/流程图",
    label: "流程图",
    aliases: ["mermaid", "flowchart", "liucheng", "流程"],
    description: "绘制清晰的流程图或时序图",
    template: "请画一张流程图说明：",
    icon: GitBranch
  },
  {
    id: "mindmap",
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

/** 按命令名、别名或说明过滤可视化格式快捷指令。 */
export function filterSlashCommands(query: string): SlashFormatCommand[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return SLASH_FORMAT_COMMANDS;
  return SLASH_FORMAT_COMMANDS.filter((item) =>
    item.label.toLowerCase().includes(normalized)
    || item.command.toLowerCase().includes(normalized)
    || item.aliases.some((alias) => alias.includes(normalized))
    || item.description.toLowerCase().includes(normalized)
  );
}

/** 输入 `/` 后弹出的轻量可视化格式指令菜单。 */
export function ComposerSlashMenu({
  commands,
  activeIndex,
  onHoverIndex,
  onSelect
}: {
  commands: SlashFormatCommand[];
  activeIndex: number;
  onHoverIndex: (index: number) => void;
  onSelect: (command: SlashFormatCommand) => void;
}) {
  if (!commands.length) return null;
  return (
    <div className="composer-slash-menu" role="listbox" aria-label="可视化格式快捷指令">
      {commands.map((item, index) => {
        const Icon = item.icon;
        const active = index === activeIndex;
        return (
          <button
            key={item.id}
            type="button"
            role="option"
            aria-selected={active}
            className={`composer-slash-item${active ? " is-active" : ""}`}
            onMouseEnter={() => onHoverIndex(index)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onSelect(item)}
          >
            <span className="composer-slash-icon" aria-hidden="true"><Icon size={15} /></span>
            <span className="composer-slash-copy">
              <strong>{item.command}</strong>
              <small>{["timeline", "flow"].includes(item.id) ? "流程" : item.id === "chart" ? "数据" : "整理"} · {item.description}</small>
            </span>
          </button>
        );
      })}
      <div className="composer-slash-hint" aria-hidden="true">↑↓ 选择 · Enter 填入 · Esc 关闭</div>
    </div>
  );
}

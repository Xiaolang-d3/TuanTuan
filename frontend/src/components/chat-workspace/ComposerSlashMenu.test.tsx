import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Plug, Sparkles } from "lucide-react";
import { afterEach, expect, it, vi } from "vitest";
import { ComposerSlashMenu, SLASH_FORMAT_COMMANDS, filterSlashCommands, matchSlashQuery, type SlashCommand } from "./ComposerSlashMenu";

afterEach(() => cleanup());

it("matches slash queries only for leading single-token slash input", () => {
  expect(matchSlashQuery("/")).toBe("");
  expect(matchSlashQuery("/chart")).toBe("chart");
  expect(matchSlashQuery("/对比")).toBe("对比");
  expect(matchSlashQuery("普通问题 /chart")).toBeNull();
  expect(matchSlashQuery("/chart 柱状图")).toBeNull();
});

it("filters commands by Chinese label, English alias, description, and group keyword", () => {
  expect(filterSlashCommands("")).toHaveLength(SLASH_FORMAT_COMMANDS.length);
  expect(filterSlashCommands("echarts").map((c) => c.id)).toEqual(["chart"]);
  expect(filterSlashCommands("chart").map((c) => c.id)).toEqual(["chart", "mermaid"]);
  expect(filterSlashCommands("导图").map((c) => c.id)).toEqual(["mindmap"]);

  const mixed: SlashCommand[] = [
    { id: "skill:weekly", group: "skill", command: "/周报助手", label: "周报助手", aliases: ["weekly"], description: "整理周报", active: true, icon: Sparkles, onExecute: vi.fn() },
    { id: "tool:extensions", group: "tool", command: "/外部连接", label: "外部连接", aliases: ["mcp"], description: "管理插件与 MCP", icon: Plug, onExecute: vi.fn() },
    ...SLASH_FORMAT_COMMANDS,
  ];
  expect(filterSlashCommands("技能", mixed).map((c) => c.id)).toEqual(["skill:weekly"]);
  expect(filterSlashCommands("工具", mixed).map((c) => c.id)).toEqual(["tool:extensions"]);
  expect(filterSlashCommands("格式", mixed).map((c) => c.id)).toEqual(SLASH_FORMAT_COMMANDS.map((c) => c.id));
});

it("renders grouped slash options with active skill badge, status rows, and invokes onSelect on click", () => {
  const onSelect = vi.fn();
  const commands: SlashCommand[] = [
    { id: "skill:weekly", group: "skill", command: "/周报助手", label: "周报助手", aliases: ["weekly"], description: "整理周报", active: true, icon: Sparkles, onExecute: vi.fn() },
    { id: "tool:extensions", group: "tool", command: "/外部连接", label: "外部连接", aliases: ["mcp"], description: "管理插件与 MCP", icon: Plug, onExecute: vi.fn() },
    ...SLASH_FORMAT_COMMANDS,
  ];
  render(
    <ComposerSlashMenu
      commands={commands}
      activeIndex={1}
      loadingSkills
      skillsError="读取失败"
      onHoverIndex={vi.fn()}
      onSelect={onSelect}
    />
  );

  const menu = screen.getByRole("listbox", { name: "快捷指令" });
  expect(menu).toHaveTextContent("技能");
  expect(menu).toHaveTextContent("工具");
  expect(menu).toHaveTextContent("格式");
  expect(screen.getByText("已启用")).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent("正在读取技能…");
  expect(screen.getByRole("alert")).toHaveTextContent("读取失败");

  const options = screen.getAllByRole("option");
  expect(options).toHaveLength(commands.length);
  expect(options[0]).toHaveAttribute("data-skill-active", "true");
  expect(options[1]).toHaveAttribute("aria-selected", "true");

  fireEvent.click(options[2]);
  expect(onSelect).toHaveBeenCalledWith(commands[2]);
});

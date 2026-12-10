import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ComposerSlashMenu, SLASH_FORMAT_COMMANDS, filterSlashCommands, matchSlashQuery } from "./ComposerSlashMenu";

afterEach(() => cleanup());

it("matches slash queries only for leading single-token slash input", () => {
  expect(matchSlashQuery("/")).toBe("");
  expect(matchSlashQuery("/chart")).toBe("chart");
  expect(matchSlashQuery("/对比")).toBe("对比");
  expect(matchSlashQuery("普通问题 /chart")).toBeNull();
  expect(matchSlashQuery("/chart 柱状图")).toBeNull();
});

it("filters commands by Chinese label, English alias, and description", () => {
  expect(filterSlashCommands("")).toHaveLength(SLASH_FORMAT_COMMANDS.length);
  expect(filterSlashCommands("echarts").map((c) => c.id)).toEqual(["chart"]);
  expect(filterSlashCommands("chart").map((c) => c.id)).toEqual(["chart", "mermaid"]);
  expect(filterSlashCommands("导图").map((c) => c.id)).toEqual(["mindmap"]);
});

it("renders slash options and invokes onSelect on click", () => {
  const onSelect = vi.fn();
  render(
    <ComposerSlashMenu
      commands={SLASH_FORMAT_COMMANDS}
      activeIndex={1}
      onHoverIndex={vi.fn()}
      onSelect={onSelect}
    />
  );

  const options = screen.getAllByRole("option");
  expect(options).toHaveLength(SLASH_FORMAT_COMMANDS.length);
  expect(options[1]).toHaveAttribute("aria-selected", "true");

  fireEvent.click(options[2]);
  expect(onSelect).toHaveBeenCalledWith(SLASH_FORMAT_COMMANDS[2]);
});

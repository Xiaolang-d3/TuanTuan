import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SettingsSearch } from "./SettingsSearch";

describe("SettingsSearch", () => {
  afterEach(() => { cleanup(); window.location.hash = ""; });

  /** 在搜索框里输入并返回结果名称。 */
  async function search(text: string) {
    const input = screen.getByRole("combobox", { name: "搜索设置" });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: text } });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    await screen.findByRole("listbox");
    return screen.queryAllByRole("option").map((option) => option.textContent);
  }
  it("finds a setting by keyword and jumps to it, not to a same-named item on the current page", async () => {
    const { rerender } = render(
      <>
        <SettingsSearch />
        <section className="settings-workspace settings-general"><div className="settings-main"><section className="settings-group"><h2>修改密码</h2></section></div></section>
      </>
    );
    expect(await search("登录")).toContain("修改密码账号与安全");
    fireEvent.click(screen.getByRole("option", { name: /修改密码/ }));
    expect(window.location.hash).toBe("#/settings/account");
    expect(screen.getByRole("heading", { name: "修改密码" }).closest("section")).not.toHaveClass("settings-highlight");

    rerender(
      <>
        <SettingsSearch />
        <section className="settings-workspace settings-account"><div className="settings-main"><section className="settings-group"><h2>修改密码</h2></section></div></section>
      </>
    );
    await waitFor(() => expect(screen.getByRole("heading", { name: "修改密码" }).closest("section")).toHaveClass("settings-highlight"));
  });

  it("explains when nothing matches", async () => {
    render(<SettingsSearch />);
    expect(await search("不存在的设置")).toEqual([]);
    expect(await screen.findByText("没有匹配的设置项")).toBeInTheDocument();
  });
});

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppTopBar } from "./AppTopBar";

describe("AppTopBar", () => {
  afterEach(cleanup);

  it("renders page actions without a duplicate page title or account entry", () => {
    const onRefresh = vi.fn();
    render(<AppTopBar><button onClick={onRefresh}>刷新</button></AppTopBar>);
    const action = screen.getByRole("button", { name: "刷新" });
    expect(action.closest(".app-topbar-actions")).toBeTruthy();
    expect(screen.queryByRole("heading")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "账号菜单" })).not.toBeInTheDocument();
    fireEvent.click(action);
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("does not leave an empty bar when there are no actions", () => {
    const { container } = render(<AppTopBar />);
    expect(container).toBeEmptyDOMElement();
  });
});

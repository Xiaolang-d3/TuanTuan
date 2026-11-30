import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentKernelSettings } from "./AgentKernelSettings";

const choices = [
  { id: "tuantuan" as const, name: "团团内核", available: true, reason: "" },
  { id: "dsh" as const, name: "DeepSeek Harness", available: true, reason: "" }
];

describe("AgentKernelSettings", () => {
  afterEach(cleanup);

  it("saves the selected default kernel", () => {
    const onChange = vi.fn();
    render(<AgentKernelSettings choices={choices} defaultKernel="tuantuan" busy={false} onChange={onChange} />);

    fireEvent.change(screen.getByLabelText("新对话默认内核"), { target: { value: "dsh" } });

    expect(onChange).toHaveBeenCalledWith("dsh");
  });

  it("does not show a saved DSH option absent from the hosted catalog, even while loading", () => {
    const onChange = vi.fn();
    const { rerender } = render(<AgentKernelSettings choices={[]} defaultKernel="dsh" busy={false} onChange={onChange} />);
    const select = screen.getByRole("combobox", { name: "新对话默认内核" });
    expect(select).toBeDisabled();
    expect(within(select).queryByRole("option", { name: /DeepSeek Harness/ })).not.toBeInTheDocument();

    rerender(<AgentKernelSettings choices={[choices[0]]} defaultKernel="dsh" busy={false} onChange={onChange} />);
    expect(select).toHaveValue("tuantuan");
    expect(within(select).getAllByRole("option")).toHaveLength(1);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("explains the fallback when the saved default is unavailable", () => {
    render(
      <AgentKernelSettings
        choices={[choices[0], { ...choices[1], available: false, reason: "需要先添加并启用 DeepSeek 模型档案" }]}
        defaultKernel="dsh"
        busy={false}
        onChange={vi.fn()}
      />
    );

    expect(screen.getByRole("status")).toHaveTextContent("新对话会先使用团团内核");
  });
});

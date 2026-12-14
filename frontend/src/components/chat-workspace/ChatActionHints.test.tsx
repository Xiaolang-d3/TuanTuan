import { useRef } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ChatActionHints } from "./ChatActionHints";

afterEach(cleanup);

function Actions() {
  const root = useRef<HTMLElement>(null);
  return <section ref={root}>
    <ChatActionHints root={root} />
    <button aria-label="重新生成回答" title="重新生成，将替换本轮及后续消息"><svg /></button>
    <button aria-label="展开编辑器"><svg /></button>
  </section>;
}

it("保留操作影响提示，离开按钮时还原原生标题", async () => {
  render(<Actions />);
  const button = screen.getByRole("button", { name: "重新生成回答" });
  fireEvent.pointerOver(button, { pointerType: "mouse" });
  expect(await screen.findByRole("tooltip")).toHaveTextContent("重新生成，将替换本轮及后续消息");
  fireEvent.pointerOut(button);
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(button).toHaveAttribute("title", "重新生成，将替换本轮及后续消息");
});

it("键盘聚焦时显示图标按钮名称，Escape 关闭且保留焦点", async () => {
  render(<Actions />);
  const button = screen.getByRole("button", { name: "展开编辑器" });
  button.focus();
  expect(await screen.findByRole("tooltip")).toHaveTextContent("展开编辑器");
  fireEvent.keyDown(button, { key: "Escape" });
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(button).toHaveFocus();
});

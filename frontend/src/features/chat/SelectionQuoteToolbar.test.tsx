import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SelectionQuoteToolbar } from "./SelectionQuoteToolbar";

const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});

it("triggers onAsk and copies selected text with feedback", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const onAsk = vi.fn();
  const onClose = vi.fn();

  render(
    <SelectionQuoteToolbar
      text="关键结论"
      rect={{ left: 240, top: 180, bottom: 200, width: 80 }}
      onAsk={onAsk}
      onClose={onClose}
    />
  );

  const toolbar = screen.getByRole("toolbar", { name: "选中文本操作" });
  expect(toolbar).toHaveAttribute("data-placement", "above");

  fireEvent.click(screen.getByRole("button", { name: "追问这段" }));
  expect(onAsk).toHaveBeenCalledWith("关键结论");

  fireEvent.click(screen.getByRole("button", { name: "复制选中" }));
  expect(writeText).toHaveBeenCalledWith("关键结论");
  await waitFor(() => expect(screen.getByRole("button", { name: "已复制" })).toBeVisible());
});

it("flips below near top edge and closes on Escape or scroll", () => {
  const onClose = vi.fn();
  render(
    <SelectionQuoteToolbar
      text="顶部内容"
      rect={{ left: 10, top: 24, bottom: 44, width: 40 }}
      onAsk={vi.fn()}
      onClose={onClose}
    />
  );

  const toolbar = screen.getByRole("toolbar", { name: "选中文本操作" });
  expect(toolbar).toHaveAttribute("data-placement", "below");

  fireEvent.keyDown(document, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);

  fireEvent.scroll(window);
  expect(onClose).toHaveBeenCalledTimes(2);
});

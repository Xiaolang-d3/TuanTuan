import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MarkdownTable, tableRowsToCsv, tableRowsToTsv } from "./MarkdownTable";

const mocks = vi.hoisted(() => ({ downloadText: vi.fn() }));
vi.mock("./result-files", () => ({ downloadText: mocks.downloadText }));

const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});

it("formats TSV and BOM-prefixed RFC-4180 CSV cleanly", () => {
  const rows = [
    ["方案", "费用", "备注"],
    ["早享卡", "¥149", '包含"提前1小时"入园, 推荐']
  ];
  expect(tableRowsToTsv(rows)).toBe('方案\t费用\t备注\n早享卡\t¥149\t包含"提前1小时"入园, 推荐');
  expect(tableRowsToCsv(rows)).toBe('\uFEFF方案,费用,备注\r\n早享卡,¥149,"包含""提前1小时""入园, 推荐"');
});

it("copies table as TSV, exports CSV, and toggles horizontal scroll shadows", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

  const { container } = render(
    <div className="message-markdown">
      <MarkdownTable>
        <thead>
          <tr><th>项目</th><th>排队</th></tr>
        </thead>
        <tbody>
          <tr><td>热力追踪</td><td>65分钟</td></tr>
        </tbody>
      </MarkdownTable>
    </div>
  );

  fireEvent.click(screen.getByRole("button", { name: "复制表格" }));
  expect(writeText).toHaveBeenCalledWith("项目\t排队\n热力追踪\t65分钟");
  await waitFor(() => expect(screen.getByRole("button", { name: "已复制" })).toBeVisible());

  fireEvent.click(screen.getByRole("button", { name: "导出 CSV" }));
  expect(mocks.downloadText).toHaveBeenCalledWith(
    "\uFEFF项目,排队\r\n热力追踪,65分钟",
    "表格数据.csv",
    "text/csv;charset=utf-8"
  );

  const scrollBox = screen.getByRole("region", { name: "表格，支持横向滚动" });
  Object.defineProperty(scrollBox, "clientWidth", { configurable: true, value: 240 });
  Object.defineProperty(scrollBox, "scrollWidth", { configurable: true, value: 480 });
  Object.defineProperty(scrollBox, "scrollLeft", { configurable: true, writable: true, value: 0 });
  fireEvent.scroll(scrollBox);
  expect(container.querySelector(".chat-table-scroll-shell")).toHaveClass("has-scroll-right");
  expect(container.querySelector(".chat-table-scroll-shell")).not.toHaveClass("has-scroll-left");

  scrollBox.scrollLeft = 40;
  fireEvent.scroll(scrollBox);
  expect(container.querySelector(".chat-table-scroll-shell")).toHaveClass("has-scroll-left");
  expect(container.querySelector(".chat-table-scroll-shell")).toHaveClass("has-scroll-right");
});

it("按数值排序后复制、导出与全屏保持一致", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  render(<MarkdownTable>
    <thead><tr><th>费用</th></tr></thead>
    <tbody><tr><td>1,200 元</td></tr><tr><td><strong>90 元</strong></td></tr></tbody>
  </MarkdownTable>);
  fireEvent.click(screen.getByLabelText("排序：费用"));
  expect(screen.getByRole("columnheader")).toHaveAttribute("aria-sort", "ascending");
  fireEvent.click(screen.getByText("复制表格"));
  expect(writeText).toHaveBeenCalledWith("费用\n90 元\n1,200 元");
  fireEvent.click(screen.getByText("导出 CSV"));
  expect(mocks.downloadText.mock.calls[0][0]).toBe('\uFEFF费用\r\n90 元\r\n"1,200 元"');
  fireEvent.click(screen.getByText("全屏查看"));
  const dialog = await screen.findByRole("dialog", { name: "表格预览" });
  expect(dialog.querySelector("td strong")).toHaveTextContent("90 元");
  expect(dialog.querySelector("td")).toHaveTextContent("90 元");
});

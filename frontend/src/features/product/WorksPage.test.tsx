import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { createApiClient } from "../../api/client";
import { WorksPage } from "./WorksPage";

afterEach(cleanup);

it("为每张作品卡片只保留一个可聚焦的打开入口，标题和封面共用它", async () => {
  const fetchJson = vi.fn(async (endpoint: string) => {
    if (endpoint === "/works/final") return { items: [{ id: "final", kind: "presentation", filename: "周报.pptx", created_at: "2026-11-20", size: 128 }] };
    if (endpoint.startsWith("/creation-records")) return { items: [{ kind: "presentation", id: "original", title: "月报", conversation_id: 7, status: "succeeded", updated_at: "2026-11-19" }], has_more: false };
    return { items: [], has_more: false };
  });
  const onOpenRecord = vi.fn();
  render(<WorksPage apiBase="/api" accessToken="" ready fetchJson={fetchJson as ReturnType<typeof createApiClient>}
    onOpenImages={vi.fn()} onOpenRecord={onOpenRecord}/>);

  const filterGroup = within(screen.getByRole("group", { name: "作品类型" }));
  expect(filterGroup.getAllByRole("button").map((button) => button.textContent)).toEqual([
    "图片", "演示文稿", "视频"
  ]);
  expect(filterGroup.getByRole("button", { name: "图片" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(filterGroup.getByRole("button", { name: "视频" }));
  expect(await screen.findByRole("heading", { name: "还没有视频" })).toBeInTheDocument();
  expect(screen.getByText("视频生成接入后，作品会自动出现在这里。")).toBeInTheDocument();
  fireEvent.click(filterGroup.getByRole("button", { name: "图片" }));
  fireEvent.click(filterGroup.getByRole("button", { name: "演示文稿" }));
  const finalized = await screen.findByRole("button", { name: "打开 周报.pptx" });
  const original = await screen.findByRole("button", { name: "打开 月报" });
  for (const card of screen.getAllByRole("article")) {
    expect(within(card).getAllByRole("button")).toHaveLength(1);
  }
  expect(within(finalized).getByText("PPTX")).toBeVisible();
  finalized.focus();
  expect(finalized).toHaveFocus();
  fireEvent.click(within(finalized).getByText("周报.pptx"));
  const detail = screen.getByRole("dialog", { name: "作品详情" });
  expect(within(detail).getByRole("button", { name: "下载定稿" })).toBeEnabled();
  fireEvent.click(within(detail).getByRole("button", { name: "关闭详情" }));
  expect(finalized).toHaveFocus();

  fireEvent.click(original);
  expect(onOpenRecord).toHaveBeenCalledExactlyOnceWith({ kind: "presentation", id: "original", conversation_id: 7 });
});

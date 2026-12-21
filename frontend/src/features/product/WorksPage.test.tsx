import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { createApiClient } from "../../api/client";
import { WorksPage } from "./WorksPage";

import { downloadBlob } from "../chat/result-files";

vi.mock("../chat/result-files", () => ({ downloadBlob: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const imported = {
  id: 21, title: "演示视频", original_filename: "演示视频.mp4", mime_type: "video/mp4",
  created_at: "2026-11-21", updated_at: "2026-11-25", file_available: true,
};
const generated = {
  id: "21", status: "succeeded", filename: "海浪.mp4", created_at: "2026-11-26", artifact_id: "wave", version: 2,
};

function openVideos(read: (path: string) => Promise<unknown>) {
  const onOpenLibrarySource = vi.fn();
  const onOpenRecord = vi.fn();
  const fetchJson = vi.fn(read);
  render(<WorksPage apiBase="/api" accessToken="session" ready fetchJson={fetchJson as ReturnType<typeof createApiClient>}
    onOpenImages={vi.fn()} onOpenLibrarySource={onOpenLibrarySource} onOpenRecord={onOpenRecord} />);
  fireEvent.click(screen.getByRole("button", { name: "视频" }));
  return { onOpenLibrarySource, onOpenRecord };
}

it("区分导入文件和已完成的生成作品，按更新时间排序并排除已回收、非视频和未完成任务", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
  openVideos(async path => {
    if (path === "/library/sources") return [
      imported,
      { ...imported, id: 22, title: "", original_filename: "片段.webm", mime_type: "video/webm", updated_at: "2026-11-22" },
      { ...imported, id: 23, title: "录屏.mov", mime_type: "video/quicktime", updated_at: "2026-11-24" },
      { ...imported, id: 24, title: "已回收", trashed_at: "2026-11-22" },
      { ...imported, id: 25, title: "不是视频", mime_type: "audio/mpeg" },
    ];
    if (path === "/video-studio/history") return { items: [generated, { ...generated, id: "22", status: "running" }, { ...generated, id: "23", artifact_id: null }] };
    return { items: [] };
  });
  await screen.findByText("海浪.mp4");
  await screen.findByText("演示视频");
  const cards = screen.getAllByRole("article");
  expect(cards.map(card => within(card).getByRole("button").getAttribute("aria-label"))).toEqual([
    "打开 海浪.mp4", "打开 演示视频", "打开 录屏.mov", "打开 片段.webm",
  ]);
  expect(cards[0]).toHaveTextContent("生成作品");
  expect(cards[1]).toHaveTextContent("导入文件");
  expect(cards[1]).toHaveTextContent("2026-11-25");
});

it.each([
  ["演示视频", "演示视频.mp4", "/api/library/sources/21/file", "在我的文件中管理"],
  ["海浪.mp4", "海浪.mp4", "/api/artifacts/wave/versions/2/file", "查看生成任务"],
])("通过授权接口预览 %s，允许重试、下载和返回来源", async (title, filename, path, source) => {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:video", revokeObjectURL: vi.fn() }));
  const blob = new Blob(["movie"], { type: "video/mp4" });
  const fetchFile = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValue({ ok: true, blob: async () => blob });
  const fetchThumbnail = vi.fn().mockResolvedValue({ ok: true, blob: async () => new Blob(["cover"]) });
  vi.stubGlobal("fetch", (url: string, options: RequestInit) => url.endsWith("/thumbnail") ? fetchThumbnail(url, options) : fetchFile(url, options));
  const { onOpenLibrarySource, onOpenRecord } = openVideos(async endpoint => endpoint === "/library/sources" ? [imported]
    : { items: endpoint === "/video-studio/history" ? [generated] : [] });
  const card = await screen.findByRole("button", { name: `打开 ${title}` });
  card.focus();
  expect(card).toHaveFocus();
  expect(fetchFile).not.toHaveBeenCalled();
  expect(fetchThumbnail).toHaveBeenCalledWith("/api/video-studio/tasks/21/thumbnail", expect.objectContaining({ headers: { Authorization: "Bearer session" } }));
  fireEvent.click(card);
  const detail = within(screen.getByRole("dialog", { name: "视频作品" }));
  await detail.findByRole("alert");
  expect(detail.getByRole("button", { name: "下载视频" })).toBeDisabled();
  fireEvent.click(detail.getByRole("button", { name: "重新加载视频" }));
  const video = await detail.findByLabelText(title);
  expect(video).toHaveAttribute("controls");
  expect(video).toHaveAttribute("src", "blob:video");
  expect(fetchFile).toHaveBeenCalledTimes(2);
  expect(fetchFile).toHaveBeenLastCalledWith(path, expect.objectContaining({ headers: { Authorization: "Bearer session" } }));
  fireEvent.error(video);
  expect(detail.getByRole("alert")).toHaveTextContent("无法播放");
  fireEvent.click(detail.getByRole("button", { name: "下载视频" }));
  expect(downloadBlob).toHaveBeenCalledWith(blob, filename);
  fireEvent.click(detail.getByRole("button", { name: source }));
  if (title === "演示视频") expect(onOpenLibrarySource).toHaveBeenCalledWith(21);
  if (title === "海浪.mp4") expect(onOpenRecord).toHaveBeenCalledWith({ kind: "video", id: "21", conversation_id: null });
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:video");
});

it.each(["/library/sources", "/video-studio/history"])("%s 失败不影响其它来源，重试可以恢复", async failed => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
  let unavailable = true;
  openVideos(async path => {
    if (path === failed && unavailable) throw new Error("读取失败");
    if (path === "/library/sources") return [imported];
    return { items: path === "/video-studio/history" ? [generated] : [] };
  });
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(await screen.findByText(failed === "/library/sources" ? "海浪.mp4" : "演示视频")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "图片" }));
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "视频" }));
  const retry = await screen.findByRole("button", { name: "重新加载" });
  unavailable = false;
  fireEvent.click(retry);
  expect(await screen.findByText("海浪.mp4")).toBeVisible();
  expect(await screen.findByText("演示视频")).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
});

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

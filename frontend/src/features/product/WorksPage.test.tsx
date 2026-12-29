// @ts-expect-error Node types are intentionally not part of the production frontend.
import { readFileSync } from "node:fs";
// @ts-expect-error Node types are intentionally not part of the production frontend.
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { createApiClient } from "../../api/client";
import { downloadBlob } from "../chat/result-files";
import type { WorkItem, WorksListResponse } from "./worksApi";
import { WorksPage } from "./WorksPage";

vi.mock("../chat/result-files", () => ({ downloadBlob: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function makeImageWork(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    key: "image_asset:a1",
    kind: "image",
    origin: "generated",
    title: "海报.png",
    filename: "海报.png",
    summary: "极简建筑光影概念图",
    model_name: "Imagen 4",
    requested_size: "3:4",
    width: 900,
    height: 1200,
    size_bytes: 2048,
    created_at: new Date().toISOString(),
    conversation_id: 12,
    task_id: "task-1",
    thumbnail_path: "/chat-assets/a1/thumbnail",
    download_path: "/chat-assets/a1/file",
    starred: false,
    trashed_at: null,
    project_ref: { kind: "image", source_id: "task-1" },
    projects: [],
    versions: [
      {
        key: "image_asset:a1",
        asset_id: "a1",
        task_id: "task-1",
        label: "v1 原图",
        prompt: "极简建筑光影概念图",
        model_name: "Imagen 4",
        requested_size: "3:4",
        width: 900,
        height: 1200,
        size_bytes: 2048,
        created_at: new Date().toISOString(),
        thumbnail_path: "/chat-assets/a1/thumbnail",
        file_path: "/chat-assets/a1/file",
      },
    ],
    slides: [],
    ...overrides,
  };
}

function makePresentationWork(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    key: "final_work:fw1",
    kind: "presentation",
    origin: "archived",
    title: "季度汇报.pptx",
    filename: "季度汇报.pptx",
    summary: "Q4 演进总结",
    model_name: "",
    requested_size: "",
    width: null,
    height: null,
    size_bytes: 2 * 1024 * 1024,
    created_at: new Date().toISOString(),
    conversation_id: 21,
    task_id: null,
    thumbnail_path: "/artifacts/art1/versions/1/file",
    download_path: "/works/final/fw1/file",
    starred: false,
    trashed_at: null,
    project_ref: { kind: "final_work", source_id: "fw1" },
    projects: [],
    versions: [],
    slides: [
      { index: 1, label: "第 1 页", preview_path: "/artifacts/art1/versions/1/file" },
      { index: 2, label: "第 2 页", preview_path: "/artifacts/art2/versions/1/file" },
    ],
    ...overrides,
  };
}

describe("WorksPage upgraded interactions", () => {
  it("按本地日期搜索并可移除最近搜索，日期分组可折叠和整组选取", async () => {
    const fetchJson = vi.fn(async (_path: string) => ({
      items: [makeImageWork()], total: 1, has_more: false,
      counts: { image: 1, presentation: 0, video: 0, trash: 0 },
    }));
    render(<WorksPage apiBase="/api" ready accessToken="tok" fetchJson={fetchJson as ReturnType<typeof createApiClient>} onOpenImages={vi.fn()} />);
    const group = await screen.findByRole("button", { name: /今天/ });
    fireEvent.click(group);
    expect(screen.queryByLabelText("打开 海报.png")).toBeNull();
    fireEvent.click(group);
    fireEvent.click(screen.getByText("选择"));
    fireEvent.click(screen.getByText(/选本组/));
    expect(screen.getByText("已选 1")).toBeVisible();
    fireEvent.click(screen.getByText("完成"));
    fireEvent.click(screen.getByLabelText("搜索作品"));
    fireEvent.click(screen.getByText("最近生成的 PPT"));
    await waitFor(() => expect(fetchJson).toHaveBeenCalledWith(expect.stringContaining("created_from="), expect.anything()));
    const params = new URL(fetchJson.mock.calls.at(-1)![0], "https://example.org").searchParams;
    expect(params.get("q")).toBe("生成的 PPT");
    const end = new Date(params.get("created_to")!);
    expect(end.getHours()).toBe(0);
    end.setDate(end.getDate() - 7);
    expect(params.get("created_from")).toBe(end.toISOString());
    fireEvent.click(screen.getByLabelText("退出搜索"));
    fireEvent.click(screen.getByLabelText("搜索作品"));
    fireEvent.click(screen.getByLabelText("移除该记录 最近生成的 PPT"));
    expect(screen.queryByText("最近搜索")).toBeNull();
    const input = screen.getByRole("searchbox");
    fireEvent.change(input, { target: { value: "秋日海报" } });
    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.click(screen.getByLabelText("搜索作品"));
    expect(screen.getByLabelText("移除该记录 秋日海报")).toBeVisible();
  });

  it("plays and downloads generated videos and distinguishes imported files", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, {
      createObjectURL: vi.fn().mockReturnValue("blob:movie"), revokeObjectURL: vi.fn(),
    }));
    const movie = new Blob(["movie"], { type: "video/mp4" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, blob: async () => movie }));
    const generated = makeImageWork({
      key: "video_task:sun", kind: "video", title: "日出", filename: "video.mp4", task_id: "sun",
      download_path: "/video-studio/tasks/sun/file", thumbnail_path: null, conversation_id: null, versions: [],
    });
    const imported = { ...generated, key: "library_video:2", title: "剪辑", origin: "library", task_id: null, download_path: "/library/sources/2/file" } satisfies WorkItem;
    const request = vi.fn(async (endpoint: string) => {
      const items = endpoint.includes("kind=video") ? [generated, imported] : [];
      return { items, total: items.length, has_more: false, counts: { image: 0, presentation: 0, video: 2, trash: 0 } };
    });
    const onOpenRecord = vi.fn();
    render(<WorksPage apiBase="/api" accessToken="tok" ready fetchJson={request as ReturnType<typeof createApiClient>} onOpenImages={vi.fn()} onOpenRecord={onOpenRecord} />);
    fireEvent.click(screen.getByRole("button", { name: /视频/ }));
    fireEvent.click(await screen.findByRole("button", { name: "打开 日出" }));
    const player = await screen.findByLabelText("日出", { selector: "video" });
    expect(player).toHaveAttribute("src", "blob:movie");
    expect(player).toHaveAttribute("controls");
    fireEvent.keyDown(player, { key: "ArrowRight" });
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(screen.getByRole("button", { name: "下载视频" }));
    expect(downloadBlob).toHaveBeenCalledWith(movie, "日出.mp4");
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "查看生成记录" }));
    expect(onOpenRecord).toHaveBeenCalledWith({ kind: "video", id: "sun", conversation_id: null });
    expect(screen.queryByText("我的文件导入")).not.toBeInTheDocument();
    expect(screen.getAllByText("视频 · 2.0 KB")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "打开 剪辑" }));
    expect(await screen.findByLabelText("剪辑", { selector: "video" })).toBeVisible();
    expect(fetch).toHaveBeenLastCalledWith("/api/library/sources/2/file", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "作品信息" }));
    expect(screen.getByText("资料库")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "关闭面板" }));
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    expect(screen.queryByRole("button", { name: "查看生成记录" })).not.toBeInTheDocument();
  });

  it("shows all works by default and filters the timeline by type, compares versions and flips PPT slides", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, {
      createObjectURL: vi.fn().mockReturnValue("blob:preview"),
      revokeObjectURL: vi.fn(),
    }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      blob: () => Promise.resolve(new Blob(["img-bytes"], { type: "image/png" })),
    }));

    const stackedImage = makeImageWork({
      key: "image_work:w2",
      origin: "archived",
      title: "迭代主视觉.png",
      projects: [{ id: "p1", name: "发布会视觉" }],
      versions: [
        {
          key: "image_asset:v1",
          asset_id: "v1",
          task_id: "t1",
          label: "v1 原图",
          prompt: "初始构图",
          model_name: "Imagen 4",
          requested_size: "3:4",
          width: 900,
          height: 1200,
          size_bytes: 1024,
          created_at: "2026-12-10T10:00:00Z",
          thumbnail_path: "/chat-assets/v1/thumbnail",
          file_path: "/chat-assets/v1/file",
        },
        {
          key: "image_work:w2",
          asset_id: "v2",
          task_id: "t2",
          label: "v2 编辑",
          prompt: "增强光影对比",
          model_name: "Qwen-Edit",
          requested_size: "3:4",
          width: 900,
          height: 1200,
          size_bytes: 2048,
          created_at: new Date().toISOString(),
          thumbnail_path: "/image-studio/works/w2/thumbnail",
          file_path: "/image-studio/works/w2/file",
        },
      ],
    });
    const ppt = makePresentationWork();

    const fetchJson = vi.fn(async (endpoint: string) => {
      if (endpoint.startsWith("/works?") && endpoint.includes("kind=presentation")) {
        return { items: [ppt], total: 1, has_more: false, counts: { image: 1, presentation: 1, trash: 0 } } satisfies WorksListResponse;
      }
      if (endpoint.startsWith("/works?")) {
        if (endpoint.includes("kind=video")) return { items: [], total: 0, has_more: false, counts: { image: 1, presentation: 1, video: 0, trash: 0 } };
        const items = endpoint.includes("kind=all") ? [stackedImage, ppt] : [stackedImage];
        return { items, total: items.length, has_more: false, counts: { image: 1, presentation: 1, trash: 0 } } satisfies WorksListResponse;
      }
      return { items: [] };
    });

    const onReusePrompt = vi.fn();
    const onEditTask = vi.fn();
    render(
      <WorksPage
        apiBase="/api"
        accessToken="tok"
        ready
        fetchJson={fetchJson as ReturnType<typeof createApiClient>}
        onOpenImages={vi.fn()}
        onReusePrompt={onReusePrompt}
        onEditTask={onEditTask}
      />,
    );

    const filterGroup = within(screen.getByRole("group", { name: "作品类型" }));
    expect(filterGroup.getAllByRole("button").map(button => button.textContent)).toEqual(["全部", "图片", "PPT", "视频"]);
    expect(filterGroup.getByRole("button", { name: "全部" })).toHaveAttribute("aria-pressed", "true");
    expect(await screen.findByText("图片 · 2 个版本 · 2.0 KB")).toBeVisible();
    expect(screen.getByText("PPT · 2 页 · 2.0 MB")).toBeVisible();
    expect(screen.queryByText(stackedImage.summary)).not.toBeInTheDocument();
    expect(screen.queryByText("发布会视觉")).not.toBeInTheDocument();
    expect(screen.queryByText("已归档")).not.toBeInTheDocument();
    fireEvent.click(filterGroup.getByRole("button", { name: /视频/ }));
    expect(await screen.findByRole("heading", { name: "还没有视频" })).toBeVisible();
    expect(screen.getByText("生成成功或导入到我的文件的视频会显示在这里。")).toBeVisible();
    fireEvent.click(filterGroup.getByRole("button", { name: /图片/ }));
    expect(await screen.findByText("图片 · 2 个版本 · 2.0 KB")).toBeVisible();
    expect(screen.queryByText(ppt.title)).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "今天" })).toBeVisible();

    // Open stacked image lightbox, test compare slider & version filmstrip & reuse prompt.
    fireEvent.click(screen.getByRole("button", { name: "打开 迭代主视觉.png" }));
    const dlg = screen.getByRole("dialog", { name: "作品详情" });
    fireEvent.click(within(dlg).getByRole("button", { name: "更多操作" }));
    fireEvent.click(within(dlg).getByRole("button", { name: "放大检视" }));
    expect(within(dlg).getByRole("button", { name: "放大 150%" })).toBeVisible();
    fireEvent.click(within(dlg).getByRole("button", { name: "更多操作" }));
    expect(within(dlg).getByRole("button", { name: "与原图对比" })).toBeEnabled();
    fireEvent.click(within(dlg).getByRole("button", { name: "与原图对比" }));
    expect(within(dlg).getByRole("slider", { name: "拖动对比修改前后" })).toBeVisible();

    fireEvent.click(within(dlg).getByRole("button", { name: "继续创作" }));
    fireEvent.click(within(dlg).getByRole("button", { name: "创作历史" }));
    fireEvent.click(within(dlg).getByRole("button", { name: "v1 原图" }));
    fireEvent.click(within(dlg).getByRole("button", { name: "提示词" }));
    expect(within(dlg).getByText("初始构图")).toBeVisible();
    fireEvent.click(within(dlg).getByRole("button", { name: "复用描述生图" }));
    expect(onReusePrompt).toHaveBeenCalledWith("初始构图");

    // Switch to Presentation tab and flip slides inside Lightbox.
    fireEvent.click(filterGroup.getByRole("button", { name: "PPT" }));
    expect(await screen.findByText("PPT · 2 页 · 2.0 MB")).toBeVisible();
    expect(screen.queryByText(stackedImage.title)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "打开 季度汇报.pptx" }));
    const pptDlg = screen.getByRole("dialog", { name: "作品详情" });
    expect(within(pptDlg).getByText("第 1 / 2 页")).toBeVisible();
    fireEvent.click(within(pptDlg).getByRole("button", { name: "下一页" }));
    expect(within(pptDlg).getByText("第 2 / 2 页")).toBeVisible();
  });

  it("supports inline rename, star toggle, multi-select batch zip/project, soft-delete undo, and trash restore", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, {
      createObjectURL: vi.fn().mockReturnValue("blob:preview"),
      revokeObjectURL: vi.fn(),
    }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      blob: () => Promise.resolve(new Blob(["zip-or-img"])),
    }));

    let work = makeImageWork();
    let trashed = false;
    const fetchJson = vi.fn(async (endpoint: string, init?: RequestInit) => {
      if (endpoint.startsWith("/works/item/") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        if (body.title) work = { ...work, title: body.title };
        if (body.starred !== undefined) work = { ...work, starred: body.starred };
        if (body.trashed !== undefined) trashed = body.trashed;
        return work;
      }
      if (endpoint === "/works/batch/trash" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        trashed = body.trashed;
        return { updated: [work.key] };
      }
      if (endpoint === "/projects") {
        return { items: [{ id: "p1", name: "Q4 发布", description: "", status: "active", created_at: "", updated_at: "", default_model_profile_id: null }] };
      }
      if (endpoint === "/projects/p1/items" && init?.method === "POST") {
        work = { ...work, projects: [{ id: "p1", name: "Q4 发布" }] };
        return { kind: "image", source_id: "task-1", title: work.title, conversation_id: 12 };
      }
      if (endpoint.startsWith("/works?")) {
        const wantTrashed = endpoint.includes("trashed=true");
        const list = trashed === wantTrashed ? [work] : [];
        return {
          items: list,
          total: list.length,
          has_more: false,
          counts: { image: trashed ? 0 : 1, presentation: 0, trash: trashed ? 1 : 0 },
        } satisfies WorksListResponse;
      }
      return { items: [] };
    });

    render(
      <WorksPage
        apiBase="/api"
        accessToken="tok"
        ready
        fetchJson={fetchJson as ReturnType<typeof createApiClient>}
        onOpenImages={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "打开 海报.png" }));
    const dlg = screen.getByRole("dialog", { name: "作品详情" });

    // Inline rename.
    fireEvent.click(within(dlg).getByRole("button", { name: "更多操作" }));
    fireEvent.click(within(dlg).getByRole("button", { name: "重命名" }));
    const input = within(dlg).getByRole("textbox", { name: "作品名称" });
    fireEvent.change(input, { target: { value: "新海报名称.png" } });
    fireEvent.submit(input.closest("form")!);
    expect(await within(dlg).findByRole("heading", { name: "新海报名称.png" })).toBeVisible();

    // Star toggle.
    fireEvent.click(within(dlg).getByRole("button", { name: "收藏" }));
    await waitFor(() => expect(within(dlg).getByRole("button", { name: "取消收藏" })).toHaveAttribute("aria-pressed", "true"));
    fireEvent.click(within(dlg).getByRole("button", { name: "关闭详情" }));

    // Multi-select batch project + ZIP + trash + undo.
    fireEvent.click(screen.getByRole("button", { name: "选择" }));
    const dock = screen.getByRole("region", { name: "批量操作" });
    fireEvent.click(within(dock).getByRole("button", { name: "全选" }));
    expect(within(dock).getByText("已选 1")).toBeVisible();

    fireEvent.click(within(dock).getByRole("button", { name: "打包下载 ZIP" }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), "tuantuan-works.zip"));

    fireEvent.click(within(dock).getByRole("button", { name: "加入项目" }));
    fireEvent.click(await within(dock).findByRole("menuitem", { name: "Q4 发布" }));
    await waitFor(() => expect(screen.getByText("已将 1 件作品加入项目「Q4 发布」")).toBeVisible());

    expect(dock).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "选择" }));
    fireEvent.click(screen.getByLabelText("选择 新海报名称.png"));
    fireEvent.click(screen.getByRole("button", { name: "移入回收站" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "打开 新海报名称.png" })).not.toBeInTheDocument());
    const undoBtn = await screen.findByRole("button", { name: "撤销" });
    fireEvent.click(undoBtn);
    await waitFor(() => expect(screen.getByRole("button", { name: "打开 新海报名称.png" })).toBeVisible());
  });

  it("supports Shift+Click range selection, Escape exit, outside-click popover close, and two-step trash purge", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, {
      createObjectURL: vi.fn().mockReturnValue("blob:preview"),
      revokeObjectURL: vi.fn(),
    }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      blob: () => Promise.resolve(new Blob(["img"])),
    }));

    const w1 = makeImageWork({ key: "image_asset:a1", title: "图一.png" });
    const w2 = makeImageWork({ key: "image_asset:a2", title: "图二.png" });
    const w3 = makeImageWork({ key: "image_asset:a3", title: "图三.png" });
    const trashedWork = makeImageWork({ key: "image_asset:t1", title: "废稿.png", trashed_at: "2026-12-16T08:00:00Z" });
    let liveList = [w1, w2, w3];
    let trashList = [trashedWork];

    const fetchJson = vi.fn(async (endpoint: string, init?: RequestInit) => {
      if (endpoint.startsWith("/works/item/") && init?.method === "DELETE") {
        trashList = [];
        return undefined;
      }
      if (endpoint === "/projects") {
        return { items: [{ id: "p1", name: "项目甲", description: "", status: "active", created_at: "", updated_at: "", default_model_profile_id: null }] };
      }
      if (endpoint.startsWith("/works?")) {
        const wantTrash = endpoint.includes("trashed=true");
        const list = wantTrash ? trashList : liveList;
        return {
          items: list,
          total: list.length,
          has_more: false,
          counts: { image: liveList.length, presentation: 0, trash: trashList.length },
        } satisfies WorksListResponse;
      }
      return { items: [] };
    });

    render(
      <WorksPage
        apiBase="/api"
        accessToken="tok"
        ready
        fetchJson={fetchJson as ReturnType<typeof createApiClient>}
        onOpenImages={vi.fn()}
      />,
    );

    await screen.findByRole("button", { name: "打开 图一.png" });
    expect(screen.getByRole("button", { name: "搜索作品" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "切换到网格" }));
    fireEvent.click(screen.getByRole("button", { name: "切换到列表" }));
    expect(screen.queryByLabelText("选择 图一.png")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "选择" }));
    expect(screen.getByLabelText("选择 图一.png")).toBeVisible();
    expect(screen.getByRole("button", { name: "完成" })).toBeVisible();

    // Shift+Click selects contiguous range a1..a3.
    fireEvent.click(screen.getByRole("button", { name: "打开 图一.png" }));
    fireEvent.click(screen.getByRole("button", { name: "打开 图三.png" }), { shiftKey: true });
    const dock = screen.getByRole("region", { name: "批量操作" });
    expect(within(dock).getByText("已选 3")).toBeVisible();

    // Outside pointerdown closes project popover; Escape exits select mode.
    fireEvent.click(within(dock).getByRole("button", { name: "加入项目" }));
    expect(await within(dock).findByRole("menu", { name: "批量加入项目" })).toBeVisible();
    fireEvent.pointerDown(document.body);
    expect(within(dock).queryByRole("menu", { name: "批量加入项目" })).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "批量操作" })).not.toBeInTheDocument();

    // Two-step permanent delete confirmation in Trash view.
    fireEvent.click(screen.getByRole("button", { name: "作品菜单" }));
    const tools = within(await screen.findByRole("dialog", { name: "我的作品" }));
    expect(tools.getByRole("button", { name: "刷新作品" })).toBeEnabled();
    expect(tools.getByRole("button", { name: /显示方式/ })).toBeVisible();
    expect(tools.getByRole("button", { name: /筛选与排序/ })).toBeVisible();
    expect(tools.getByRole("button", { name: "只看收藏" })).toBeVisible();
    fireEvent.click(tools.getByRole("button", { name: /回收站/ }));
    await screen.findByText("废稿.png");
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(fetchJson).not.toHaveBeenCalledWith(expect.stringContaining("/works/item/"), expect.objectContaining({ method: "DELETE" }));
    fireEvent.click(screen.getByRole("button", { name: "确认删除？" }));
    await waitFor(() => expect(screen.queryByText("废稿.png")).not.toBeInTheDocument());
  });

  it("keeps focus on compare slider on ArrowLeft/ArrowRight and toggles compare/star via c/f shortcuts", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, {
      createObjectURL: vi.fn().mockReturnValue("blob:preview"),
      revokeObjectURL: vi.fn(),
    }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      blob: () => Promise.resolve(new Blob(["img"])),
    }));

    let stacked = makeImageWork({
      key: "image_work:s1",
      title: "主图.png",
      versions: [
        {
          key: "image_asset:v1",
          asset_id: "v1",
          task_id: "t1",
          label: "v1 原图",
          prompt: "原图",
          model_name: "Imagen 4",
          requested_size: "1:1",
          width: 1000,
          height: 1000,
          size_bytes: 1000,
          created_at: "2026-12-10T00:00:00Z",
          thumbnail_path: "/chat-assets/v1/thumbnail",
          file_path: "/chat-assets/v1/file",
        },
        {
          key: "image_work:s1",
          asset_id: "v2",
          task_id: "t2",
          label: "v2 编辑",
          prompt: "精修",
          model_name: "Imagen 4",
          requested_size: "1:1",
          width: 1000,
          height: 1000,
          size_bytes: 1000,
          created_at: new Date().toISOString(),
          thumbnail_path: "/image-studio/works/s1/thumbnail",
          file_path: "/image-studio/works/s1/file",
        },
      ],
    });
    const second = makeImageWork({ key: "image_asset:other", title: "第二张.png" });

    const fetchJson = vi.fn(async (endpoint: string, init?: RequestInit) => {
      if (endpoint.startsWith("/works/item/") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        stacked = { ...stacked, ...body };
        return stacked;
      }
      if (endpoint.startsWith("/works?")) {
        return { items: [stacked, second], total: 2, has_more: false, counts: { image: 2, presentation: 0, trash: 0 } } satisfies WorksListResponse;
      }
      return { items: [] };
    });

    render(
      <WorksPage
        apiBase="/api"
        accessToken="tok"
        ready
        fetchJson={fetchJson as ReturnType<typeof createApiClient>}
        onOpenImages={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "打开 主图.png" }));
    const dlg = screen.getByRole("dialog", { name: "作品详情" });

    // Shortcut "c" activates compare mode; ArrowLeft on slider must not switch to next/prev work.
    fireEvent.keyDown(window, { key: "c" });
    const slider = within(dlg).getByRole("slider", { name: "拖动对比修改前后" });
    slider.focus();
    fireEvent.keyDown(slider, { key: "ArrowLeft" });
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(slider).toHaveFocus();
    expect(within(dlg).getByRole("heading", { name: "主图.png" })).toBeVisible();

    // Shortcut "f" toggles star.
    fireEvent.keyDown(dlg, { key: "f" });
    await waitFor(() => expect(within(dlg).getByRole("button", { name: "取消收藏" })).toHaveAttribute("aria-pressed", "true"));
  });

  it("supports right-click rename, cover pinning, version delete, and custom-name File handoff", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, {
      createObjectURL: vi.fn().mockReturnValue("blob:preview"),
      revokeObjectURL: vi.fn(),
    }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      blob: () => Promise.resolve(new Blob(["img"], { type: "image/png" })),
    }));

    let stacked = makeImageWork({
      key: "image_work:s1",
      title: "夜景主图",
      filename: "origin-raw.png",
      cover_key: "image_work:s1",
      versions: [
        {
          key: "image_asset:v1",
          asset_id: "v1",
          task_id: "t1",
          label: "v1 原图",
          prompt: "原图",
          model_name: "Imagen 4",
          requested_size: "1:1",
          width: 1000,
          height: 1000,
          size_bytes: 1000,
          created_at: "2026-12-10T00:00:00Z",
          thumbnail_path: "/chat-assets/v1/thumbnail",
          file_path: "/chat-assets/v1/file",
        },
        {
          key: "image_work:s1",
          asset_id: "v2",
          task_id: "t2",
          label: "v2 编辑",
          prompt: "精修",
          model_name: "Imagen 4",
          requested_size: "1:1",
          width: 1000,
          height: 1000,
          size_bytes: 1000,
          created_at: new Date().toISOString(),
          thumbnail_path: "/image-studio/works/s1/thumbnail",
          file_path: "/image-studio/works/s1/file",
        },
      ],
    });

    const onStartChatWithWork = vi.fn();
    const fetchJson = vi.fn(async (endpoint: string, init?: RequestInit) => {
      const path = decodeURIComponent(endpoint);
      if (path === "/works/item/image_work:s1/cover" && init?.method === "POST") {
        stacked = { ...stacked, cover_key: "image_asset:v1" };
        return stacked;
      }
      if (path === "/works/version/image_asset:v1" && init?.method === "DELETE") {
        stacked = { ...stacked, versions: [stacked.versions[1]] };
        return stacked;
      }
      if (endpoint.startsWith("/works?")) {
        return { items: [stacked], total: 1, has_more: false, counts: { image: 1, presentation: 0, trash: 0 } } satisfies WorksListResponse;
      }
      return { items: [] };
    });

    render(
      <WorksPage
        apiBase="/api"
        accessToken="tok"
        ready
        fetchJson={fetchJson as ReturnType<typeof createApiClient>}
        onOpenImages={vi.fn()}
        onStartChatWithWork={onStartChatWithWork}
      />,
    );

    const openBtn = await screen.findByRole("button", { name: "打开 夜景主图" });
    fireEvent.contextMenu(openBtn.closest("article")!);
    const menu = screen.getByRole("menu", { name: "作品操作菜单" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "重命名" }));

    const dlg = screen.getByRole("dialog", { name: "作品详情" });
    expect(within(dlg).getByRole("textbox")).toHaveValue("夜景主图");
    fireEvent.click(within(dlg).getByRole("button", { name: "取消" }));

    // 在创作历史中固定版本封面，与列表的预览取景独立。
    fireEvent.click(within(dlg).getByRole("button", { name: "继续创作" }));
    fireEvent.click(within(dlg).getByRole("button", { name: "创作历史" }));
    fireEvent.click(within(dlg).getByRole("button", { name: "v1 原图" }));
    fireEvent.click(within(dlg).getByRole("button", { name: "设为封面" }));
    await waitFor(() => expect(within(dlg).getByRole("button", { name: "当前封面" })).toBeDisabled());

    fireEvent.click(within(dlg).getByRole("button", { name: "删除此版本" }));
    fireEvent.click(within(dlg).getByRole("button", { name: "确认删除此版本？" }));
    await waitFor(() => expect(fetchJson).toHaveBeenCalledWith("/works/version/image_asset%3Av1", expect.objectContaining({ method: "DELETE" })));

    // Download uses custom renamed title + original extension, and "带入新对话" hands off a File.
    fireEvent.click(within(dlg).getByRole("button", { name: "关闭面板" }));
    expect(await within(dlg).findByRole("img", { name: "夜景主图" })).toBeInTheDocument();
    fireEvent.click(within(dlg).getByRole("button", { name: "更多操作" }));
    fireEvent.click(within(dlg).getByRole("button", { name: /下载原图/ }));
    expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), "夜景主图.png");

    fireEvent.click(within(dlg).getByRole("button", { name: "带入新对话" }));
    await waitFor(() => expect(onStartChatWithWork).toHaveBeenCalledTimes(1));
    const handedFile = onStartChatWithWork.mock.calls[0]?.[1];
    expect(handedFile).toBeInstanceOf(File);
    expect(handedFile?.name).toBe("夜景主图.png");
  });

  it("applies a PPT cover immediately without moving the current slide, exports PDF and guards fullscreen Escape", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, {
      createObjectURL: vi.fn().mockReturnValue("blob:slide"),
      revokeObjectURL: vi.fn(),
    }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      blob: () => Promise.resolve(new Blob(["%PDF-1.4"], { type: "application/pdf" })),
    }));

    const ppt = makePresentationWork();
    const fetchJson = vi.fn(async (endpoint: string) => {
      if (endpoint.startsWith("/works?") && endpoint.includes("kind=presentation")) {
        return { items: [ppt], total: 1, has_more: false, counts: { image: 0, presentation: 1, trash: 0 } } satisfies WorksListResponse;
      }
      return { items: [], total: 0, has_more: false, counts: { image: 0, presentation: 1, trash: 0 } } satisfies WorksListResponse;
    });

    render(
      <WorksPage
        apiBase="/api"
        accessToken="tok"
        ready
        fetchJson={fetchJson as ReturnType<typeof createApiClient>}
        onOpenImages={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "PPT" }));
    fireEvent.click(await screen.findByRole("button", { name: "打开 季度汇报.pptx" }));
    const dlg = screen.getByRole("dialog", { name: "作品详情" });

    fireEvent.click(within(dlg).getByRole("button", { name: "更多操作" }));
    fireEvent.click(within(dlg).getByRole("button", { name: "选择预览封面" }));
    const picker = screen.getByRole("dialog", { name: "选择预览封面" });
    fireEvent.click(within(picker).getByRole("button", { name: "第 2 页" }));
    expect(picker).not.toBeInTheDocument();
    expect(within(dlg).getByText("第 1 / 2 页")).toBeVisible();
    fireEvent.click(within(dlg).getByRole("button", { name: "更多操作" }));
    fireEvent.click(within(dlg).getByRole("button", { name: "选择预览封面" }));
    const reopened = within(screen.getByRole("dialog", { name: "选择预览封面" }));
    expect(reopened.getByRole("button", { name: "第 2 页" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(reopened.getByRole("button", { name: "第 1 页" }));

    fireEvent.click(within(dlg).getByRole("button", { name: "更多操作" }));
    fireEvent.click(within(dlg).getByRole("button", { name: /导出 PDF/ }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledWith(expect.any(Blob), "季度汇报.pdf"));

    fireEvent.click(within(dlg).getByRole("button", { name: "关闭面板" }));
    fireEvent.click(within(dlg).getByRole("button", { name: /全屏放映/ }));
    expect(dlg.querySelector(".work-lightbox-stage.is-fullscreen-slide")).toBeTruthy();

    // First Escape exits fullscreen slide mode without closing the lightbox dialog.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(dlg).toBeVisible();
    expect(dlg.querySelector(".work-lightbox-stage.is-fullscreen-slide")).toBeNull();
  });

  it("keeps light and dark theme tokens safe with zero undefined CSS variables", () => {
    const cwd = (globalThis as typeof globalThis & { process: { cwd(): string } }).process.cwd();
    const css = readFileSync(resolve(cwd, "src/features/product/WorksPage.css"), "utf8");
    expect(css).not.toContain("--shadow-lg");
    expect(css).not.toContain("--color-surface-hover");
    expect(css).toMatch(/:root\[data-theme="dark"\] \.studio\.works-upgraded\s*\{[^}]*--ink:[^}]*--dim:/);
    expect(css).toMatch(/\.final-work-filters\s*\{[^}]*color:\s*var\(--dim\)/);
    expect(css).toMatch(/\.final-work-filters button\[aria-pressed=true\][^{]*\{[^}]*color:\s*var\(--ink\)/);
    expect(css).toContain(':root[data-theme="dark"] .studio .works-confirm-danger');
    expect(css).toContain(':root[data-theme="dark"] .studio-dialog:has(.work-lightbox)');
    expect(css).toContain(':root[data-theme="dark"] .works-context-menu');
    expect(css).toMatch(/\.work-lightbox-stage\.is-fullscreen-slide[\s\S]*--color-surface:\s*#1d212b/);
  });
});

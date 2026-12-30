import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PageMemory } from "../../app/pageMemory";
import type { createApiClient } from "../../api/client";
import { downloadBlob } from "../chat/result-files";
import { VideoPage, WorksPage } from "./ProductPages";
import type { WorkItem, WorksListResponse } from "./worksApi";

vi.mock("../chat/result-files", () => ({ downloadBlob: vi.fn() }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function callbacks() {
  return { onOpenChat: vi.fn(), onOpenLibrary: vi.fn(), onOpenSettings: vi.fn() };
}

function emptyWorks(counts = { image: 0, presentation: 0, trash: 0 }): WorksListResponse {
  return { items: [], total: 0, has_more: false, counts };
}

describe("product pages", () => {
  it("renders the video workspace connected to real endpoints and navigates to settings or works", async () => {
    const fetchJson = vi.fn().mockImplementation(async (endpoint: string) => {
      if (endpoint === "/agent/model-connections") return { connections: [], profiles: [], default_profile_id: null };
      if (endpoint === "/agent/model-selection/preview") {
        return { purpose: "video", eligible: false, profile_id: null, connection_id: null, model_name: null, reason: "视频生成接口暂未接入" };
      }
      if (endpoint.startsWith("/video-studio/history")) return { items: [], has_more: false };
      return {};
    });
    const props = { ...callbacks(), onOpenWorks: vi.fn() };
    render(
      <VideoPage
        {...props}
        apiBase="/api"
        accessToken="session"
        ready
        fetchJson={fetchJson as ReturnType<typeof createApiClient>}
      />,
    );
    const workspace = screen.getByRole("region", { name: "视频创作工作台" });
    const header = workspace.querySelector("header");
    expect(header).toHaveTextContent("视频创作");
    expect(header).not.toHaveTextContent("团团");
    expect(header?.querySelector("img")).toBeNull();
    expect(screen.getByRole("heading", { name: "你想创作怎样的视频？", level: 1 })).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "尚未配置视频模型" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "生成视频" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "配置模型" }));
    fireEvent.click(screen.getByRole("button", { name: "我的作品" }));
    expect(props.onOpenSettings).toHaveBeenCalledTimes(1);
    expect(props.onOpenWorks).toHaveBeenCalledTimes(1);
  });

  it("opens and downloads an image work through the unified works endpoint", async () => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, {
      createObjectURL: vi.fn().mockReturnValue("blob:work"),
      revokeObjectURL: vi.fn(),
    }));
    const file = new Blob(["independent bytes"]);
    const fetchFile = vi.fn().mockResolvedValue({ ok: true, blob: () => Promise.resolve(file) });
    vi.stubGlobal("fetch", fetchFile);

    const imgWork: WorkItem = {
      key: "image_work:work1",
      kind: "image",
      origin: "archived",
      title: "海报.png",
      filename: "海报.png",
      summary: "建筑摄影",
      model_name: "Imagen 4",
      requested_size: "4:3",
      width: 1024,
      height: 768,
      size_bytes: 17,
      created_at: "2026-11-19T10:00:00Z",
      conversation_id: null,
      task_id: null,
      thumbnail_path: "/image-studio/works/work1/thumbnail",
      download_path: "/image-studio/works/work1/file",
      starred: false,
      trashed_at: null,
      project_ref: { kind: "image_work", source_id: "work1" },
      projects: [],
      versions: [{
        key: "image_work:work1",
        asset_id: "source",
        task_id: null,
        label: "v1 原图",
        prompt: "建筑摄影",
        model_name: "Imagen 4",
        requested_size: "4:3",
        width: 1024,
        height: 768,
        size_bytes: 17,
        created_at: "2026-11-19T10:00:00Z",
        thumbnail_path: "/image-studio/works/work1/thumbnail",
        file_path: "/image-studio/works/work1/file",
      }],
      slides: [],
    };
    const fetchJson = vi.fn().mockResolvedValue({ items: [imgWork], total: 1, has_more: false, counts: { image: 1, presentation: 0, trash: 0 } });
    render(<WorksPage apiBase="/api" accessToken="session" ready fetchJson={fetchJson as ReturnType<typeof createApiClient>} onOpenImages={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "打开 海报.png" }));
    const dlg = screen.getByRole("dialog", { name: "作品详情" });
    expect(within(dlg).queryByRole("region", { name: "作品信息" })).not.toBeInTheDocument();
    expect(within(dlg).queryByText("1024 × 768 像素")).not.toBeInTheDocument();
    fireEvent.click(within(dlg).getByRole("button", { name: "作品信息" }));
    expect(within(dlg).getByText("1024 × 768 像素")).toBeVisible();
    fireEvent.click(within(dlg).getByRole("button", { name: "关闭面板" }));
    fireEvent.click(within(dlg).getByRole("button", { name: "更多操作" }));
    const download = within(dlg).getByRole("button", { name: "下载原图" });
    await waitFor(() => expect(download).toBeEnabled());
    fireEvent.click(download);
    expect(fetchFile).toHaveBeenCalledWith("/api/image-studio/works/work1/file", expect.objectContaining({ headers: { Authorization: "Bearer session" } }));
    expect(downloadBlob).toHaveBeenCalledWith(file, "海报.png");
  });

  it("opens presentation records without slides via onOpenRecord and downloads pptx files", async () => {
    const file = new Blob(["archived copy"]);
    const fetchFile = vi.fn().mockResolvedValue({ ok: true, blob: () => Promise.resolve(file) });
    vi.stubGlobal("fetch", fetchFile);

    const archivedPpt: WorkItem = {
      key: "final_work:slides-work",
      kind: "presentation",
      origin: "archived",
      title: "路演.pptx",
      filename: "路演.pptx",
      summary: "",
      model_name: "",
      requested_size: "",
      width: null,
      height: null,
      size_bytes: 96,
      created_at: "2026-11-21T00:00:00Z",
      conversation_id: null,
      task_id: null,
      thumbnail_path: null,
      download_path: "/works/final/slides-work/file",
      starred: false,
      trashed_at: null,
      project_ref: { kind: "final_work", source_id: "slides-work" },
      projects: [],
      versions: [],
      slides: [],
    };
    const recordPpt: WorkItem = {
      key: "presentation:job1",
      kind: "presentation",
      origin: "record",
      title: "月报",
      filename: "月报.pptx",
      summary: "月度汇报",
      model_name: "",
      requested_size: "",
      width: null,
      height: null,
      size_bytes: null,
      created_at: "2026-11-24T00:00:00Z",
      conversation_id: 9,
      task_id: null,
      thumbnail_path: null,
      download_path: null,
      starred: false,
      trashed_at: null,
      project_ref: { kind: "presentation", source_id: "job1" },
      projects: [],
      versions: [],
      slides: [],
    };

    const fetchJson = vi.fn().mockImplementation((endpoint: string) => Promise.resolve(
      endpoint.includes("kind=presentation")
        ? { items: [recordPpt, archivedPpt], total: 2, has_more: false, counts: { image: 0, presentation: 2, trash: 0 } }
        : emptyWorks({ image: 0, presentation: 2, trash: 0 }),
    ));
    const onOpenRecord = vi.fn();
    render(<WorksPage apiBase="/api" accessToken="session" ready fetchJson={fetchJson as ReturnType<typeof createApiClient>} onOpenImages={vi.fn()} onOpenRecord={onOpenRecord} />);

    fireEvent.click(screen.getByRole("button", { name: "PPT" }));
    expect(await screen.findByRole("button", { name: "打开 路演.pptx" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "打开 月报" }));
    expect(onOpenRecord).toHaveBeenCalledWith({ kind: "presentation", id: "job1", conversation_id: 9 });

    fireEvent.click(screen.getByRole("button", { name: "打开 路演.pptx" }));
    const dlg = within(screen.getByRole("dialog", { name: "作品详情" }));
    fireEvent.click(dlg.getByRole("button", { name: "更多操作" }));
    fireEvent.click(dlg.getByRole("button", { name: "下载 PPTX" }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledWith(file, "路演.pptx"));
    expect(fetchFile).toHaveBeenCalledExactlyOnceWith("/api/works/final/slides-work/file", expect.objectContaining({ headers: { Authorization: "Bearer session" } }));
  });
});

it("restores the recent gallery, revalidates expired entries and isolates sessions", async () => {
  const memory = new Map<string, unknown>();
  const clock = vi.spyOn(Date, "now").mockReturnValue(100_000);
  const fetchJson = vi.fn().mockImplementation((endpoint: string) => {
    if (endpoint.startsWith("/works/item/")) return Promise.reject(new Error("missing"));
    return Promise.resolve(emptyWorks());
  });

  function visit(store: Map<string, unknown>, linkedWork?: string) {
    return render(
      <PageMemory.Provider value={store}>
        <WorksPage ready apiBase="/api" accessToken="" fetchJson={fetchJson as ReturnType<typeof createApiClient>} onOpenImages={vi.fn()} linkedWork={linkedWork} />
      </PageMemory.Provider>,
    );
  }

  const first = visit(memory);
  await waitFor(() => expect(memory.has("works.snapshot.v3")).toBe(true));
  expect(fetchJson).toHaveBeenCalledTimes(1);
  first.unmount();

  const back = visit(memory);
  expect(fetchJson).toHaveBeenCalledTimes(1);
  back.unmount();

  clock.mockReturnValue(116_000);
  const expired = visit(memory);
  await waitFor(() => expect(fetchJson).toHaveBeenCalledTimes(2));
  expired.unmount();

  const link = visit(memory, "final_work:123");
  await screen.findByText("关联的作品已不存在。");
  link.unmount();

  const newPage = visit(new Map());
  expect(within(newPage.getByRole("group", { name: "作品类型" })).getByRole("button", { name: "全部" })).toHaveAttribute("aria-pressed", "true");
  await waitFor(() => expect(fetchJson).toHaveBeenLastCalledWith(expect.stringContaining("kind=all"), expect.anything()));
});

it("does not cache a failed response and supports an explicit retry", async () => {
  const memory = new Map<string, unknown>();
  const fetchJson = vi.fn().mockRejectedValueOnce(new Error("temporary")).mockResolvedValue(emptyWorks());
  render(
    <PageMemory.Provider value={memory}>
      <WorksPage ready apiBase="/api" accessToken="" fetchJson={fetchJson as ReturnType<typeof createApiClient>} onOpenImages={vi.fn()} />
    </PageMemory.Provider>,
  );
  await screen.findByRole("alert");
  expect(memory.has("works.snapshot.v3")).toBe(false);
  fireEvent.click(screen.getByText("重新加载"));
  await waitFor(() => expect(memory.has("works.snapshot.v3")).toBe(true));
  expect(fetchJson).toHaveBeenCalledTimes(2);
});

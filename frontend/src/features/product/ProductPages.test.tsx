import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PageMemory } from "../../app/pageMemory";
import { VideoPage, WorksPage } from "./ProductPages";

import type { createApiClient } from "../../api/client";
import { downloadBlob } from "../chat/result-files";
import * as imageApi from "./imageStudioApi";
vi.mock("../chat/result-files",()=>({downloadBlob:vi.fn()}));
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.unstubAllGlobals();});

function callbacks() {
  return { onOpenChat: vi.fn(), onOpenLibrary: vi.fn(), onOpenSettings: vi.fn() };
}

describe("product pages", () => {
  it("renders the video workspace and submits the first shot", async () => {
    const fetchJson = vi.fn().mockImplementation((path: string) => Promise.resolve(path === "/video-studio/options"
      ? { provider_configured: true, models: [], modes: ["text-to-video", "image-to-video"], durations: [5], resolutions: ["1280x720"] }
      : { items: [] }));
    render(<VideoPage {...callbacks()} apiBase="/api" accessToken="token" fetchJson={fetchJson as ReturnType<typeof createApiClient>} ready />);
    expect(await screen.findByRole("heading", { name: "视频生成工作台" })).toBeVisible();
    fireEvent.change(screen.getByLabelText("描述画面"), { target: { value: "海边的狗迎风奔跑" } });
    expect(screen.getByRole("button", { name: "生成视频" })).toBeEnabled();
  });

  it("opens and downloads an archived image work", async () => {
    vi.stubGlobal("URL",Object.assign(class extends URL{},{createObjectURL:vi.fn().mockReturnValue("blob:work"),revokeObjectURL:vi.fn()}));
    const file=new Blob(["independent bytes"]);const api={works:vi.fn().mockResolvedValue({items:[{id:"work1",created_at:"2026-11-19",asset:{id:"source",original_filename:"定稿.png"}}]}),workFile:vi.fn().mockResolvedValue(file),workThumbnail:vi.fn().mockResolvedValue(new Blob())};
    vi.spyOn(imageApi,"createImageStudioApi").mockReturnValue(api as unknown as imageApi.ImageStudioApi);
    render(<WorksPage apiBase="/api" accessToken="" ready fetchJson={vi.fn().mockResolvedValue({items:[]}) as ReturnType<typeof createApiClient>} onOpenImages={vi.fn()}/>);
    fireEvent.click(await screen.findByRole("button",{name:"打开 定稿.png"}));const dlg=screen.getByRole("dialog",{name:"作品详情"});
    await waitFor(()=>expect(within(dlg).getByText("下载原图")).toBeEnabled());fireEvent.click(within(dlg).getByText("下载原图"));expect(api.workFile).toHaveBeenCalledWith("work1",expect.any(AbortSignal));expect(downloadBlob).toHaveBeenCalledWith(file,"定稿.png");
  });

  it("lists generated images and finished presentations without archiving", async () => {
    vi.stubGlobal("URL",Object.assign(class extends URL{},{createObjectURL:vi.fn().mockReturnValue("blob:gen"),revokeObjectURL:vi.fn()}));
    const original=new Blob(["generated"]);
    const api={works:vi.fn().mockResolvedValue({items:[{id:"work1",created_at:"2026-11-19",asset:{id:"archived-asset",original_filename:"定稿.png"}}]}),workFile:vi.fn(),workThumbnail:vi.fn().mockResolvedValue(new Blob()),
      history:vi.fn().mockResolvedValue({items:[{id:"task1",created_at:"2026-11-22",assets:[{id:"archived-asset",kind:"image",original_filename:"定稿.png"},{id:"gen-asset",kind:"image",original_filename:"海报.png",width:1024,height:768}]}],has_more:false}),
      thumbnail:vi.fn().mockResolvedValue(new Blob()),assetFile:vi.fn().mockResolvedValue(original)};
    vi.spyOn(imageApi,"createImageStudioApi").mockReturnValue(api as unknown as imageApi.ImageStudioApi);
    const fetchJson=vi.fn().mockImplementation((endpoint:string)=>Promise.resolve(
      endpoint.startsWith("/creation-records")?{items:[{kind:"presentation",id:"job1",title:"路演",updated_at:"2026-11-24",conversation_id:9,status:"succeeded"},{kind:"presentation",id:"job2",title:"草稿",updated_at:"2026-11-24",conversation_id:9,status:"running"}],has_more:false}:{items:[]}));
    const onOpenRecord=vi.fn();
    render(<WorksPage apiBase="/api" accessToken="" ready fetchJson={fetchJson as ReturnType<typeof createApiClient>} onOpenImages={vi.fn()} onOpenRecord={onOpenRecord}/>);
    const filters = within(screen.getByRole("group", { name: "作品类型" }));
    expect(filters.getAllByRole("button").map(button => button.textContent)).toEqual(["图片", "演示文稿", "视频"]);
    expect(filters.getByRole("button", { name: "图片" })).toHaveAttribute("aria-pressed", "true");
    expect(await screen.findByRole("button", { name: "打开 海报.png" })).toBeVisible();
    expect(screen.queryByText("海报.png")).not.toBeInTheDocument();
    expect(await screen.findAllByRole("button", { name: "打开 定稿.png" })).toHaveLength(1);
    expect(api.history).toHaveBeenCalledWith(expect.objectContaining({status:"done"}));
    fireEvent.click(filters.getByRole("button", { name: "演示文稿" }));
    fireEvent.click(await screen.findByRole("button",{name:"打开 路演"}));
    expect(screen.queryByText("草稿")).not.toBeInTheDocument();
    expect(onOpenRecord).toHaveBeenCalledWith({kind:"presentation",id:"job1",conversation_id:9});
    fireEvent.click(filters.getByRole("button", { name: "图片" }));
    fireEvent.click(screen.getByRole("button",{name:"打开 海报.png"}));
    const dlg=screen.getByRole("dialog",{name:"作品详情"});
    expect(within(dlg).getByRole("heading", { name: "海报.png" })).toBeVisible();
    expect(within(dlg).getByText("1024 × 768 像素")).toBeVisible();
    expect(within(dlg).getByText("生成时间").nextElementSibling?.querySelector("time")).toHaveAttribute("datetime", "2026-11-22");
    await waitFor(()=>expect(within(dlg).getByText("下载原图")).toBeEnabled());
    expect(within(dlg).getByText(`${original.size} 字节`)).toBeVisible();
    fireEvent.click(within(dlg).getByText("下载原图"));
    expect(api.assetFile).toHaveBeenCalledWith("gen-asset",expect.any(AbortSignal));expect(downloadBlob).toHaveBeenCalledWith(original,"海报.png");
  });

  it("filters finalized presentation files and downloads from the works endpoint", async () => {
    const file = new Blob(["archived copy"]);
    const fetchFile = vi.fn().mockResolvedValue({ ok: true, blob: () => Promise.resolve(file) });
    vi.stubGlobal("fetch", fetchFile);
    const fetchJson = vi.fn().mockImplementation((endpoint: string) => Promise.resolve({ items: endpoint === "/works/final" ? [
      { id: "slides-work", kind: "presentation", filename: "路演.pptx", created_at: "2026-11-21", size: 96 },
    ] : [] }));
    render(<WorksPage apiBase="/api" accessToken="session" ready fetchJson={fetchJson as ReturnType<typeof createApiClient>} onOpenImages={vi.fn()}/>);
    fireEvent.click(screen.getByRole("button", { name: "演示文稿" }));
    expect(await screen.findByText("路演.pptx")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "打开 路演.pptx" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "作品详情" })).getByRole("button", { name: "下载定稿" }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledWith(file, "路演.pptx"));
    expect(fetchFile).toHaveBeenCalledExactlyOnceWith("/api/works/final/slides-work/file", expect.objectContaining({ headers: { Authorization: "Bearer session" } }));
  });
});

it("restores the recent gallery, revalidates expired entries and isolates sessions", async () => {
  const memory = new Map<string, unknown>();
  const clock = vi.spyOn(Date, "now").mockReturnValue(100_000);
  const fetchJson = vi.fn().mockResolvedValue({ items: [] });
  function visit(store: Map<string, unknown>, linkedWork?: string) {
    return render(<PageMemory.Provider value={store}>
      <WorksPage ready apiBase="/api" accessToken="" fetchJson={fetchJson} onOpenImages={vi.fn()} linkedWork={linkedWork} />
    </PageMemory.Provider>);
  }
  const first = visit(memory);
  await waitFor(() => expect(memory.has("works.snapshot")).toBe(true));
  expect(fetchJson).toHaveBeenCalledTimes(5);
  fireEvent.click(screen.getByRole("button", { name: "演示文稿" }));
  first.unmount();
  const back = visit(memory);
  expect(screen.getByRole("button", { name: "演示文稿" })).toHaveAttribute("aria-pressed", "true");
  expect(fetchJson).toHaveBeenCalledTimes(5);
  back.unmount();
  clock.mockReturnValue(116_000);
  const expired = visit(memory);
  await waitFor(() => expect(screen.getByLabelText("刷新作品")).toBeEnabled());
  expect(fetchJson).toHaveBeenCalledTimes(10);
  expired.unmount();
  const link = visit(memory, "final_work:123");
  await screen.findByText("关联的作品已不存在。");
  expect(fetchJson).toHaveBeenCalledTimes(15);
  link.unmount();
  visit(new Map());
  expect(screen.getByRole("button", { name: "图片" })).toHaveAttribute("aria-pressed", "true");
  await waitFor(() => expect(fetchJson).toHaveBeenCalledTimes(20));
});

it("does not cache a partial response and supports an explicit retry", async () => {
  const memory = new Map<string, unknown>();
  const fetchJson = vi.fn().mockRejectedValueOnce(new Error("temporary")).mockResolvedValue({ items: [] });
  render(<PageMemory.Provider value={memory}>
    <WorksPage ready apiBase="/api" accessToken="" fetchJson={fetchJson} onOpenImages={vi.fn()} />
  </PageMemory.Provider>);
  await screen.findByRole("alert");
  expect(memory.has("works.snapshot")).toBe(false);
  fireEvent.click(screen.getByText("重新加载"));
  await waitFor(() => expect(memory.has("works.snapshot")).toBe(true));
  expect(fetchJson).toHaveBeenCalledTimes(10);
});

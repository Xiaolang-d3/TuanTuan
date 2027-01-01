import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { VideoResults15 } from "./VideoResults15";
import { createVideoStudioApi, type VideoStudioApi, type VideoTask } from "./videoStudioApi";
import * as files from "../chat/result-files";

const accountKey = "results";
const key = `tuantuan.video.a15.works.${accountKey}`;
const tasks: VideoTask[] = Array.from({ length: 30 }, (_, i) => ({
  id: `t${i + 1}`, prompt: `镜头${i + 1}`, mode: "text_to_video", status: "done", progress: 100,
  elapsedSec: 20, createdAt: "2026-12-15T08:00:00Z", durationSec: 5, aspectRatio: "16:9",
  resolution: "1080p", withAudio: false, modelId: "m", modelName: "测试模型", serviceName: "服务",
}));

function setup() {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:video", revokeObjectURL: vi.fn() }));
  const server = tasks.map(task => ({ ...task }));
  const real = createVideoStudioApi("", "", vi.fn());
  const api = {
    ...real,
    videoStream: { ...real.videoStream, load: vi.fn().mockResolvedValue(new Blob()) },
    // 模拟服务端：按描述或作品名称检索，按收藏筛选。
    history: vi.fn<VideoStudioApi["history"]>(async ({ offset = 0, limit = 24, q, starred } = {}) => {
      const results = server.filter(task => (!q || `${task.title ?? ""} ${task.prompt}`.includes(q)) && (!starred || task.starred));
      return { items: results.slice(offset, offset + limit), has_more: offset + limit < results.length, serviceReady: true };
    }),
    thumbnail: vi.fn().mockResolvedValue(new Blob()), videoFile: vi.fn().mockResolvedValue(new Blob()),
    archive: vi.fn().mockResolvedValue({ id: "work" }),
    updateWork: vi.fn<VideoStudioApi["updateWork"]>().mockResolvedValue({}),
    remove: vi.fn<VideoStudioApi["remove"]>().mockResolvedValue(undefined),
  };
  return { accountKey, api, server, tasks: tasks.slice(0, 24), versionIds: ["t1", "t2"], historyOpen: false,
    draft: null, onCloseHistory: vi.fn(), onOpenStudio: vi.fn(), onEditDraft: vi.fn(), onReuse: vi.fn(),
    onContinue: vi.fn(), onCancel: vi.fn(), onRetry: vi.fn(), onProfessional: vi.fn(), onArchive: vi.fn(), onOpenWorks: vi.fn(),
    onTaskChange: vi.fn() };
}

afterEach(() => {
  cleanup();
  localStorage.removeItem(key);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("按受理顺序标识版本，另一版生成期间也能修改失败版", async () => {
  const props = setup();
  const failed: VideoTask = { ...tasks[0], status: "failed", prompt: "晨雾\n第二行" };
  const view = render(<VideoResults15 {...props} tasks={[{ ...tasks[1], status: "running" }, failed]} />);
  expect(screen.getByText(/V1 · 晨雾/)).toBeVisible();
  expect(screen.getByText(/服务商可能继续生成并计费/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "复用参数" }));
  expect(props.onReuse).toHaveBeenCalledWith(failed, expect.any(Function));
  expect(props.onRetry).not.toHaveBeenCalled();
  view.rerender(<VideoResults15 {...props} tasks={[tasks[1], failed]} />);
  expect(await screen.findByLabelText("放大预览 V2")).toBeVisible();
});

it("仅在服务商确认后显示已取消生成", () => {
  const props = setup();
  render(<VideoResults15 {...props} tasks={[{ ...tasks[0], status: "cancelled" }, { ...tasks[1], status: "cancelled", providerCancelled: true }]} />);
  expect(screen.getByText(/已停止跟踪/)).toBeVisible();
  expect(screen.getByText(/已取消生成/)).toBeVisible();
  expect(screen.getByText(/核对服务商记录/)).toHaveTextContent("t1");
});

it("待确认时仅可查询有上游编号的任务", () => {
  const props = setup();
  const pending: VideoTask = { ...tasks[0], status: "uncertain", canQuery: true };
  render(<VideoResults15 {...props} tasks={[pending, { ...pending, id: "t2", canQuery: false }]} />);
  fireEvent.click(screen.getByRole("button", { name: "查询任务状态" }));
  expect(props.onRetry).toHaveBeenCalledWith(pending);
  expect(screen.getByText(/核对服务商记录/)).toBeVisible();
});

it("内置型号显示展示名，不显示网关型号名", async () => {
  const props = setup();
  const kling: VideoTask = { ...tasks[0], modelName: "kling-3.0-time", modelDisplayName: "可灵 3.0" };
  render(<VideoResults15 {...props} tasks={[kling]} versionIds={[]} historyOpen />);
  const drawer = within(await screen.findByRole("dialog", { name: "生成记录" }));
  expect(await drawer.findByText("可灵 3.0 · 16:9 · 5 秒 · 1080p")).toBeVisible();
  expect(screen.queryByText(/kling-3\.0-time/)).toBeNull();
});

it("按服务端作品名称找回第 25 条，取消回填后保留详情、列表位置和焦点", async () => {
  const props = setup();
  Object.assign(props.server[24], { title: "旧片", starred: true });
  render(<VideoResults15 {...props} historyOpen />);
  const drawer = await screen.findByRole("dialog");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "旧片" } });
  await waitFor(() => expect(props.api.history).toHaveBeenCalledWith(expect.objectContaining({ q: "旧片" })));
  const item = await screen.findByRole("button", { name: /旧片/ });
  fireEvent.scroll(drawer, { target: { scrollTop: 170 } });
  fireEvent.click(item);
  fireEvent.click(within(drawer).getByRole("button", { name: "复用参数" }));
  expect(props.onReuse).toHaveBeenCalledWith(props.server[24], expect.any(Function));
  expect(props.onCloseHistory).not.toHaveBeenCalled();
  expect(within(drawer).getByText("镜头25")).toBeVisible();
  fireEvent.click(within(drawer).getByLabelText("关闭"));
  expect(screen.getByRole("searchbox")).toHaveValue("旧片");
  expect(screen.getByRole("button", { name: /旧片/ })).toHaveFocus();
  expect(drawer.scrollTop).toBe(170);
});

it("收藏写入服务端并按服务端筛选，失败时保留原状态并提示", async () => {
  const props = setup();
  props.server[29].starred = true;
  render(<VideoResults15 {...props} historyOpen />);
  const drawer = within(await screen.findByRole("dialog"));
  fireEvent.click(await drawer.findByRole("button", { name: "收藏 V1" }));
  await waitFor(() => expect(props.api.updateWork).toHaveBeenCalledWith("t1", { starred: true }));
  expect(props.onTaskChange).toHaveBeenCalledWith(expect.objectContaining({ id: "t1", starred: true }));

  props.api.updateWork.mockRejectedValueOnce(new Error("网络断开"));
  fireEvent.click(drawer.getByRole("button", { name: "收藏 V2" }));
  expect(await drawer.findByRole("alert")).toHaveTextContent("未能保存：网络断开");
  expect(props.onTaskChange).toHaveBeenCalledTimes(1);

  fireEvent.click(drawer.getByRole("button", { name: "已收藏" }));
  await waitFor(() => expect(props.api.history).toHaveBeenLastCalledWith(expect.objectContaining({ starred: true })));
  expect(await drawer.findByText("镜头30")).toBeVisible();
  expect(localStorage.getItem(key)).toBeNull();
});

it("重命名写入服务端，名称不能为空；隐藏只在本机生效且可撤销", async () => {
  const props = setup();
  localStorage.setItem(key, JSON.stringify({ works: { t2: { name: "本机旧名", star: true, hidden: true } } }));
  render(<VideoResults15 {...props} historyOpen />);
  const drawer = within(await screen.findByRole("dialog"));
  expect(await drawer.findByText("镜头1")).toBeVisible();
  expect(drawer.queryByText("镜头2")).toBeNull();
  expect(drawer.queryByText("本机旧名")).toBeNull();

  fireEvent.click(drawer.getByRole("button", { name: "重命名 V1" }));
  const name = screen.getByLabelText("作品名称");
  fireEvent.change(name, { target: { value: "  " } });
  fireEvent.submit(name.closest("form")!);
  expect(screen.getByRole("alert")).toHaveTextContent("名称不能为空");
  expect(props.api.updateWork).not.toHaveBeenCalled();
  fireEvent.change(name, { target: { value: "清晨海岸" } });
  fireEvent.submit(name.closest("form")!);
  await waitFor(() => expect(props.api.updateWork).toHaveBeenCalledWith("t1", { title: "清晨海岸" }));
  expect(props.onTaskChange).toHaveBeenCalledWith(expect.objectContaining({ id: "t1", title: "清晨海岸" }));

  const panel = within(await screen.findByRole("dialog"));
  // t2 已隐藏，t3 排在列表第二位。
  fireEvent.click(panel.getByRole("button", { name: "隐藏 第 2 条" }));
  expect(panel.queryByText("镜头3")).toBeNull();
  expect(JSON.parse(localStorage.getItem(key)!).works).toEqual({ t2: { hidden: true }, t3: { hidden: true } });
  fireEvent.click(panel.getByRole("button", { name: "撤销" }));
  expect(await panel.findByText("镜头3")).toBeVisible();
  expect(props.api.remove).not.toHaveBeenCalled();
});

it("分页加载且用服务端搜索历史描述，确认续拍后再关闭", async () => {
  const props = setup();
  render(<VideoResults15 {...props} historyOpen />);
  // 每页渲染 24 张卡片，jsdom 中按角色查询一次需数百毫秒，CI 负载下会超过默认 1 秒等待。
  const slowList = { timeout: 5000 };
  fireEvent.click(await screen.findByRole("button", { name: "加载更多" }, slowList));
  expect(await screen.findByText("镜头30", {}, slowList)).toBeVisible();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "镜头25" } });
  await waitFor(() => expect(props.api.history).toHaveBeenCalledWith(expect.objectContaining({ q: "镜头25" })));
  fireEvent.click(screen.getByText("镜头25"));
  fireEvent.click(within(screen.getByRole("dialog")).getByText("续拍"));
  expect(props.onCloseHistory).not.toHaveBeenCalled();
  act(() => props.onContinue.mock.calls[0][1]());
  expect(props.onCloseHistory).toHaveBeenCalledOnce();
});

it("历史查询失败可恢复且不提前显示空结果", async () => {
  const props = setup();
  props.api.history.mockRejectedValueOnce(new Error("断网"));
  render(<VideoResults15 {...props} historyOpen tasks={[]} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("生成记录未加载完整");
  expect(screen.queryByText("还没有生成记录")).toBeNull();
  fireEvent.click(screen.getByText("重新加载"));
  expect(await screen.findByText("镜头1")).toBeVisible();
});

it("第三版完成不会切换正在审片的两版", async () => {
  const props = { ...setup(), versionIds: ["t1", "t2", "t3"], comparisonIds: ["t1", "t2"] };
  const view = render(<VideoResults15 {...props} tasks={[tasks[0], tasks[1], { ...tasks[2], status: "running" }]} />);
  fireEvent.click(screen.getByText("同步审片"));
  const review = within(await screen.findByRole("dialog"));
  expect(await review.findByLabelText("V1")).toBeVisible();
  view.rerender(<VideoResults15 {...props} />);
  expect(review.getByLabelText("V1")).toBeVisible();
  expect(review.getByLabelText("V2")).toBeVisible();
});

it("混合参考仅比较数量，双路同步播放与逐帧定位", async () => {
  const props = setup();
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  render(<VideoResults15 {...props} comparisonIds={props.versionIds} tasks={props.versionIds.map(id => ({
    ...tasks[0], id, omniMedia: { images: 1, videos: 0, audio: 0 },
  }))} />);
  fireEvent.click(screen.getByText("查看差异"));
  expect(screen.getByText(/已记录参数一致，混合素材仅能比较数量/)).toBeVisible();
  fireEvent.click(screen.getByLabelText("关闭"));
  fireEvent.click(screen.getByText("同步审片"));
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(dialog.querySelectorAll("video")).toHaveLength(2));
  act(() => {
    dialog.querySelectorAll("video").forEach((video, index) => {
      Object.defineProperty(video, "duration", { value: 4 - index });
      fireEvent.loadedMetadata(video);
    });
  });
  expect(screen.getByRole("slider", { name: "同步进度" })).toHaveAttribute("max", "3");
  fireEvent.click(screen.getByText("同步播放"));
  expect(play).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByText("下一帧"));
  dialog.querySelectorAll("video").forEach(video => expect(video.currentTime).toBeCloseTo(1 / 24));
  fireEvent.click(screen.getByText("上一帧"));
  dialog.querySelectorAll("video").forEach(video => expect(video.currentTime).toBe(0));
});

it("单片点击封面直接播放，查看详情不自动播放", async () => {
  const props = setup();
  render(<VideoResults15 {...props} versionIds={["t1"]} />);
  expect(props.api.videoStream.load).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText("放大预览 V1"));
  expect(await screen.findByLabelText("镜头1")).toHaveAttribute("autoplay");
  fireEvent.click(screen.getByLabelText("关闭"));
  fireEvent.click(screen.getByText("详情"));
  expect(await screen.findByLabelText("镜头1")).not.toHaveAttribute("autoplay");
});

it("详情下载复用播放文件，归档成功后进入我的作品", async () => {
  const props = setup();
  const save = vi.spyOn(files, "downloadBlob").mockImplementation(() => {});
  render(<VideoResults15 {...props} />);
  fireEvent.click(screen.getByLabelText("放大预览 V2"));
  fireEvent.click(await screen.findByText("下载 MP4"));
  expect(save).toHaveBeenCalledWith(expect.any(Blob), "t2.mp4");
  fireEvent.click(screen.getByText("归档到我的作品"));
  fireEvent.click(await screen.findByText("查看作品"));
  expect(props.onArchive).toHaveBeenCalledWith("t2");
  expect(props.onOpenWorks).toHaveBeenCalledOnce();
});

it("详情视频按 Range 边下边播，不预先下载整段文件，下载时才读取", async () => {
  const worker = { scriptURL: `${location.origin}/works-video.js` };
  const service = Object.assign(new EventTarget(), { controller: worker });
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { serviceWorker: service }));
  const fetchFile = vi.fn(async () => new Response("abc", { status: 206, headers: { "Content-Range": "bytes 0-2/30" } }));
  vi.stubGlobal("fetch", fetchFile);
  const props = setup();
  const save = vi.spyOn(files, "downloadBlob").mockImplementation(() => {});
  render(<VideoResults15 {...props} versionIds={["t1"]} />);
  fireEvent.click(screen.getByLabelText("放大预览 V1"));
  const player = await screen.findByLabelText("镜头1", { selector: "video" });
  const path = player.getAttribute("src")!;
  expect(path).toMatch(/^\/works-video\/[\da-f-]+$/);
  expect(player).toHaveAttribute("preload", "metadata");
  const port = { postMessage: vi.fn() };
  service.dispatchEvent(Object.assign(new Event("message"), {
    source: worker, ports: [port], data: { type: "works-range", path, range: "bytes=0-2" },
  }));
  expect(fetchFile).toHaveBeenCalledWith("/video-studio/tasks/t1/file", expect.objectContaining({ headers: { Range: "bytes=0-2" } }));
  await waitFor(() => expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ status: 206 }), expect.any(Array)));
  expect(props.api.videoStream.load).not.toHaveBeenCalled();
  expect(props.api.videoFile).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("下载 MP4"));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.any(Blob), "t1.mp4"));
  expect(props.api.videoFile).toHaveBeenCalledWith("t1");
});

it("进度未知时显示耗时，收到进度后更新进度条", () => {
  const props = setup();
  const task = { ...tasks[0], status: "running" as const, progress: 0 };
  const view = render(<VideoResults15 {...props} tasks={[task]} />);
  expect(screen.getByRole("progressbar")).not.toHaveAttribute("value");
  expect(screen.getByText(/已耗时 00:20/)).toBeVisible();
  view.rerender(<VideoResults15 {...props} tasks={[{ ...task, progress: 32 }]} />);
  expect(screen.getByRole("progressbar")).toHaveAttribute("value", "32");
});

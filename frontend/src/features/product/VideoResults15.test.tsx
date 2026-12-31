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
  const api = {
    ...createVideoStudioApi("", "", vi.fn()),
    history: vi.fn<VideoStudioApi["history"]>(async ({ offset = 0, limit = 24, q } = {}) => {
      const results = tasks.filter(task => !q || task.prompt.includes(q));
      return { items: results.slice(offset, offset + limit), has_more: offset + limit < results.length, serviceReady: true };
    }),
    thumbnail: vi.fn().mockResolvedValue(new Blob()), videoFile: vi.fn().mockResolvedValue(new Blob()),
    archive: vi.fn().mockResolvedValue({ id: "work" }),
  };
  return { accountKey, api, tasks: tasks.slice(0, 24), versionIds: ["t1", "t2"], historyOpen: false,
    draft: null, onCloseHistory: vi.fn(), onOpenStudio: vi.fn(), onEditDraft: vi.fn(), onReuse: vi.fn(),
    onContinue: vi.fn(), onCancel: vi.fn(), onRetry: vi.fn(), onProfessional: vi.fn(), onArchive: vi.fn(), onOpenWorks: vi.fn() };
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
  fireEvent.click(screen.getByRole("button", { name: "修改后再生成" }));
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
  fireEvent.click(screen.getByRole("button", { name: "查询原任务" }));
  expect(props.onRetry).toHaveBeenCalledWith(pending);
  expect(screen.getByText(/核对服务商记录/)).toBeVisible();
});

it("按本机名称找回第 25 条，取消回填后保留详情、列表位置和焦点", async () => {
  localStorage.setItem(key, JSON.stringify({ works: { t25: { name: "旧片", star: true } } }));
  const props = setup();
  render(<VideoResults15 {...props} historyOpen />);
  const drawer = await screen.findByRole("dialog");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "旧片" } });
  expect(screen.queryByText("没有匹配的记录")).toBeNull();
  const item = await screen.findByRole("button", { name: /旧片/ });
  fireEvent.scroll(drawer, { target: { scrollTop: 170 } });
  fireEvent.click(item);
  fireEvent.click(within(drawer).getByRole("button", { name: "复用参数" }));
  expect(props.onReuse).toHaveBeenCalledWith(tasks[24], expect.any(Function));
  expect(props.onCloseHistory).not.toHaveBeenCalled();
  expect(within(drawer).getByText("镜头25")).toBeVisible();
  fireEvent.click(within(drawer).getByLabelText("关闭"));
  expect(screen.getByRole("searchbox")).toHaveValue("旧片");
  expect(screen.getByRole("button", { name: /旧片/ })).toHaveFocus();
  expect(drawer.scrollTop).toBe(170);
});

it("分页加载且用服务端搜索历史描述，确认续拍后再关闭", async () => {
  const props = setup();
  render(<VideoResults15 {...props} historyOpen />);
  fireEvent.click(await screen.findByRole("button", { name: "加载更多" }));
  expect(await screen.findByText("镜头30")).toBeVisible();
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
  expect(await screen.findByRole("alert")).toHaveTextContent("历史记录未加载完整");
  expect(screen.queryByText("还没有历史作品")).toBeNull();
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
  expect(props.api.videoFile).not.toHaveBeenCalled();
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

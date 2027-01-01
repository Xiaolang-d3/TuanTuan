import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { VideoCardPreview, VideoStagePlayer } from "./VideoStagePlayer";
import { VideoReview } from "./VideoReview";
import { createVideoStudioApi, type VideoTask } from "./videoStudioApi";

const task: VideoTask = {
  id: "t1", prompt: "雪山", mode: "text_to_video", status: "done", progress: 100, elapsedSec: 20,
  createdAt: "2026-12-15T08:00:00Z", durationSec: 5, aspectRatio: "16:9", resolution: "1080p",
  withAudio: false, modelId: "m", modelName: "测试模型", serviceName: "服务",
};

function api() {
  const real = createVideoStudioApi("", "", vi.fn());
  return {
    ...real,
    thumbnail: vi.fn().mockResolvedValue(new Blob()),
    videoFile: vi.fn().mockResolvedValue(new Blob()),
    videoStream: { ...real.videoStream, load: vi.fn().mockResolvedValue(new Blob()) },
  };
}

beforeEach(() => {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:poster", revokeObjectURL: vi.fn() }));
  const controller = { scriptURL: `${location.origin}/works-video.js` };
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { serviceWorker: Object.assign(new EventTarget(), { controller }) }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("详情舞台按流地址播放，不预先下载整段视频", async () => {
  const client = api();
  const { container } = render(<VideoStagePlayer task={task} videoStream={client.videoStream} loadThumbnail={client.thumbnail}
    hasAudio={false} onAudioChange={vi.fn()} autoPlay={false} />);
  await screen.findByRole("button", { name: "播放视频" });
  expect(container.querySelector("video")?.getAttribute("src")).toMatch(/^\/works-video\/[\da-f-]+$/);
  expect(client.videoStream.load).not.toHaveBeenCalled();
  expect(client.videoFile).not.toHaveBeenCalled();
});

it("卡片悬停预览走流地址，离开后移除播放器", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const client = api();
  const { container } = render(<VideoCardPreview task={task} loadThumbnail={client.thumbnail} videoStream={client.videoStream} />);
  const card = container.querySelector(".video-card-preview")!;
  fireEvent.mouseEnter(card);
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(container.querySelector("video")?.getAttribute("src")).toMatch(/^\/works-video\//);
  expect(client.videoStream.load).not.toHaveBeenCalled();
  fireEvent.mouseLeave(card);
  expect(container.querySelector("video")).toBeNull();
});

it("对比画格各自按流地址播放", async () => {
  const client = api();
  const { container } = render(<VideoReview api={client} clips={[task, { ...task, id: "t2" }]} active={task} sequence={[]}
    onClose={vi.fn()} onSelect={vi.fn()} onReuse={vi.fn()} history={false} />);
  await vi.waitFor(() => expect(container.ownerDocument.querySelectorAll("video")).toHaveLength(2));
  container.ownerDocument.querySelectorAll("video").forEach(video => expect(video.getAttribute("src")).toMatch(/^\/works-video\//));
  expect(client.videoStream.load).not.toHaveBeenCalled();
});

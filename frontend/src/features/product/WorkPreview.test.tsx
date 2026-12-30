import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useStudioBlob } from "./StudioMedia";
import { clearStudioBlobCache, putAndRetainStudioBlob } from "./studioBlobCache";
import { canChooseCover, WorkCoverPicker, WorkPreview } from "./WorkPreview";
import type { WorkItem } from "./worksApi";

const load = vi.fn((_path: string, _signal?: AbortSignal) => new Promise<Blob>(() => {}));
const image: WorkItem = {
  key: "image_asset:a", kind: "image", origin: "generated", title: "天空", filename: "天空.png",
  summary: "", model_name: "", requested_size: "", width: 640, height: 800, size_bytes: 100,
  created_at: "2026-01-01", conversation_id: null, task_id: null, thumbnail_path: "/thumbnail",
  download_path: "/file", starred: false, trashed_at: null, project_ref: null, projects: [], versions: [], slides: [],
};
const movie: WorkItem = { ...image, kind: "video", thumbnail_path: null, duration_sec: 75 };

const slides = [1, 2].map(index => ({ index, label: String(index), preview_path: `/slides/${index}` }));

afterEach(() => {
  cleanup();
  clearStudioBlobCache();
  load.mockClear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("切换用户时首帧不显示上一用户同路径的图片", () => {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:first", revokeObjectURL: vi.fn() }));
  putAndRetainStudioBlob("first", "/thumbnail", new Blob(["first"]));
  const frames: string[] = [];
  function Thumb({ scope }: { scope: string }) {
    const { file } = useStudioBlob("/thumbnail", load, scope);
    if (file) frames.push(`${scope}:${file.url}`);
    return null;
  }
  const { rerender } = render(<Thumb scope="first" />);
  rerender(<Thumb scope="second" />);
  expect(frames).toContain("first:blob:first");
  expect(frames).not.toContain("second:blob:first");
});

it("四种取景共享同一张真实图片，点击即应用", async () => {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:picture", revokeObjectURL: vi.fn() }));
  load.mockResolvedValueOnce(new Blob(["image"]));
  const onChange = vi.fn();
  const onClose = vi.fn();
  render(<WorkCoverPicker work={image} load={load} onChange={onChange} onClose={onClose} />);
  const top = await screen.findByRole("button", { name: "偏上" });
  expect(document.querySelectorAll('.work-cover-options img[src="blob:picture"]')).toHaveLength(4);
  expect(load).toHaveBeenCalledOnce();
  expect(screen.getByText("推荐取景")).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(top);
  expect(onChange).toHaveBeenCalledWith({ focus: "top" });
  expect(onClose).toHaveBeenCalledOnce();
});

it("长图推荐构图靠上并标注，手动取景后移除标注", () => {
  const work = { ...image, height: 2000 };
  const { rerender } = render(<WorkPreview work={work} load={load} />);
  expect(screen.getByText("长图")).toBeVisible();
  rerender(<WorkPreview work={work} load={load} cover={{ focus: "bottom" }} />);
  expect(screen.queryByText("长图")).toBeNull();
});

it("按幻灯片实际预览路径选择封面，没有幻灯片时隐藏入口", () => {
  const deck = { ...image, kind: "presentation" } as const;
  expect(canChooseCover(deck)).toBe(false);
  const onChange = vi.fn();
  render(<WorkCoverPicker work={{ ...deck, slides }} load={load} onChange={onChange} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "第 2 页" }));
  expect(load).toHaveBeenLastCalledWith("/slides/2", expect.anything());
  expect(document.querySelectorAll(".work-preview-paper")).toHaveLength(2);
  expect(onChange).toHaveBeenCalledWith({ slide: 1 });
});

it("封面、选页和自选封面只读取缩略图", () => {
  const work = { ...image, kind: "presentation" as const, slides: slides.map(slide => ({ ...slide, thumbnail_path: `/thumb/${slide.index}` })) };
  const { rerender } = render(<WorkPreview work={work} load={load} />);
  rerender(<WorkPreview work={work} load={load} cover={{ slide: 1 }} />);
  render(<WorkCoverPicker work={work} load={load} onChange={vi.fn()} onClose={vi.fn()} />);
  expect(load.mock.calls.map(([path]) => path)).toEqual(["/thumbnail", "/thumb/2", "/thumb/1", "/thumb/2"]);
});

it("横移预览其他页，移出时恢复自选封面", () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const { container } = render(<WorkPreview work={{ ...image, kind: "presentation", slides }} load={load} cover={{ slide: 1 }} />);
  const preview = container.querySelector(".work-preview")!;
  vi.spyOn(preview, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 180));
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  fireEvent.mouseEnter(preview);
  fireEvent.mouseMove(preview, { clientX: 10 });
  expect(load).toHaveBeenCalledOnce();
  act(() => vi.advanceTimersByTime(600));
  fireEvent.mouseMove(preview, { clientX: 10 });
  expect(screen.getByText("1 / 2")).toBeVisible();
  expect(load).toHaveBeenLastCalledWith("/slides/1", expect.anything());
  fireEvent.mouseLeave(preview);
  expect(load).toHaveBeenLastCalledWith("/slides/2", expect.anything());
});

it("仅在定位完成后保存当前视频帧，并按比例缩小至 200 像素", async () => {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:movie", revokeObjectURL: vi.fn() }));
  load.mockResolvedValueOnce(new Blob(["movie"]));
  const drawImage = vi.fn();
  const scores = [0, 2, 9, 8, 5];
  const context = {
    drawImage,
    getImageData: (): ImageData => ({
      width: 2, height: 1, colorSpace: "srgb",
      data: new Uint8ClampedArray([0, 0, 0, 255, scores.shift()!, 0, 0, 255]),
    }),
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext");
  vi.mocked(HTMLCanvasElement.prototype.getContext, { partial: true }).mockReturnValue(context);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/webp;base64,Zm9v");
  const onChange = vi.fn();
  render(<WorkCoverPicker work={movie} load={load} onChange={onChange} onClose={vi.fn()} />);
  const player = await screen.findByLabelText("封面帧预览");
  Object.defineProperties(player, { videoWidth: { value: 1080 }, videoHeight: { value: 1920 }, duration: { value: 75 } });
  fireEvent.loadedMetadata(player);
  const times: number[] = [];
  for (let i = 0; i < 5; i++) {
    times.push((player as HTMLVideoElement).currentTime);
    fireEvent.seeked(player);
  }
  expect(times).toEqual([6, 21.000000000000004, 37.5, 54, 69]);
  expect(drawImage).toHaveBeenCalledTimes(5);
  expect(screen.queryByRole("button", { name: "6.0 秒" })).toBeNull();
  expect(screen.getByRole("button", { name: "37.5 秒" })).toHaveAttribute("aria-pressed", "true");
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: `${times[2].toFixed(1)} 秒` }));
  expect(drawImage).toHaveBeenCalledWith(player, 0, 0, 113, 200);
  expect(onChange).toHaveBeenCalledWith({ frame: { src: "data:image/webp;base64,Zm9v", time: times[2], duration: 75 } });
});

it("再次悬停时不复用上一次已经失效的回退状态", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  const controller = { scriptURL: `${location.origin}/works-video.js` };
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { serviceWorker: Object.assign(new EventTarget(), { controller }) }));
  const { container } = render(<WorkPreview work={movie} load={load} />);
  const preview = container.querySelector(".work-preview")!;
  fireEvent.mouseEnter(preview);
  await act(() => vi.advanceTimersByTimeAsync(600));
  fireEvent.error(container.querySelector("video")!);
  expect(load).toHaveBeenCalledOnce();
  fireEvent.mouseLeave(preview);
  fireEvent.mouseEnter(preview);
  await act(() => vi.advanceTimersByTimeAsync(600));
  expect(container.querySelector("video")?.src).toContain("/works-video/");
  expect(load).toHaveBeenCalledOnce();
});

it("窗口失焦取消待播，卡片离开视口或页面隐藏中断预览", () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  let exitViewport: () => void;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      exitViewport = () => callback([{ isIntersecting: false }]);
    }
    observe() {}
    disconnect() {}
  });
  const { container } = render(<WorkPreview work={movie} load={load} />);
  const preview = container.querySelector(".work-preview")!;
  fireEvent.mouseEnter(preview);
  fireEvent(window, new Event("blur"));
  act(() => vi.advanceTimersByTime(600));
  expect(load).not.toHaveBeenCalled();
  fireEvent.mouseEnter(preview);
  act(() => vi.advanceTimersByTime(600));
  act(() => exitViewport());
  expect(load.mock.calls[0][1]?.aborted).toBe(true);
  fireEvent.mouseEnter(preview);
  act(() => vi.advanceTimersByTime(600));
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  expect(load.mock.calls[1][1]?.aborted).toBe(true);
});

it("只在桌面长悬停后取视频，离开时中断请求，减少动态效果时不预览", () => {
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  const { container } = render(<WorkPreview work={movie} load={load} />);
  const preview = container.querySelector(".work-preview")!;
  expect(screen.getByText("1:15")).toBeVisible();
  fireEvent.mouseEnter(preview);
  act(() => vi.advanceTimersByTime(599));
  expect(load).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(1));
  expect(load).toHaveBeenCalledTimes(1);
  fireEvent.mouseLeave(preview);
  expect(load.mock.calls[0][1]?.aborted).toBe(true);
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: !query.includes("prefers-reduced-motion") }));
  fireEvent.mouseEnter(preview);
  act(() => vi.advanceTimersByTime(600));
  expect(load).toHaveBeenCalledTimes(1);
});

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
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
  load.mockClear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("只在确认时保存图片构图", () => {
  const onChange = vi.fn();
  const onClose = vi.fn();
  render(<WorkCoverPicker work={image} load={load} onChange={onChange} onClose={onClose} />);
  fireEvent.click(screen.getByText("顶部对齐"));
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("保存封面"));
  expect(onChange).toHaveBeenCalledWith({ focus: "top" });
  expect(onClose).toHaveBeenCalledOnce();
});

it("按幻灯片实际预览路径选择封面，没有幻灯片时隐藏入口", () => {
  const deck = { ...image, kind: "presentation" } as const;
  expect(canChooseCover(deck)).toBe(false);
  const onChange = vi.fn();
  render(<WorkCoverPicker work={{ ...deck, slides }} load={load} onChange={onChange} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "第 2 页" }));
  expect(load).toHaveBeenLastCalledWith("/slides/2", expect.anything());
  fireEvent.click(screen.getByText("保存封面"));
  expect(onChange).toHaveBeenCalledWith({ slide: 1 });
});

it("横移预览其他页，移出时恢复自选封面", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const { container } = render(<WorkPreview work={{ ...image, kind: "presentation", slides }} load={load} cover={{ slide: 1 }} />);
  const preview = container.querySelector(".work-preview")!;
  vi.spyOn(preview, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 180));
  fireEvent.mouseMove(preview, { clientX: 10 });
  expect(load).toHaveBeenLastCalledWith("/slides/1", expect.anything());
  fireEvent.mouseLeave(preview);
  expect(load).toHaveBeenLastCalledWith("/slides/2", expect.anything());
});

it("仅在定位完成后保存当前视频帧，并按比例缩小至 200 像素", async () => {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:movie", revokeObjectURL: vi.fn() }));
  load.mockResolvedValueOnce(new Blob(["movie"]));
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage(...args: unknown[]) { drawImage(...args); } } as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/jpeg;base64,Zm9v");
  const onChange = vi.fn();
  render(<WorkCoverPicker work={movie} load={load} onChange={onChange} onClose={vi.fn()} />);
  const player = await screen.findByLabelText("封面帧预览");
  Object.defineProperties(player, { videoWidth: { value: 1080 }, videoHeight: { value: 1920 }, duration: { value: 75 } });
  fireEvent.loadedMetadata(player);
  fireEvent.loadedData(player);
  fireEvent.change(screen.getByLabelText("封面时间"), { target: { value: "2.5" } });
  expect(screen.getByText("保存封面")).toBeDisabled();
  fireEvent.seeked(player);
  fireEvent.click(screen.getByText("保存封面"));
  expect(drawImage).toHaveBeenCalledWith(player, 0, 0, 113, 200);
  expect(onChange).toHaveBeenCalledWith({ frame: { src: "data:image/jpeg;base64,Zm9v", time: 2.5, duration: 75 } });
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
  expect(screen.getByText("01:15")).toBeVisible();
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

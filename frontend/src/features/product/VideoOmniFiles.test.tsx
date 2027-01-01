import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { VideoOmniFiles } from "./VideoOmniFiles";

const first = new File([new Uint8Array(1024 * 1024)], "lake.png", { type: "image/png" });
const second = new File(["other"], "lake.png", { type: "image/png" });
const audio = new File(["audio"], "wave.mp3", { type: "audio/mpeg" });
const video = new File(["video"], "sky.mp4", { type: "video/mp4" });

beforeEach(() => {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, {
    createObjectURL: (file: File) => `blob:${file.name}`, revokeObjectURL: vi.fn(),
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("按类型编号并显示剩余容量、缩略图和时长，点击音频可试听", async () => {
  const onChange = vi.fn();
  const { container, unmount } = render(<VideoOmniFiles files={[first, audio, video, second]} disabled={false} onChange={onChange} />);
  expect(screen.getByText(/剩余 29 MiB/)).toBeVisible();
  expect(screen.getByRole("button", { name: "预览图片 2 lake.png" }).querySelector("img")).toHaveAttribute("src", "blob:lake.png");
  const clip = container.querySelector("video")!;
  Object.defineProperty(clip, "duration", { value: 5.2 });
  fireEvent.loadedMetadata(clip);
  expect(screen.getByText(/5.2 秒/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "预览音频 1 wave.mp3" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.querySelector("audio[controls]")).toHaveAttribute("src", "blob:wave.mp3");
  expect(onChange).not.toHaveBeenCalled();
  unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:wave.mp3");
});

it("移除同名文件后重新编号，撤销以新数组恢复原提交顺序", () => {
  const files = [first, audio, second];
  const onChange = vi.fn<(next: File[]) => void>();
  const view = (current: File[]) => <VideoOmniFiles files={current} onChange={onChange} disabled={false} />;
  const { rerender } = render(view(files));
  fireEvent.click(screen.getByRole("button", { name: "移除图片 1 lake.png" }));
  const next = onChange.mock.calls[0][0];
  expect(next).toHaveLength(2);
  expect(next[0]).toBe(audio);
  expect(next[1]).toBe(second);
  rerender(view(next));
  expect(screen.getByRole("button", { name: "预览图片 1 lake.png" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /撤销/ }));
  const restored = onChange.mock.calls[1][0];
  expect(restored).not.toBe(files);
  expect(restored).toHaveLength(3);
  files.forEach((file, index) => expect(restored[index]).toBe(file));
});

it("最后一项移除后可撤销，禁用时禁止修改，外部变更后旧撤销永久失效", () => {
  const onChange = vi.fn<(next: File[]) => void>();
  const view = (files: File[], disabled = false) => <VideoOmniFiles files={files} onChange={onChange} disabled={disabled} />;
  const { rerender } = render(view([video]));
  fireEvent.click(screen.getByRole("button", { name: "移除视频 1 sky.mp4" }));
  const empty = onChange.mock.calls[0][0];
  rerender(view(empty, true));
  expect(screen.getByRole("button", { name: /撤销/ })).toBeDisabled();
  rerender(view([first], true));
  expect(screen.getByRole("button", { name: /移除/ })).toBeDisabled();
  expect(screen.queryByRole("button", { name: /撤销/ })).toBeNull();
  rerender(view(empty));
  expect(screen.queryByRole("button", { name: /撤销/ })).toBeNull();
});

it("同类素材移动保留其他类型的位置", () => {
  const onChange = vi.fn<(next: File[]) => void>();
  render(<VideoOmniFiles files={[first, audio, second]} disabled={false} onChange={onChange} />);
  expect(screen.getByText("图片 2/9")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "前移图片 2" }));
  const next = onChange.mock.calls[0][0];
  expect(next[0]).toBe(second);
  expect(next[1]).toBe(audio);
  expect(next[2]).toBe(first);
});

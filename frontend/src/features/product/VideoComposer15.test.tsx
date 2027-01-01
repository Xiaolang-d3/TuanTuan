import { useState, type ComponentProps } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { VideoComposer15, type VideoDraft15 } from "./VideoComposer15";
import { inferVideoModelOption } from "./videoStudioApi";

const model = {
  ...inferVideoModelOption({ id: "lite", connection_id: "a", model_name: "hseedance-2.0-lite-time", enabled: true, revision: 1 }),
  serviceName: "视频服务", displayName: "H-Seedance 2.0 Lite",
};
const draft: VideoDraft15 = {
  mode: "text_to_video", prompt: "固定镜头、均匀白光。", modelId: model.id, durationSec: 8,
  aspectRatio: "16:9", resolution: "720p", withAudio: false, motionLevel: "normal",
  negativePrompt: "", seed: "", count: 2, camera: "",
};
function Editor(props: Partial<ComponentProps<typeof VideoComposer15>>) {
  const [value, setValue] = useState(props.draft ?? draft);
  return <VideoComposer15 draft={value} models={[model]} onChange={patch => setValue({ ...value, ...patch })}
    onGenerate={vi.fn()} {...props} />;
}
const button = (name: string) => screen.getByRole("button", { name });
afterEach(cleanup);

it("只采用主动选择的短语，允许撤销并单独核对实际提交文本", () => {
  const submittedPrompt = `${draft.prompt} 水彩风格，固定机位。`;
  render(<Editor submittedPrompt={submittedPrompt} />);
  fireEvent.click(screen.getByText("实际提交描述"));
  expect(screen.getByText(submittedPrompt)).toBeVisible();
  fireEvent.click(button("补充镜头细节"));
  expect(screen.getByRole("region", { name: "镜头细节建议" })).toBeVisible();
  expect(button("采用建议")).toBeDisabled();
  fireEvent.click(button("景深 · 背景由虚到实"));
  expect(screen.getByLabelText("画面描述")).toHaveValue(draft.prompt);
  fireEvent.click(button("采用建议"));
  expect(screen.getByLabelText("画面描述")).toHaveValue(`${draft.prompt}背景由虚到实。`);
  fireEvent.click(button("撤销"));
  expect(screen.getByLabelText("画面描述")).toHaveValue(draft.prompt);
});

it("按所选短语判断字数限制", () => {
  render(<Editor draft={{ ...draft, prompt: "光".repeat(1498) }} />);
  fireEvent.click(button("补充镜头细节"));
  fireEvent.click(button("景深 · 背景由虚到实"));
  expect(button("采用建议")).toBeDisabled();
  expect(screen.getByRole("alert")).toHaveTextContent("追加后将超过 1500 字");
});

it("常驻显示调用次数；远程服务不显示费用，本地服务说明不计费", () => {
  const { rerender } = render(<Editor />);
  const summary = screen.getByText(/2 版 · 每版 8 秒 · 调用 2 次/);
  expect(summary).not.toHaveTextContent(/计费|\$|免费/);
  expect(screen.getByRole("button", { name: /^生成视频/ })).toHaveAttribute("title", "生成视频 (Ctrl / ⌘ + Enter)");
  rerender(<Editor models={[{ ...model, isLocalFree: true }]} />);
  expect(screen.getByText(/2 版 · 每版 8 秒 · 调用 2 次/)).toHaveTextContent("本地免费");
});

it("「设置」只在偏离模型默认值时标记已调整", () => {
  const audio = { ...model, supportsAudio: true };
  const { rerender } = render(<Editor key="default" models={[audio]} draft={{ ...draft, count: 1, resolution: "1080p", withAudio: true }} />);
  expect(button("更多设置")).toBeInTheDocument();
  rerender(<Editor key="resolution" models={[audio]} draft={{ ...draft, count: 1, resolution: "720p", withAudio: true }} />);
  expect(button("更多设置，已调整")).toBeInTheDocument();
  rerender(<Editor key="mute" models={[audio]} draft={{ ...draft, count: 1, resolution: "1080p", withAudio: false }} />);
  expect(button("更多设置，已调整")).toBeInTheDocument();
});

it("重复任务点击和快捷键只查看进度，显式再生成才调用 repeat", () => {
  const duplicate = { show: vi.fn(), repeat: vi.fn() };
  const onGenerate = vi.fn();
  render(<Editor duplicate={duplicate} onGenerate={onGenerate} />);
  const input = screen.getByLabelText("画面描述");
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
  fireEvent.keyDown(input, { key: "Enter", metaKey: true });
  fireEvent.click(button("查看生成进度"));
  expect(duplicate.show).toHaveBeenCalledTimes(3);
  expect(duplicate.repeat).not.toHaveBeenCalled();
  fireEvent.click(button("再生成一版"));
  expect(duplicate.repeat).toHaveBeenCalledTimes(1);
  expect(onGenerate).not.toHaveBeenCalled();
});

it("达到并发上限仍可查看进度，禁止再次提交", () => {
  const duplicate = { show: vi.fn(), repeat: vi.fn() };
  render(<Editor duplicate={duplicate} disabledReason="已达到并发上限" />);
  fireEvent.click(button("查看生成进度"));
  expect(duplicate.show).toHaveBeenCalledOnce();
  expect(button("再生成一版")).toBeDisabled();
});

it("模型按钮和列表显示展示名，列表说明保留接口型号和服务", async () => {
  render(<Editor />);
  fireEvent.click(button("视频模型 H-Seedance 2.0 Lite"));
  expect(await screen.findByRole("option", { name: /^H-Seedance 2\.0 Lite.*hseedance-2\.0-lite-time/ })).toBeVisible();
  expect(screen.getByText("视频服务")).toBeVisible();
});

it("高级参数按需展开，恢复设置不覆盖描述", async () => {
  render(<Editor />);
  fireEvent.click(button("更多设置，已调整"));
  const advanced = await screen.findByText("高级参数");
  expect(advanced.closest("details")).not.toHaveAttribute("open");
  fireEvent.click(advanced);
  fireEvent.change(screen.getByLabelText("反向提示词"), { target: { value: "噪点" } });
  fireEvent.click(button("恢复默认设置"));
  expect(screen.getByLabelText("反向提示词")).toHaveValue("");
  expect(button("生成数量 1 个版本")).toBeVisible();
  expect(screen.getByLabelText("画面描述")).toHaveValue(draft.prompt);
});

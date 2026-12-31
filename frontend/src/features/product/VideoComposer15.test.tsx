import { useState, type ComponentProps } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { VideoComposer15, type VideoDraft15 } from "./VideoComposer15";
import { inferVideoModelOption } from "./videoStudioApi";

const model = {
  ...inferVideoModelOption({ id: "lite", connection_id: "a", model_name: "hseedance-2.0-lite-time", enabled: true, revision: 1 }),
  serviceName: "视频服务", usdPerSec720p: null,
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
  fireEvent.click(button("润色提示词"));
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
  fireEvent.click(button("润色提示词"));
  fireEvent.click(button("景深 · 背景由虚到实"));
  expect(button("采用建议")).toBeDisabled();
  expect(screen.getByRole("alert")).toHaveTextContent("超过 1500 字");
});

it("生成前常驻显示总调用次数和费用", () => {
  const { rerender } = render(<Editor />);
  expect(screen.getByText(/2 版 · 每版 8 秒 · 调用 2 次/)).toHaveTextContent("按服务商计费");
  rerender(<Editor models={[{ ...model, usdPerSec720p: 0.1 }]} />);
  expect(screen.getByText(/2 版 · 每版 8 秒 · 调用 2 次/)).toHaveTextContent("合计约 $1.60");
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

it("模型按钮显示短名，弹层保留完整型号和服务", async () => {
  render(<Editor />);
  fireEvent.click(screen.getByText("H-Seedance 2.0 Lite"));
  expect(await screen.findByRole("option", { name: /hseedance-2.0-lite-time/ })).toBeVisible();
  expect(screen.getByText("视频服务")).toBeVisible();
});

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { createApiClient } from "../../api/client";
import type { VideoOptions } from "../../types";
import { UnifiedModelInspector } from "./UnifiedModelInspector";
import { VideoParameterSettings } from "./VideoParameterSettings";

vi.mock("./ModelProfileCapabilities", () => ({ ModelProfileCapabilities: ({ disabled }: { disabled: boolean }) => <button disabled={disabled}>能力检测</button> }));
afterEach(cleanup);
const profile = { id: "p1", connection_id: "c1", model_name: "test", enabled: true, revision: 1, parameters: { temperature: 0.5 } };
const fetchJson = vi.fn().mockResolvedValue({ protocol: "responses", capabilities: { reasoning: { status: "supported" } } }) as unknown as ReturnType<typeof createApiClient>;

const video = {
  modes: ["text_to_video", "image_to_video"], aspectRatios: ["16:9"], durations: [5], resolutions: ["720p"],
  supportsEndFrame: true, supportsAudio: false, supportsMotionLevel: false, sizeFormat: "pixels",
} satisfies Omit<VideoOptions, "source">;

it("shows source timing instead of an editable placeholder for video editing", () => {
  render(<VideoParameterSettings options={{ ...video, source: "builtin", supportsReferenceVideo: true, fixedParameters: true }}
    disabled={false} onSave={vi.fn()} onDirtyChange={vi.fn()} onSavingChange={vi.fn()} />);
  expect(screen.getByText(/时长和画幅跟随源视频/)).toBeVisible();
  expect(screen.queryByText(/5 秒/)).toBeNull();
  expect(screen.queryByText("编辑视频参数")).toBeNull();
});

it("clears unsaved video changes when the model no longer supports video", () => {
  const onDirtyChange = vi.fn();
  const props = { fetchJson, busy: false, error: "", onMutate: vi.fn(), onClose: vi.fn(), onDirtyChange };
  const { rerender } = render(<UnifiedModelInspector {...props} profile={{ ...profile, video_options: { ...video, source: "provider" } }} />);
  fireEvent.click(screen.getByRole("button", { name: "编辑视频参数" }));
  fireEvent.click(screen.getByLabelText("9:16"));
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  rerender(<UnifiedModelInspector {...props} profile={profile} />);
  expect(onDirtyChange).toHaveBeenLastCalledWith(false);
});

it("edits video options, validates the request format and preserves other parameters across revisions", async () => {
  const onMutate = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const onDirtyChange = vi.fn();
  const props = { fetchJson, busy: false, error: "", onMutate, onClose: vi.fn(), onDirtyChange };
  const model = { ...profile, video_options: { ...video, source: "builtin" as const } };
  const { rerender } = render(<UnifiedModelInspector {...props} profile={model} />);
  fireEvent.click(screen.getByRole("button", { name: "编辑视频参数" }));
  fireEvent.click(screen.getByLabelText("图生视频"));
  expect(screen.getByLabelText("尾帧")).toBeDisabled();
  fireEvent.click(screen.getByLabelText("音频"));
  fireEvent.click(screen.getByLabelText("768P"));
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  expect(screen.getByRole("alert")).toHaveTextContent("720P");
  fireEvent.change(screen.getByLabelText("尺寸传参方式"), { target: { value: "auto" } });
  expect(screen.getByRole("alert")).toHaveTextContent("一种分辨率");
  fireEvent.change(screen.getByLabelText("尺寸传参方式"), { target: { value: "resolution" } });
  fireEvent.change(screen.getByLabelText("时长（秒）"), { target: { value: "1,31" } });
  expect(screen.getByRole("button", { name: "保存视频参数" })).toBeDisabled();
  expect(onMutate).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("时长（秒）"), { target: { value: "2，6,30" } });
  rerender(<UnifiedModelInspector {...props} profile={{ ...model, revision: 3, parameters: { temperature: 1 } }} />);
  fireEvent.click(screen.getByRole("button", { name: "保存视频参数" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("保留");
  expect(screen.getByLabelText("时长（秒）")).toHaveValue("2，6,30");
  fireEvent.click(screen.getByRole("button", { name: "保存视频参数" }));
  expect(onMutate).toHaveBeenLastCalledWith("/agent/model-profiles/p1", "PATCH", {
    expected_revision: 3, parameters: { temperature: 1, video: { ...video, modes: ["text_to_video"], supportsEndFrame: false,
      supportsAudio: true, durations: [2, 6, 30], resolutions: ["720p", "768p"], sizeFormat: "resolution" } },
  });
  await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
});

it("offers video controls only for video profiles and removes only the manual override on reset", async () => {
  const onMutate = vi.fn().mockResolvedValue(true);
  const props = { fetchJson, busy: false, error: "", onMutate, onClose: vi.fn() };
  const { rerender } = render(<UnifiedModelInspector {...props} profile={profile} />);
  expect(screen.queryByText("编辑视频参数")).not.toBeInTheDocument();
  const model = { ...profile, parameters: { ...profile.parameters, video }, video_options: { ...video, source: "manual" as const } };
  rerender(<UnifiedModelInspector {...props} profile={model} readOnly />);
  expect(screen.getByText("编辑视频参数").closest("button")).toBeDisabled();
  rerender(<UnifiedModelInspector {...props} profile={model} />);
  fireEvent.click(screen.getByRole("button", { name: "恢复自动视频参数" }));
  await waitFor(() => expect(onMutate).toHaveBeenCalledWith("/agent/model-profiles/p1", "PATCH", { parameters: profile.parameters, expected_revision: 1 }));
});

it("aggregates drafts, retains collapsed capability edits and saves with the latest revision", async () => {
  const onMutate = vi.fn().mockResolvedValue(false);
  const onDirtyChange = vi.fn();
  const onSavingChange = vi.fn();
  const props = { profile, fetchJson, busy: false, error: "", onMutate, onClose: vi.fn(), openCapabilities: true, onDirtyChange, onSavingChange };
  const { rerender } = render(<UnifiedModelInspector {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "编辑能力" }));
  fireEvent.change(screen.getByLabelText("test 图片生成"), { target: { value: "supported" } });
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  const capabilities = screen.getByText("高级能力与上下文").closest("details")!;
  capabilities.open = false;
  fireEvent(capabilities, new Event("toggle"));
  expect(screen.getByLabelText("test 图片生成")).toHaveValue("supported");
  rerender(<UnifiedModelInspector {...props} profile={{ ...profile, revision: 2, capabilities: { chat: "supported", vision: "unsupported" } }} />);
  capabilities.open = true;
  fireEvent(capabilities, new Event("toggle"));
  fireEvent.click(screen.getByRole("button", { name: "保存模型能力" }));
  await waitFor(() => expect(onMutate).toHaveBeenCalledWith("/agent/model-profiles/p1", "PATCH", { capabilities: { chat: "supported", vision: "unsupported", image_generation: "supported", video_generation: "unknown" }, expected_revision: 2 }));
  await screen.findByRole("alert");
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  expect(onSavingChange.mock.calls.some(([value]) => value === true)).toBe(true);
  await waitFor(() => expect(onSavingChange).toHaveBeenLastCalledWith(false));
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(onDirtyChange).toHaveBeenLastCalledWith(false);
});

it("retains request edits through thinking autosave and uses the refreshed revision", async () => {
  const onMutate = vi.fn().mockResolvedValue(true);
  const onDirtyChange = vi.fn();
  const props = { profile, fetchJson, busy: false, error: "", onMutate, onClose: vi.fn(), onDirtyChange };
  const { rerender } = render(<UnifiedModelInspector {...props} />);
  screen.getByText("请求参数（可选）").closest("details")!.open = true;
  fireEvent.click(screen.getByRole("button", { name: "编辑请求参数" }));
  fireEvent.change(screen.getByLabelText("温度"), { target: { value: "0.9" } });
  fireEvent.change(screen.getByLabelText("思考程度"), { target: { value: "high" } });
  await waitFor(() => expect(screen.getByLabelText("思考程度")).toBeEnabled());
  rerender(<UnifiedModelInspector {...props} profile={{ ...profile, revision: 2, reasoning_effort: "high", parameters: { temperature: 0.5, max_output_tokens: 2000 } }} />);
  expect(screen.getByLabelText("温度")).toHaveValue("0.9");
  expect(screen.getByLabelText("最大输出 token")).toHaveValue("2000");
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  fireEvent.click(screen.getByRole("button", { name: "保存请求参数" }));
  await waitFor(() => expect(onMutate).toHaveBeenLastCalledWith("/agent/model-profiles/p1", "PATCH", { parameters: { temperature: 0.9, max_output_tokens: 2000 }, context_limit: null, expected_revision: 2 }));
  await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
});

it("blocks closing while saving and reports all parameter saves", async () => {
  let finish!: (value: boolean) => void;
  const onMutate = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
  const onSavingChange = vi.fn();
  render(<UnifiedModelInspector profile={profile} fetchJson={fetchJson} busy={false} error="" onMutate={onMutate} onClose={vi.fn()} onSavingChange={onSavingChange} />);
  fireEvent.change(screen.getByLabelText("思考程度"), { target: { value: "high" } });
  expect(screen.getByRole("button", { name: "收起参数" })).toBeDisabled();
  expect(onSavingChange).toHaveBeenLastCalledWith(true);
  finish(true);
  await waitFor(() => expect(onSavingChange).toHaveBeenLastCalledWith(false));
});

it("opens capability guidance and leaves disabled models and previews read-only", () => {
  const onMutate = vi.fn();
  const props = { profile, fetchJson, busy: false, error: "", onMutate, onClose: vi.fn(), openCapabilities: true };
  const { rerender } = render(<UnifiedModelInspector {...props} readOnly />);
  expect(screen.getByText("高级能力与上下文").closest("details")).toHaveAttribute("open");
  expect(screen.getByRole("button", { name: "编辑能力" })).toBeDisabled();
  expect(screen.queryByRole("button", { name: "能力检测" })).not.toBeInTheDocument();
  expect(screen.getByLabelText("思考程度")).toBeDisabled();
  rerender(<UnifiedModelInspector {...props} profile={{ ...profile, enabled: false }} />);
  expect(screen.getByRole("button", { name: "编辑请求参数", hidden: true })).toBeDisabled();
  expect(screen.getByRole("button", { name: "编辑能力" })).toBeDisabled();
  expect(onMutate).not.toHaveBeenCalled();
});

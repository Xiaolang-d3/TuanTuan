import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatMessage, ContextPreview } from "../../features/chat/types";
import { useContextPreferences } from "../../features/chat/useContextPreferences";
import { ContextSnapshots } from "./ContextSnapshots";

const messages: ChatMessage[] = [
  { id: 3, role: "user", content: "提问原文", created_at: "" },
  { id: 7, role: "assistant", content: "回答原文", created_at: "" },
  { id: -8, role: "user", content: "发送中", created_at: "" },
];
const preview: ContextPreview = { before_chars: 300, after_chars: 200, summary: "预览摘要",
  changes: [{ message_id: 3, role: "user", before: "预览原文", after: "截断正文" }] };

afterEach(() => { cleanup(); localStorage.clear(); });

it("编辑后只保存摘要、偏好和最后一条已保存消息的编号，恢复和解除限制均可撤销", async () => {
  const { result } = renderHook(() => useContextPreferences("a", 1));
  const options = { compact: true, pause_memory: false, excluded_turns: [], excluded_attachments: [], pinned_turns: [3] };
  act(() => result.current.onContextChange(options));
  const change = vi.fn(result.current.onContextChange);
  const load = vi.fn(async () => preview);
  const panel = (history: ChatMessage[]) => <ContextSnapshots preferences={result.current} messages={history} load={load} change={change} />;
  const { rerender } = render(panel(messages));
  expect(load).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("创建快照"));
  fireEvent.change(await screen.findByLabelText("快照摘要"), { target: { value: "仅保留结论" } });
  fireEvent.click(screen.getByText("保存快照"));
  expect(JSON.stringify(localStorage)).not.toMatch(/原文|预览摘要|截断正文|发送中/);
  const later = [...messages, { ...messages[0], id: 10 }];
  act(() => result.current.onContextChange({ ...options, compact: false }));
  rerender(panel(later));
  fireEvent.click(screen.getByText(/快照 1 · 仅保留结论/));
  fireEvent.click(screen.getByRole("button", { name: "恢复快照" }));
  const restored = { ...options, history_until: 7, snapshot_summary: "仅保留结论" };
  expect(change).toHaveBeenCalledWith(restored, expect.any(String));
  expect(later.at(-1)?.id).toBe(10);
  rerender(panel(later));
  fireEvent.click(screen.getByText("解除历史限制"));
  expect(result.current.contextOptions).toEqual({ ...options, history_until: null });
  act(() => result.current.onUndoContext?.());
  expect(result.current.contextOptions).toEqual(restored);
  act(() => result.current.onUndoContext?.());
  expect(result.current.contextOptions?.compact).toBe(false);
  fireEvent.click(screen.getByText("删除快照"));
  expect(result.current.snapshots).toEqual([]);
});

it("没有已保存消息时禁用创建，预览失败可以重试", async () => {
  const { result } = renderHook(() => useContextPreferences("a", 1));
  const load = vi.fn(async () => preview).mockRejectedValueOnce(new Error());
  const props = { preferences: result.current, load, change: vi.fn() };
  const { rerender } = render(<ContextSnapshots {...props} messages={[]} />);
  expect(screen.getByText("创建快照").closest("button")).toBeDisabled();
  rerender(<ContextSnapshots {...props} messages={messages} />);
  fireEvent.click(screen.getByText("创建快照"));
  expect(await screen.findByRole("alert")).toHaveTextContent("摘要");
  fireEvent.click(screen.getByText("创建快照"));
  expect(await screen.findByLabelText("快照摘要")).toHaveValue("预览摘要");
});

it("快照面板关闭再打开仍可逐步撤销，刷新只恢复最终选择", async () => {
  function Panel({ open }: { open: boolean }) {
    const preferences = useContextPreferences("a", 1);
    return open && <>
      <button disabled={!preferences.onUndoContext} onClick={preferences.onUndoContext}>撤销</button>
      <ContextSnapshots preferences={preferences} messages={messages} load={async () => preview} change={preferences.onContextChange} />
    </>;
  }
  const { rerender, unmount } = render(<Panel open />);
  fireEvent.click(screen.getByText("创建快照"));
  fireEvent.click(await screen.findByText("保存快照"));
  fireEvent.click(screen.getByText(/快照 1 · 预览摘要/));
  fireEvent.click(screen.getByText("恢复快照"));
  fireEvent.click(screen.getByText("解除历史限制"));
  rerender(<Panel open={false} />);
  rerender(<Panel open />);
  fireEvent.click(screen.getByText("撤销"));
  expect(screen.getByText("解除历史限制")).toBeVisible();
  fireEvent.click(screen.getByText("撤销"));
  expect(screen.getByText("撤销")).toBeDisabled();
  unmount();
  const { result } = renderHook(() => useContextPreferences("a", 1));
  expect(result.current.contextOptions).toBeUndefined();
  expect(result.current.snapshots).toHaveLength(1);
});

it("旧会话迟到的摘要不会覆盖新会话的快照", async () => {
  let finish: (preview: ContextPreview) => void;
  const first = new Promise<ContextPreview>(resolve => { finish = resolve; });
  const load = vi.fn(async () => preview).mockReturnValueOnce(first);
  function Panel({ account }: { account: string }) {
    const preferences = useContextPreferences(account, 1);
    return <ContextSnapshots preferences={preferences} messages={messages} load={load} change={preferences.onContextChange} />;
  }
  const { rerender } = render(<Panel account="a" />);
  fireEvent.click(screen.getByText("创建快照"));
  expect(screen.getByRole("status")).toHaveTextContent("正在整理");
  rerender(<Panel account="b" />);
  fireEvent.click(screen.getByText("创建快照"));
  const draft = await screen.findByLabelText("快照摘要");
  fireEvent.change(draft, { target: { value: "当前会话" } });
  await act(async () => { finish({ ...preview, summary: "旧会话" }); });
  expect(draft).toHaveValue("当前会话");
});

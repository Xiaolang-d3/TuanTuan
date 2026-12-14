import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { ChatContextOptions } from "./types";
import { useContextPreferences } from "./useContextPreferences";

const options: ChatContextOptions = {
  compact: false, pause_memory: true, auto_compact: true, excluded_turns: [5], excluded_attachments: ["doc"],
  pinned_turns: [7], excluded_memories: [9],
  references: [{ kind: "turn", conversation_id: 2, message_id: 4, source_id: "" }],
};

afterEach(() => { cleanup(); localStorage.clear(); });

it("按账号和对话分别保存偏好和快照，切换时立即隔离", () => {
  const initialProps = { scope: "a", id: 1 };
  const { result, rerender, unmount } = renderHook(({ scope, id }) => useContextPreferences(scope, id), { initialProps });
  act(() => result.current.onContextChange(options));
  act(() => { result.current.saveSnapshot(8, "任务进度"); });
  for (const props of [{ scope: "b", id: 1 }, { scope: "a", id: 2 }]) {
    rerender(props);
    expect(result.current.contextOptions).toBeUndefined();
    expect(result.current.onUndoContext).toBeUndefined();
    expect(result.current.snapshots).toEqual([]);
    act(() => result.current.onContextChange({ ...options, compact: true }));
  }
  rerender(initialProps);
  expect(result.current.contextOptions).toEqual(options);
  unmount();
  const reopened = renderHook(() => useContextPreferences("a", 1));
  expect(reopened.result.current.snapshots).toMatchObject([{ options: { ...options, history_until: 8, snapshot_summary: "任务进度" } }]);
  act(() => { reopened.result.current.deleteSnapshot(reopened.result.current.snapshots[0].id); });
  reopened.unmount();
  expect(renderHook(() => useContextPreferences("a", 1)).result.current.snapshots).toEqual([]);
});

it("连续撤销到初始状态，最多保留十步", () => {
  const { result } = renderHook(() => useContextPreferences("a", 1));
  act(() => {
    result.current.onContextChange(options);
    result.current.onContextChange({ ...options, compact: true });
  });
  act(() => result.current.onUndoContext?.());
  expect(result.current.contextOptions).toEqual(options);
  act(() => result.current.onUndoContext?.());
  expect(result.current.contextOptions).toBeUndefined();
  expect(result.current.onUndoContext).toBeUndefined();
  act(() => {
    for (let id = 1; id <= 11; id++) result.current.onContextChange({ ...options, pinned_turns: [id] });
  });
  for (let i = 0; i < 10; i++) act(() => result.current.onUndoContext?.());
  expect(result.current.contextOptions?.pinned_turns).toEqual([1]);
  expect(result.current.onUndoContext).toBeUndefined();
});

it("缺少账号或会话时不写入共享存储", () => {
  const account = renderHook(() => useContextPreferences(undefined, 1));
  const conversation = renderHook(() => useContextPreferences("a", null));
  act(() => account.result.current.onContextChange(options));
  act(() => conversation.result.current.onContextChange(options));
  expect(conversation.result.current.contextOptions).toBeUndefined();
  expect(localStorage.length).toBe(0);
});

it("发送确认只消耗已提交的引用，保留等待期间新增的引用和快照", () => {
  const { result } = renderHook(() => useContextPreferences("a", 1));
  act(() => result.current.onContextChange(options));
  const submitted = result.current;
  act(() => submitted.saveSnapshot(8, "任务进度"));
  const next = { kind: "document" as const, conversation_id: 1, message_id: 7, source_id: "d1" };
  act(() => result.current.onContextChange({ ...options, references: [...options.references!, next] }));
  act(() => submitted.consumeOnce());
  expect(result.current.contextOptions).toEqual({ ...options, references: [next] });
  expect(result.current.snapshots[0].options.references).toEqual(options.references);
  act(() => result.current.onUndoContext?.());
  expect(result.current.contextOptions?.references).toEqual([]);
});

it("刷新保留待发的本轮排除，确认后只还原临时排除的问答和记忆", () => {
  const { result, unmount } = renderHook(() => useContextPreferences("a", 1));
  const selected = { ...options, excluded_turns: [5, 10], excluded_memories: [9, 11], once: { turn_ids: [10], memory_ids: [11] } };
  act(() => result.current.onContextChange(selected));
  unmount();
  const reopened = renderHook(() => useContextPreferences("a", 1));
  expect(reopened.result.current.contextOptions).toEqual(selected);
  act(() => reopened.result.current.consumeOnce());
  expect(reopened.result.current.contextOptions).toEqual({ ...options, references: [] });
});

it("只写入引用定位信息，不存储附带的消息正文", () => {
  const { result } = renderHook(() => useContextPreferences("a", 1));
  const reference = { kind: "turn" as const, conversation_id: 8, message_id: 5, source_id: "", content: "引用原文" };
  const selection = { ...options, references: [reference], messages: [{ content: "全部历史" }] };
  act(() => result.current.onContextChange(selection));
  act(() => result.current.saveSnapshot(9, "任务进度"));
  expect(JSON.stringify(localStorage)).not.toMatch(/引用原文|全部历史/);
});

it("忽略损坏的本地偏好", () => {
  const { result, unmount } = renderHook(() => useContextPreferences("a", 1));
  act(() => result.current.onContextChange(options));
  unmount();
  localStorage.setItem(localStorage.key(0)!, '{"options":{},"snapshots":[null]}');
  const reopened = renderHook(() => useContextPreferences("a", 1));
  expect(reopened.result.current.contextOptions).toBeUndefined();
  expect(reopened.result.current.snapshots).toEqual([]);
});

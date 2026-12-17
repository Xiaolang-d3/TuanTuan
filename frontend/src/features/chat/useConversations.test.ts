import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useConversations } from "./useConversations";

it("PPT conversation creation does not override a newer user selection", async () => {
  let finish!: (value: unknown) => void;
  const fetchJson = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue([{ id: 1 }, { id: 2 }]);
  const { result } = renderHook(() => useConversations({ fetchJson, setActiveView: vi.fn(), setErrorMessage: vi.fn(), setNoticeMessage: vi.fn() }));
  const beforeActivate = vi.fn();
  let pending!: ReturnType<typeof result.current.createNewConversation>;
  act(() => { pending = result.current.createNewConversation({ onlyIfUnchanged: true, beforeActivate }); });
  act(() => { result.current.setCurrentConversationId(2); });
  await act(async () => { finish({ id: 1 }); await pending; });
  expect(result.current.currentConversationId).toBe(2);
  expect(await pending).toBeUndefined();
  expect(beforeActivate).not.toHaveBeenCalled();
});

it("新建成功后先填入摘要草稿再打开对话", async () => {
  const fetchJson = vi.fn().mockResolvedValueOnce({ id: 3 }).mockResolvedValue([{ id: 3 }]);
  const setActiveView = vi.fn();
  const { result } = renderHook(() => useConversations({ fetchJson, setActiveView, setErrorMessage: vi.fn(), setNoticeMessage: vi.fn() }));
  const beforeActivate = vi.fn();
  await act(async () => { await result.current.createNewConversation({ onlyIfUnchanged: true, beforeActivate }); });
  expect(beforeActivate).toHaveBeenCalledWith(3);
  expect(beforeActivate).toHaveBeenCalledBefore(setActiveView);
  expect(result.current.currentConversationId).toBe(3);
});

it("removeConversation 返回删除成功与失败布尔结果", async () => {
  const fetchJson = vi.fn()
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error("delete failed"));
  const setErrorMessage = vi.fn();
  const { result } = renderHook(() => useConversations({ fetchJson, setActiveView: vi.fn(), setErrorMessage, setNoticeMessage: vi.fn() }));
  const target = { id: 1, title: "待删", status: "active" as const, summary: "", updated_at: "2026-10-08T00:00:00Z" };
  let first = false;
  await act(async () => { first = await result.current.removeConversation(target); });
  expect(first).toBe(true);
  let second = true;
  await act(async () => { second = await result.current.removeConversation(target); });
  expect(second).toBe(false);
  expect(setErrorMessage).toHaveBeenCalledWith("delete failed");
});

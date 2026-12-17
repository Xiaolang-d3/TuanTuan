import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useWorkspaceConversations } from "./useWorkspaceConversations";

afterEach(() => {
  localStorage.clear();
});

it("删除会话失败时保留本地输入框草稿，成功后才清理", async () => {
  localStorage.clear();
  const fetchJson = vi.fn()
    .mockRejectedValueOnce(new Error("网络异常"))
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce([]);
  const setErrorMessage = vi.fn();
  const target = { id: 1, title: "草稿会话", status: "active" as const, summary: "", updated_at: "2026-10-08T00:00:00Z" };
  const { result } = renderHook(() =>
    useWorkspaceConversations({
      appRoute: { section: "chat", conversationId: 1 },
      navigateRoute: vi.fn(),
      userEmail: "user@example.test",
      fetchJson,
      setActiveView: vi.fn(),
      setErrorMessage,
      setNoticeMessage: vi.fn()
    })
  );

  act(() => {
    result.current.composerDrafts.set(1, "尚未发送的草稿");
    result.current.persistComposerDrafts();
  });

  await act(async () => {
    await result.current.removeConversation(target);
  });
  expect(result.current.composerDrafts.get(1)).toBe("尚未发送的草稿");
  expect(localStorage.getItem("tuantuan-composer-drafts:user@example.test")).toContain("尚未发送的草稿");
  expect(setErrorMessage).toHaveBeenCalledWith("网络异常");

  await act(async () => {
    await result.current.removeConversation(target);
  });
  expect(result.current.composerDrafts.has(1)).toBe(false);
  expect(localStorage.getItem("tuantuan-composer-drafts:user@example.test") ?? "").not.toContain("尚未发送的草稿");
});

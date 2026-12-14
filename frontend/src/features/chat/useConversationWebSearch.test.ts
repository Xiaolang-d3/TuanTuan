import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useConversationWebSearch } from "./useConversationWebSearch";

const user = { id: 7, email: "test@example.test" };
const base = "/test-api";

beforeEach(() => localStorage.clear());
afterEach(cleanup);

it("restores a legacy grant as smart and persists restrictions per conversation", () => {
  localStorage.setItem(`tuantuan-conversation-web-search:${JSON.stringify([base, user.id, 1])}`, "true");
  const { result, rerender, unmount } = renderHook((id: number) => useConversationWebSearch(base, user, id), { initialProps: 1 });
  expect(result.current.options).toMatchObject({ enabled: true, strategy: "auto" });
  const options = { ...result.current.options, strategy: "required" as const, time_range: "month" as const, include_domains: ["example.org"] };
  act(() => result.current.setOptions(options));
  rerender(2);
  expect(result.current.enabled).toBe(false);
  unmount();
  const restored = renderHook(() => useConversationWebSearch(base, user, 1));
  expect(restored.result.current.options).toEqual(options);
  act(() => restored.result.current.setEnabled(false));
  expect(restored.result.current.options.enabled).toBe(false);
});

it("isolates conversations, accounts and servers and restores a saved choice after remount", () => {
  const initialProps = { apiBase: base, account: user, id: 1 };
  const { result, rerender, unmount } = renderHook(({ apiBase, account, id }) => useConversationWebSearch(apiBase, account, id), { initialProps });
  expect(result.current.enabled).toBe(false);
  act(() => result.current.setEnabled(true));
  expect(result.current.enabled).toBe(true);
  rerender({ ...initialProps, id: 2 });
  expect(result.current.enabled).toBe(false);
  rerender({ ...initialProps, account: { ...user, id: 8 } });
  expect(result.current.enabled).toBe(false);
  rerender({ ...initialProps, apiBase: "/other" });
  expect(result.current.enabled).toBe(false);
  rerender({ ...initialProps, account: { ...user, email: "renamed@example.test" } });
  expect(result.current.enabled).toBe(true);
  unmount();
  const remounted = renderHook(() => useConversationWebSearch(base, user, 1));
  expect(remounted.result.current.enabled).toBe(true);
  act(() => remounted.result.current.setEnabled(false));
  expect(remounted.result.current.enabled).toBe(false);
});

it("updates the active choice when another tab turns it off", () => {
  const { result } = renderHook(() => useConversationWebSearch(base, user, 1));
  act(() => result.current.setEnabled(true));
  expect(result.current.enabled).toBe(true);
  const key = localStorage.key(0)!;
  act(() => {
    localStorage.setItem(key, "false");
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: "false", storageArea: localStorage }));
  });
  expect(result.current.enabled).toBe(false);
});

it("sets a new conversation choice before selecting it without changing the current conversation", () => {
  const { result, rerender } = renderHook(({ id }) => useConversationWebSearch(base, user, id), { initialProps: { id: 1 } });
  act(() => result.current.setEnabled(true, 2));
  expect(result.current.enabled).toBe(false);
  rerender({ id: 2 });
  expect(result.current.enabled).toBe(true);
});

it("caches localStorage reads per key across re-renders and clears cache on storage clear event", () => {
  const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
  const { result, rerender } = renderHook(
    ({ id }: { id: number }) => useConversationWebSearch(base, user, id),
    { initialProps: { id: 1 } }
  );
  expect(result.current.enabled).toBe(false);
  expect(getItemSpy).toHaveBeenCalledTimes(1);

  rerender({ id: 1 });
  rerender({ id: 1 });
  expect(getItemSpy).toHaveBeenCalledTimes(1);

  act(() => result.current.setEnabled(true));
  expect(result.current.enabled).toBe(true);
  rerender({ id: 1 });
  expect(getItemSpy).toHaveBeenCalledTimes(1);

  act(() => {
    localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null, storageArea: localStorage }));
  });
  expect(result.current.enabled).toBe(false);
  expect(getItemSpy).toHaveBeenCalledTimes(2);
  getItemSpy.mockRestore();
});

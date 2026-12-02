import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { createApiClient } from "../../api/client";
import { useLibrary } from "./useLibrary";

afterEach(cleanup);

function setup() {
  const fetchJson = vi.fn(async (path: string, _init?: RequestInit): Promise<unknown> => {
    if (path === "/library") return { profile: null, facts: [], sources: [], collections: [], folders: [] };
    if (path === "/library/sources/import") return { results: [{ ok: true, filename: "test.txt", source: { id: 7 } }] };
    return { source: { id: 7 } };
  });
  const hook = renderHook(() => useLibrary({
    fetchJson: fetchJson as unknown as ReturnType<typeof createApiClient>, apiBase: "/api", accessToken: "test-token",
    setErrorMessage: vi.fn(), setNoticeMessage: vi.fn()
  }));
  return { fetchJson, ...hook };
}

it("archives uploads by default and associates new files with the selected topic", async () => {
  const { result, fetchJson } = setup();
  await act(() => result.current.importLibraryFiles([new File(["资料"], "test.txt")], null, 10));
  const request = fetchJson.mock.calls.find(([path]) => path === "/library/sources/import")!;
  const form = (request[1] as RequestInit).body as FormData;
  expect(form.get("enabled")).toBe("false");
  expect(form.get("privacy_mode")).toBe("redacted");
  expect(fetchJson).toHaveBeenCalledWith("/library/collections/10/sources", expect.objectContaining({ body: JSON.stringify({ source_ids: [7], action: "add" }) }));
});

it("archives new notes without automatically granting long-term use", async () => {
  const { result, fetchJson } = setup();
  await act(() => result.current.createPastedSource("笔记", "资料正文", "redacted", null, 10));
  expect(fetchJson).toHaveBeenCalledWith("/library/sources", expect.objectContaining({ body: JSON.stringify({ title: "笔记", content: "资料正文", privacy_mode: "redacted", enabled: false }) }));
  expect(fetchJson).toHaveBeenCalledWith("/library/collections/10/sources", expect.objectContaining({ body: JSON.stringify({ source_ids: [7], action: "add" }) }));
});

it("applies persisted review results and keeps failed reviews pending", async () => {
  const { result, fetchJson } = setup();
  const fact = { id: 21, category: "knowledge", statement: "阅读偏好", status: "pending" };
  const second = { ...fact, id: 22, statement: "每周总结" };
  fetchJson.mockResolvedValueOnce({ profile: null, facts: [fact, second], sources: [], collections: [], folders: [] });
  await act(() => result.current.refreshLibrary());
  fetchJson.mockRejectedValueOnce(new Error("网络错误"));
  await expect(result.current.reviewFact(21, "confirm")).rejects.toThrow("网络错误");
  expect(result.current.pendingKnowledge.map((item) => item.id)).toEqual([21, 22]);
  const accepted = { ...fact, status: "confirmed", statement: "已保存的阅读偏好" };
  fetchJson.mockResolvedValueOnce(accepted);
  await act(() => result.current.reviewFact(21, "confirm"));
  expect(result.current.confirmedKnowledge).toEqual([accepted]);
  fetchJson.mockResolvedValueOnce({ ...second, status: "disputed" });
  await act(() => result.current.reviewFact(22, "reject"));
  expect(result.current.pendingKnowledge).toEqual([]);
  expect(result.current.confirmedKnowledge).toEqual([accepted]);
  expect(fetchJson).toHaveBeenCalledWith("/library/facts/22/review", expect.objectContaining({ method: "POST", body: JSON.stringify({ action: "reject" }) }));
});

it("preserves confirmed order and refreshes a snapshot that predates review", async () => {
  const { result, fetchJson } = setup();
  const pending = { id: 1, category: "knowledge", statement: "早期提案", status: "pending" };
  const confirmed = { ...pending, status: "confirmed" };
  const newer = { ...confirmed, id: 2 };
  const before = { profile: null, facts: [pending, newer], sources: [] };
  fetchJson.mockResolvedValueOnce(before);
  await act(() => result.current.refreshLibrary());

  let finishRead!: (value: typeof before) => void;
  fetchJson.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
  const refresh = result.current.refreshLibrary();
  fetchJson.mockResolvedValueOnce(confirmed);
  await act(() => result.current.reviewFact(1, "confirm"));
  expect(result.current.confirmedKnowledge.map((fact) => fact.id)).toEqual([2, 1]);

  const newlyProposed = { ...pending, id: 3 };
  fetchJson.mockResolvedValueOnce({ ...before, facts: [newlyProposed, newer, confirmed] });
  await act(async () => { finishRead(before); await refresh; });
  expect(result.current.pendingKnowledge.map((fact) => fact.id)).toEqual([3]);
  expect(result.current.confirmedKnowledge.map((fact) => fact.id)).toEqual([2, 1]);
});

it("creates a collection with file references in one request", async () => {
  const { result, fetchJson } = setup();
  await act(() => result.current.createLibraryCollection("阅读", [7]));
  expect(fetchJson).toHaveBeenCalledWith("/library/collections", expect.objectContaining({ body: JSON.stringify({ name: "阅读", source_ids: [7] }) }));
  expect(fetchJson.mock.calls.map(([path]) => path)).toEqual(["/library/collections", "/library"]);
});

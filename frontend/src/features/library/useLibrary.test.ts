import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { createApiClient } from "../../api/client";
import { useLibrary } from "./useLibrary";

afterEach(cleanup);

function setup() {
  const setErrorMessage = vi.fn();
  const setNoticeMessage = vi.fn();
  const fetchJson = vi.fn(async (path: string, _init?: RequestInit): Promise<unknown> => {
    if (path === "/library") return { profile: null, facts: [], sources: [], collections: [], folders: [] };
    if (path === "/library/sources/import") return { results: [{ ok: true, filename: "test.txt", source: { id: 7 } }] };
    return { source: { id: 7 } };
  });
  const hook = renderHook(() => useLibrary({
    fetchJson: fetchJson as unknown as ReturnType<typeof createApiClient>, apiBase: "/api", accessToken: "test-token",
    setErrorMessage, setNoticeMessage
  }));
  return { fetchJson, setErrorMessage, setNoticeMessage, ...hook };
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

it("creates, edits, retracts and merges knowledge items in place", async () => {
  const { result, fetchJson, setNoticeMessage } = setup();
  const created = { id: 31, category: "knowledge", statement: "每周复盘一次", status: "confirmed" as const };
  fetchJson.mockResolvedValueOnce(created);
  await act(() => result.current.createKnowledgeItem({ statement: "每周复盘一次", status: "confirmed" }));
  expect(fetchJson).toHaveBeenCalledWith("/library/facts", expect.objectContaining({
    method: "POST",
    body: JSON.stringify({ statement: "每周复盘一次", status: "confirmed", restore_existing: true })
  }));
  expect(result.current.confirmedKnowledge).toEqual([created]);
  expect(setNoticeMessage).toHaveBeenCalledWith("已新增知识条目");

  setNoticeMessage.mockClear();
  const setErrorMessage = vi.fn();
  const errorHook = renderHook(() => useLibrary({
    fetchJson: fetchJson as unknown as ReturnType<typeof createApiClient>, apiBase: "/api", accessToken: "test-token",
    setErrorMessage, setNoticeMessage
  }));
  fetchJson.mockResolvedValueOnce({ ...created, id: 35, status: "retracted" });
  await act(() => errorHook.result.current.createKnowledgeItem({ statement: "已撤回条目", status: "confirmed" }));
  expect(setNoticeMessage).not.toHaveBeenCalled();
  expect(setErrorMessage).toHaveBeenCalledWith(expect.stringContaining("已撤回"));

  const updated = { ...created, statement: "每周五复盘一次" };
  fetchJson.mockResolvedValueOnce(updated);
  await act(() => result.current.editKnowledgeItem(31, { statement: "每周五复盘一次" }));
  expect(result.current.confirmedKnowledge).toEqual([updated]);
  expect(fetchJson).toHaveBeenCalledWith("/library/facts/31", expect.objectContaining({
    method: "PATCH",
    body: JSON.stringify({ statement: "每周五复盘一次" })
  }));

  fetchJson.mockResolvedValueOnce({ ...updated, status: "retracted" });
  await act(() => result.current.retractKnowledgeItem(31));
  expect(result.current.confirmedKnowledge).toEqual([]);
  expect(fetchJson).toHaveBeenCalledWith("/library/facts/31/retract", expect.objectContaining({ method: "POST" }));

  fetchJson.mockResolvedValueOnce({ id: 32, category: "knowledge", statement: "目标条目", status: "confirmed" });
  fetchJson.mockResolvedValueOnce({ profile: null, facts: [{ id: 32, category: "knowledge", statement: "目标条目", status: "confirmed" }], sources: [], collections: [], folders: [] });
  await act(() => result.current.mergeKnowledgeItems(31, 32));
  expect(fetchJson).toHaveBeenCalledWith("/library/facts/31/merge", expect.objectContaining({
    method: "POST",
    body: JSON.stringify({ target_fact_id: 32 })
  }));
});

it("imports knowledge files and creates knowledge texts with enabled=true", async () => {
  const { result, fetchJson, setErrorMessage } = setup();
  await act(() => result.current.importKnowledgeFiles([new File(["知识正文"], "kb.md")], 10));
  const importCall = fetchJson.mock.calls.find(([path]) => path === "/library/sources/import")!;
  const form = (importCall[1] as RequestInit).body as FormData;
  expect(form.get("enabled")).toBe("true");
  expect(fetchJson).toHaveBeenCalledWith("/library/collections/10/sources", expect.objectContaining({
    body: JSON.stringify({ source_ids: [7], action: "add" })
  }));

  await act(() => result.current.createKnowledgeText("知识文本", "正文内容", "redacted", 10));
  expect(fetchJson).toHaveBeenCalledWith("/library/sources", expect.objectContaining({
    body: JSON.stringify({ title: "知识文本", content: "正文内容", privacy_mode: "redacted", enabled: true })
  }));

  fetchJson.mockResolvedValueOnce({
    results: [
      { ok: true, filename: "ok.md", source: { id: 8 } },
      { ok: false, filename: "empty.pdf", error: "该文件没有可检索文字，请先补充正文" }
    ]
  });
  await act(() => result.current.importKnowledgeFiles([new File(["a"], "ok.md"), new File(["b"], "empty.pdf")]));
  expect(setErrorMessage).toHaveBeenCalledWith(expect.stringContaining("1 个文件已加入知识库，1 个失败：empty.pdf（该文件没有可检索文字，请先补充正文）"));
});

it("searches knowledge base and transfers conversation attachments explicitly", async () => {
  const { result, fetchJson, setNoticeMessage } = setup();
  fetchJson.mockResolvedValueOnce({ query: "测试", chunks: [], facts: [] });
  await act(() => result.current.searchKnowledgeBase("测试", 5, 12));
  expect(fetchJson).toHaveBeenCalledWith("/library/knowledge/search?q=%E6%B5%8B%E8%AF%95&limit=12&collection_id=5");

  fetchJson.mockResolvedValueOnce({ source: { id: 9, enabled: false }, reused: false });
  await act(() => result.current.saveAttachmentToFiles("att-1"));
  expect(fetchJson).toHaveBeenCalledWith("/attachments/att-1/save-to-library", expect.objectContaining({
    method: "POST",
    body: JSON.stringify({ enabled: false })
  }));
  expect(setNoticeMessage).toHaveBeenCalledWith("已保存到我的文件");

  fetchJson.mockResolvedValueOnce({ source: { id: 9, enabled: true }, reused: true });
  await act(() => result.current.addAttachmentToKnowledgeBase("att-1"));
  expect(fetchJson).toHaveBeenCalledWith("/attachments/att-1/save-to-library", expect.objectContaining({
    method: "POST",
    body: JSON.stringify({ enabled: true })
  }));
  expect(setNoticeMessage).toHaveBeenCalledWith("已加入知识库");
});

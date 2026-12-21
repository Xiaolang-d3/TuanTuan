import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { usePageMemory } from "./pageMemory";

afterEach(() => { cleanup(); sessionStorage.clear(); });

it("刷新只恢复当前账号的浏览记录，清除后仍保留草稿", () => {
  const first = renderHook(() => usePageMemory("A"));
  const memory = first.result.current.memory;
  memory.set("files.query", "西湖");
  memory.set("recent.chat", [3]);
  memory.set("live.desk.3", memory);
  memory.set("works.snapshot", { title: "旧快照" });
  memory.set("works.snapshot.v2", { created: 1, response: { items: [] } });
  window.dispatchEvent(new Event("pagehide"));
  first.unmount();
  const next = renderHook(scope => usePageMemory(scope), { initialProps: "B" });
  expect(next.result.current.memory.size).toBe(0);
  next.rerender("A");
  expect([...next.result.current.memory]).toEqual([["files.query", "西湖"], ["recent.chat", [3]]]);
  localStorage.setItem("tuantuan:workbench:test", "原草稿");
  next.result.current.clear();
  expect(sessionStorage.length).toBe(0);
  expect(localStorage.getItem("tuantuan:workbench:test")).toBe("原草稿");
  localStorage.removeItem("tuantuan:workbench:test");
});

it("损坏的恢复记录不阻塞进入工作区", () => {
  sessionStorage.setItem("tuantuan:page-memory:v1:A", "{");
  expect(renderHook(() => usePageMemory("A")).result.current.memory.size).toBe(0);
  sessionStorage.setItem("tuantuan:page-memory:v1:B", JSON.stringify([["recent.chat", 4], ["chat.count.3", -1], ["files.query", "行程"]]));
  expect([...renderHook(() => usePageMemory("B")).result.current.memory]).toEqual([["files.query", "行程"]]);
});

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceFileLoaderContext, WorkspaceFiles, writtenWorkspaceFiles } from "./WorkspaceFiles";
import type { AgentRunResult } from "./types";

afterEach(cleanup);

function agent(events: AgentRunResult["events"]): AgentRunResult {
  return { provider: "test", platform: "test", rounds: 1, status: "done", events };
}

const event = (tool_name: string, status: string, path?: unknown) => ({
  round: 1, tool_call_id: `${tool_name}-${String(path)}`, tool_name, status, message: "", data: { path },
});

it("只列出成功写入或修改的文件，并按路径去重", () => {
  expect(writtenWorkspaceFiles(agent([
    event("write_file", "done", "报告/总结.md"),
    event("read_file", "done", "data.csv"),
    event("edit_file", "done", "报告/总结.md"),
    event("write_file", "failed", "失败.md"),
    event("edit_file", "done", 3),
    event("write_file", "done", "data.csv"),
  ]))).toEqual(["报告/总结.md", "data.csv"]);
  expect(writtenWorkspaceFiles(undefined)).toEqual([]);
});

it("点击文件按工作区路径下载，失败时提示", async () => {
  const load = vi.fn().mockResolvedValueOnce(new Blob(["# 总结"])).mockRejectedValueOnce(new Error("404"));
  const createObjectURL = vi.fn(() => "blob:file");
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
  render(<WorkspaceFileLoaderContext.Provider value={load}>
    <WorkspaceFiles agent={agent([event("write_file", "done", "报告/总结.md")])} />
  </WorkspaceFileLoaderContext.Provider>);

  const button = screen.getByRole("button", { name: "下载 报告/总结.md" });
  fireEvent.click(button);
  await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
  expect(load).toHaveBeenCalledWith("报告/总结.md");

  fireEvent.click(button);
  expect(await screen.findByRole("alert")).toHaveTextContent("无法下载 报告/总结.md");
  vi.unstubAllGlobals();
});

it("没有下载能力或没有写入文件时不渲染", () => {
  const { container, rerender } = render(<WorkspaceFiles agent={agent([event("write_file", "done", "a.md")])} />);
  expect(container).toBeEmptyDOMElement();
  rerender(<WorkspaceFileLoaderContext.Provider value={vi.fn()}><WorkspaceFiles agent={agent([])} /></WorkspaceFileLoaderContext.Provider>);
  expect(container).toBeEmptyDOMElement();
});

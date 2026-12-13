import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatWorkbench } from "./ChatWorkbench";
import { answerBody, checkpoint, documentItem, loadDraft, type WorkItem } from "./workbench";
import type { ChatMessage } from "./types";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

function setup(item: WorkItem = documentItem(2, "原文")) {
  const onSend = vi.fn(async (_content: string) => true);
  const view = (messages: ChatMessage[], scope = "test") => <ChatWorkbench key={scope} item={item} items={[item]} onDismiss={vi.fn()} scope={scope}
    visible services={{ messages, onSend, chatBusy: false }} onOpen={vi.fn()} onClose={vi.fn()} insert={vi.fn()} />;
  const { rerender, unmount } = render(view([]));
  function reply(content: string, prompt = onSend.mock.calls[0][0]) {
    rerender(view([{ id: 3, role: "user", content: prompt, created_at: "" }, { id: 4, role: "assistant", content, created_at: "" }]));
  }
  return { onSend, reply, unmount, switchScope: () => rerender(view([], "other")) };
}

function send() {
  fireEvent.change(screen.getByLabelText("修改要求"), { target: { value: "精简" } });
  fireEvent.click(screen.getByLabelText("发送修改要求"));
}

it("keeps markdown code intact and strips only trailing choices", () => {
  const code = "~~~js\nfoo()\n~~~";
  expect(answerBody(code + "\n\n~~~choices\n{}\n~~~")).toBe(code);
  expect(answerBody(code)).toBe(code);
  expect(answerBody("~~~choices\n{}\n~~~\n正文")).toContain("正文");
});

it("ignores malformed drafts and limits distinct restore points", () => {
  localStorage.setItem("draft", "{");
  const original = loadDraft("draft", "原文");
  expect(original.text).toBe("原文");
  const result = Array.from({ length: 12 }).reduce<typeof original>((d, _, i) => checkpoint(d, String(i)), original);
  expect(result.versions).toHaveLength(8);
  expect(checkpoint(checkpoint(result)).versions[1]).toBe("10");
});

it("flushes on conversation change and isolates drafts", () => {
  const first = setup();
  fireEvent.change(screen.getByLabelText("工作台正文"), { target: { value: "草稿" } });
  first.switchScope();
  expect(screen.getByLabelText("工作台正文")).toHaveValue("原文");
  first.unmount();
  setup();
  expect(screen.getByLabelText("工作台正文")).toHaveValue("草稿");
});

it("only sends selected text and applies the proposal after confirmation", () => {
  const { reply, onSend } = setup(documentItem(2, "保留前文，替换此段。"));
  const editor = screen.getByLabelText<HTMLTextAreaElement>("工作台正文");
  editor.focus();
  editor.setSelectionRange(5, 9);
  fireEvent.select(editor);
  send();
  expect(onSend.mock.calls[0][0]).not.toContain("保留前文");
  reply("更新");
  expect(editor).toHaveValue("保留前文，更新。");
  expect(editor).toHaveAttribute("readonly");
  fireEvent.click(screen.getByText("查看当前"));
  expect(editor).toHaveValue("保留前文，替换此段。");
  fireEvent.click(screen.getByText("应用"));
  expect(editor).toHaveValue("保留前文，更新。");
  fireEvent.click(screen.getByLabelText("版本记录"));
  fireEvent.click(screen.getByText("恢复原文"));
  expect(editor).toHaveValue("保留前文，替换此段。");
});

it("does not mistake a normal response for a proposal", () => {
  const { reply } = setup();
  send();
  reply("普通回答", "另一个问题");
  expect(screen.queryByText("应用")).toBeNull();
});

it("blocks stale suggestions after manual changes", () => {
  const { reply } = setup();
  send();
  fireEvent.change(screen.getByLabelText("工作台正文"), { target: { value: "正在修改" } });
  reply("候选");
  expect(screen.getByText("应用")).toBeDisabled();
  fireEvent.click(screen.getByText("放弃"));
  expect(screen.getByLabelText("工作台正文")).toHaveValue("正在修改");
});

it("keeps a malformed table response out of the editor", () => {
  const { reply } = setup({ id: "t", kind: "table", title: "预算", text: "项目\t预算\n餐饮\t300" });
  fireEvent.click(screen.getByText("添加列"));
  fireEvent.click(screen.getByText("添加行"));
  expect(screen.getByLabelText("第 3 行第 3 列")).toHaveValue("");
  send();
  reply("项目\t预算\n缺少列");
  expect(screen.getByRole("status")).toHaveTextContent("格式不符");
  expect(screen.getByLabelText("第 2 行第 2 列")).toHaveValue("300");
});

it("isolates edited HTML and blocks scripts and external requests", () => {
  setup({ kind: "code", language: "html", text: "<h1>Hello</h1>", title: "a.html", id: "code" });
  fireEvent.click(screen.getByText("预览"));
  const frame = screen.getByTitle("网页预览");
  expect(frame).toHaveAttribute("sandbox", "");
  expect(frame.getAttribute("srcdoc")).toContain("default-src 'none'");
  expect(frame.getAttribute("srcdoc")).toContain("<h1>Hello</h1>");
});

it("preserves unsupported document content when returning to source", async () => {
  const original = "# 图片\n\n![示例](https://example.invalid/img.png)\n\n<aside>注释</aside>";
  setup(documentItem(3, original));
  fireEvent.click(screen.getByText("富文本"));
  fireEvent.click(await screen.findByText("返回源码", {}, { timeout: 4000 }));
  expect(screen.getByLabelText("工作台正文")).toHaveValue(original);
});

it("updates the outline when headings are changed without interpreting fenced lines", () => {
  setup(documentItem(3, "标题\n===\n\n~~~\n## 代码\n~~~"));
  fireEvent.click(screen.getByLabelText("文档大纲"));
  expect(screen.getByRole("button", { name: "标题" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "代码" })).toBeNull();
  fireEvent.change(screen.getByLabelText("工作台正文"), { target: { value: "## 新标题\n\n正文" } });
  expect(screen.getByRole("button", { name: "新标题" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "标题" })).toBeNull();
});

it("sends the id of the closed tab without changing a different draft", () => {
  const doc = documentItem(5, "文档");
  const note = documentItem(0, "");
  const onDismiss = vi.fn();
  const onOpen = vi.fn();
  render(<ChatWorkbench item={doc} items={[doc, note]} scope="tabs" visible
    services={{ messages: [], onSend: vi.fn(), chatBusy: false }} onOpen={onOpen} onDismiss={onDismiss} onClose={vi.fn()} insert={vi.fn()} />);
  fireEvent.click(screen.getByRole("tab", { name: "对话笔记" }));
  expect(onOpen).toHaveBeenCalledWith(note);
  fireEvent.click(screen.getByLabelText("关闭标签 对话笔记"));
  expect(onDismiss).toHaveBeenCalledWith(note.id);
  expect(screen.getByRole("textbox", { name: "工作台正文" })).toHaveValue("文档");
});

it("preserves surrounding whitespace and does not send unselected content", () => {
  const { reply, onSend } = setup(documentItem(4, "标题\n\n旧内容\n\n结束"));
  const editor = screen.getByLabelText<HTMLTextAreaElement>("工作台正文");
  editor.focus();
  editor.setSelectionRange(2, 9);
  fireEvent.select(editor);
  fireEvent.click(screen.getByText("精简"));
  expect(onSend.mock.calls[0][0]).toMatch(/\n\n旧内容$/);
  reply("新内容");
  fireEvent.click(screen.getByText("应用"));
  expect(editor).toHaveValue("标题\n\n新内容\n\n结束");
});

it("keeps accepted changes when dismissing the remaining edits and supports redo", () => {
  const { reply } = setup(documentItem(5, "甲\n\n乙\n\n丙"));
  send();
  reply("新甲\n\n新乙\n\n新丙");
  fireEvent.click(screen.getAllByText("接受")[1]);
  fireEvent.click(screen.getByText("放弃"));
  expect(screen.getByLabelText("工作台正文")).toHaveValue("甲\n\n新乙\n\n丙");
  fireEvent.click(screen.getByLabelText("撤销审阅"));
  fireEvent.click(screen.getByLabelText("重做审阅"));
  expect(screen.getByLabelText("工作台正文")).toHaveValue("甲\n\n新乙\n\n丙");
});

it("shows code repairs as literal text and retains the previous draft after accepting", () => {
  const item: WorkItem = { kind: "code", language: "html", text: "<h1>旧标题</h1>", title: "index.html", id: "code" };
  const view = setup(item);
  send();
  view.reply("~~~html\n<h1>新标题</h1>\n~~~");
  const diff = screen.getByRole("region", { name: "逐段对比" });
  expect(diff.querySelector("del")).toHaveTextContent(item.text);
  expect(diff.querySelector("ins")).toHaveTextContent("<h1>新标题</h1>");
  expect(diff.querySelector("h1")).toBeNull();
  fireEvent.click(screen.getByText("应用"));
  view.unmount();
  setup(item);
  fireEvent.click(screen.getByText("预览"));
  expect(screen.getByTitle("网页预览").getAttribute("srcdoc")).toContain("<h1>新标题</h1>");
  fireEvent.click(screen.getByLabelText("版本记录"));
  fireEvent.click(screen.getByText("恢复原文"));
  fireEvent.click(screen.getByText("编辑"));
  fireEvent.click(screen.getByText("预览"));
  expect(screen.getByTitle("网页预览").getAttribute("srcdoc")).toContain(item.text);
});

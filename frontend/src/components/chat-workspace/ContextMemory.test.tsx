import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { MemoryOverview } from "../../types";
import { ContextMemory } from "./ContextMemory";

afterEach(cleanup);

const options = { pause_memory: false, compact: true, excluded_turns: [2], excluded_attachments: [], excluded_memories: [9] };
const item = { id: 7, kind: "preference" as const, summary: "喜欢步行", source_conversation_id: 3, created_at: "", updated_at: "" };
const memory: MemoryOverview = {
  enabled: true, items: [item, { ...item, id: 8, summary: "无关记忆" }],
  rules: [{ id: 7, rule: "个人规则", enabled: true, created_at: "", updated_at: "" }]
};
const props = { ids: [7], options, onLoadMemory: async () => memory };

it("按需只读命中记忆，暂停和恢复只更新本会话的排除列表", async () => {
  const change = vi.fn();
  const onLoadMemory = vi.fn(props.onLoadMemory);
  const view = render(<ContextMemory {...props} onLoadMemory={onLoadMemory} change={change} />);
  expect(onLoadMemory).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("相关记忆 · 1 条"));
  expect(await screen.findByText("喜欢步行")).toBeVisible();
  expect(screen.queryByText(/无关记忆|个人规则/)).toBeNull();
  fireEvent.click(screen.getByText("暂停此条"));
  const muted = { ...options, excluded_memories: [9, 7] };
  expect(change).toHaveBeenCalledWith(muted, "已暂停此条记忆");
  view.rerender(<ContextMemory {...props} options={muted} change={change} />);
  fireEvent.click(screen.getByText("恢复使用"));
  expect(change).toHaveBeenLastCalledWith(options, "已恢复此条记忆");
  view.rerender(<ContextMemory {...props} options={{ ...options, pause_memory: true }} change={change} />);
  expect(screen.getByText("暂停此条").closest("button")).toBeDisabled();
});

it("恢复单条记忆时清除对应的本轮标记，保留其他排除", async () => {
  const change = vi.fn();
  const initial = { ...options, excluded_memories: [9, 7], once: { turn_ids: [2], memory_ids: [7, 9] } };
  render(<ContextMemory {...props} options={initial} change={change} />);
  fireEvent.click(screen.getByText("相关记忆 · 1 条"));
  fireEvent.click(await screen.findByText("恢复使用"));
  expect(change.mock.calls[0][0]).toEqual({ ...options, once: { turn_ids: [2], memory_ids: [9] } });
});

it("记忆排除满额时仍可恢复已有条目", async () => {
  const excluded_memories = Array.from({ length: 500 }, (_, i) => i + 8);
  render(<ContextMemory {...props} ids={[7, 8]} options={{ ...options, excluded_memories }} change={vi.fn()} />);
  fireEvent.click(screen.getByText("相关记忆 · 2 条"));
  expect((await screen.findByText("暂停此条")).closest("button")).toBeDisabled();
  expect(screen.getByText("恢复使用").closest("button")).toBeEnabled();
});

it("切换回答时移除上一次的删除确认并重新读取命中记忆", async () => {
  const onDeleteMemory = vi.fn();
  const view = render(<ContextMemory {...props} onDeleteMemory={onDeleteMemory} />);
  fireEvent.click(screen.getByText("相关记忆 · 1 条"));
  fireEvent.click(await screen.findByText("删除"));
  view.rerender(<ContextMemory {...props} ids={[8]} onDeleteMemory={onDeleteMemory} />);
  expect(screen.queryByText("确认删除")).toBeNull();
  expect(screen.queryByText(item.summary)).toBeNull();
  fireEvent.click(screen.getByText("相关记忆 · 1 条"));
  expect(await screen.findByText("删除")).toBeVisible();
  expect(onDeleteMemory).not.toHaveBeenCalled();
});

it("编辑失败保留草稿，确认保存后展示服务端脱敏的内容", async () => {
  const onEditMemory = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValue(undefined);
  const onLoadMemory = vi.fn(props.onLoadMemory).mockResolvedValueOnce(memory)
    .mockResolvedValue({ ...memory, items: [{ ...item, summary: "脱敏后的内容" }] });
  render(<ContextMemory {...props} onLoadMemory={onLoadMemory} onEditMemory={onEditMemory} />);
  fireEvent.click(screen.getByText("相关记忆 · 1 条"));
  fireEvent.click(await screen.findByText("编辑"));
  const field = screen.getByRole("textbox", { name: "记忆内容" });
  expect(field).toHaveValue(item.summary);
  fireEvent.change(field, { target: { value: "   " } });
  expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
  fireEvent.change(field, { target: { value: " 新内容 " } });
  fireEvent.click(screen.getByText("保存"));
  expect(await screen.findByRole("alert")).toHaveTextContent(/保存失败/);
  expect(field).toHaveValue(" 新内容 ");
  fireEvent.click(screen.getByText("保存"));
  expect(onEditMemory).toHaveBeenLastCalledWith(7, "新内容");
  expect(await screen.findByText("脱敏后的内容")).toBeVisible();
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("删除需二次确认，取消不提交，失败可重试，成功后条目不可用", async () => {
  const onDeleteMemory = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValue(undefined);
  render(<ContextMemory {...props} onDeleteMemory={onDeleteMemory} />);
  fireEvent.click(screen.getByText("相关记忆 · 1 条"));
  fireEvent.click(await screen.findByText("删除"));
  fireEvent.click(screen.getByText("取消"));
  expect(onDeleteMemory).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("删除"));
  fireEvent.click(screen.getByText("确认删除"));
  expect(await screen.findByRole("alert")).toHaveTextContent(/删除失败/);
  expect(screen.getByText(item.summary)).toBeVisible();
  fireEvent.click(screen.getByText("确认删除"));
  expect(onDeleteMemory).toHaveBeenLastCalledWith(7);
  expect(await screen.findByText("此记忆已不可用")).toBeVisible();
  expect(screen.queryByText(item.summary)).toBeNull();
});

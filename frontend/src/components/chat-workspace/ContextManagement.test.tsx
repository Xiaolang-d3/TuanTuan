import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatContextOptions, ChatMessage } from "../../features/chat/types";
import { ContextManagement } from "./ContextManagement";

const options: ChatContextOptions = { compact: false, pause_memory: false, excluded_turns: [], excluded_attachments: [] };
const chats = [{ id: 7, title: "展览计划" }, { id: 8, title: "交通安排" }];
const change = vi.fn();
const props = { options, change, reset: vi.fn() };
function message(id: number, content: string, role: ChatMessage["role"] = "user"): ChatMessage {
  return { id, content, role, created_at: "2026-01-01" };
}
const messages = [message(1, "展期"), message(2, "六月开幕", "assistant"), message(3, "A区开放", "assistant"), message(4, "A区交通")];

afterEach(() => { cleanup(); vi.clearAllMocks(); });

it.each([
  ["批量固定", [15, 1, 4], [16]],
  ["批量排除", [15], [16, 1, 4]],
  ["批量恢复默认", [15], [16]]
] as const)("搜索全部提问和回答，%s 仅提交一次且保留其他偏好", (action, pinned_turns, excluded_turns) => {
  const initial = { ...options, pinned_turns: [15, 1], excluded_turns: [16, 4], history_until: 30 };
  render(<ContextManagement {...props} options={initial} messages={[...messages,
    ...Array.from({ length: 10 }, (_, i) => message(10 + i, `其他${i}`))]} />);
  expect(screen.queryByText("展期")).toBeNull();
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: " a区 " } });
  expect(screen.getByText("展期")).toBeVisible();
  expect(screen.queryByText("其他9")).toBeNull();
  fireEvent.click(screen.getByText("全选匹配"));
  fireEvent.click(screen.getByText(action));
  expect(change).toHaveBeenCalledTimes(1);
  expect(change).toHaveBeenCalledWith({ ...initial, pinned_turns, excluded_turns }, expect.stringContaining("2 轮"));
  fireEvent.keyDown(search, { key: "Escape" });
  expect(search).toHaveValue("");
  expect(screen.getByText("其他9")).toBeVisible();
});

it.each([["固定", "pinned_turns", 20], ["排除", "excluded_turns", 500]] as const)("%s 达到上限时禁止新增，允许取消和恢复", (mode, field, limit) => {
  const full = { ...options, [field]: [1, ...Array.from({ length: limit - 1 }, (_, i) => i + 10)] };
  render(<ContextManagement {...props} messages={messages} options={full} />);
  expect(screen.getByText(mode)).toBeDisabled();
  fireEvent.click(screen.getByLabelText("选择展期"));
  fireEvent.click(screen.getByLabelText("选择A区交通"));
  expect(screen.getByRole("button", { name: `批量${mode}` })).toBeDisabled();
  expect(change).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(`已${mode}`));
  expect(change.mock.calls[0][0][field]).toHaveLength(limit - 1);
});

it("恢复全部记忆时清除本轮记忆标记，保留临时排除的问答", () => {
  const initial = { ...options, excluded_turns: [1], excluded_memories: [7, 9], once: { turn_ids: [1], memory_ids: [7] } };
  render(<ContextManagement {...props} messages={messages} options={initial} />);
  fireEvent.click(screen.getByText(/恢复全部已暂停记忆/));
  expect(change.mock.calls[0][0]).toMatchObject({ excluded_memories: [], once: { turn_ids: [1], memory_ids: [] } });
});

it("文档排除满额时仍可恢复已有条目", () => {
  const excluded_attachments = Array.from({ length: 500 }, (_, i) => String(i));
  const attachments = ["0", "500"].map(id => ({ id, kind: "document" as const, parse_status: "parsed" as const, original_filename: `文件${id}` }));
  render(<ContextManagement {...props} messages={[{ ...messages[0], payload: { attachments } }]} options={{ ...options, excluded_attachments }} />);
  expect(screen.getByLabelText("文件500")).toBeDisabled();
  expect(screen.getByLabelText("文件0")).toBeEnabled();
});

it("固定问答可临时排除，取消本轮排除后仍固定", () => {
  const initial = { ...options, pinned_turns: [1], excluded_turns: [1], once: { turn_ids: [1], memory_ids: [] } };
  render(<ContextManagement {...props} messages={messages} options={initial} />);
  fireEvent.click(screen.getByRole("button", { name: "本轮已排除", pressed: true }));
  expect(change.mock.calls[0][0]).toMatchObject({ pinned_turns: [1], excluded_turns: [] });
  expect(change.mock.calls[0][0].once).toBeUndefined();
});

it("更换关键词清空选择，自动压缩独立于手动压缩", () => {
  render(<ContextManagement {...props} messages={messages} />);
  fireEvent.click(screen.getByLabelText("选择展期"));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "无结果" } });
  expect(screen.getByText(/没有匹配的问答/)).toBeVisible();
  expect(screen.queryByText("批量固定")).toBeNull();
  fireEvent.click(screen.getByRole("checkbox", { name: /自动压缩/ }));
  expect(change).toHaveBeenCalledWith({ ...options, auto_compact: true }, expect.any(String));
});

it("按需读取其他会话，预览所选轮次并仅追加用户消息标识，防止重复引用", async () => {
  const loadConversation = vi.fn().mockResolvedValue(messages);
  const existing = { kind: "web" as const, conversation_id: 7, message_id: 3, source_id: "https://example.org" };
  const input = { ...props, messages: [], otherConversations: chats, loadConversation, options: { ...options, references: [existing] } };
  const view = render(<ContextManagement {...input} />);
  fireEvent.click(screen.getByText("引用其他会话的问答"));
  expect(loadConversation).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("选择其他会话"), { target: { value: "7" } });
  expect(loadConversation).toHaveBeenCalledWith(7);
  fireEvent.change(await screen.findByLabelText("选择问答轮次"), { target: { value: "1" } });
  expect(screen.getByText("六月开幕")).toBeVisible();
  expect(screen.getByText("A区开放")).toBeVisible();
  expect(change).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("引用此轮问答"));
  const next = { ...options, references: [existing, { kind: "turn" as const, conversation_id: 7, message_id: 1, source_id: "" }] };
  expect(change).toHaveBeenCalledWith(next, expect.any(String));
  view.rerender(<ContextManagement {...input} options={next} />);
  expect(screen.getByRole("button", { name: "已引用此轮" })).toBeDisabled();
  const references = Array.from({ length: 20 }, (_, i) => ({ ...existing, message_id: i + 1 }));
  view.rerender(<ContextManagement {...input} options={{ ...options, references }} />);
  expect(screen.getByRole("button", { name: "引用此轮问答" })).toBeDisabled();
});

it("切换会话忽略迟到响应，读取失败可重试，空会话不能引用", async () => {
  let resolveFirst: (data: ChatMessage[]) => void;
  const first = new Promise<ChatMessage[]>(resolve => { resolveFirst = resolve; });
  const loadConversation = vi.fn().mockReturnValueOnce(first).mockRejectedValueOnce(new Error()).mockResolvedValueOnce([]);
  render(<ContextManagement {...props} messages={[]} otherConversations={chats} loadConversation={loadConversation} />);
  fireEvent.click(screen.getByText("引用其他会话的问答"));
  const select = screen.getByLabelText("选择其他会话");
  fireEvent.change(select, { target: { value: "7" } });
  fireEvent.change(select, { target: { value: "8" } });
  fireEvent.click(await screen.findByText("重试"));
  await act(async () => { resolveFirst(messages); });
  expect(await screen.findByText("此会话没有可引用的问答。")).toBeVisible();
  expect(screen.queryByLabelText("选择问答轮次")).toBeNull();
});

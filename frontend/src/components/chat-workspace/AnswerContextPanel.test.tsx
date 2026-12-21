import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentRunResult, ChatContextOptions, ContextPreview } from "../../features/chat/types";
import { AnswerContextPanel } from "./AnswerContextPanel";
import { NextContext } from "./NextContext";

const agent: AgentRunResult = { status: "done", events: [], rounds: 1, provider: "test", platform: "test",
  answer_context: { input_tokens: 955, context_limit: 1000, history_count: 1, memory_ids: [], breakdown: { history: 75, question: 25 } } };
const messages = [{ id: 15, role: "user" as const, content: "介绍展览", created_at: "2026-01-01" }];
const preview = vi.fn().mockResolvedValue({ before_chars: 300, after_chars: 205,
  changes: [{ message_id: 15, role: "user", before: "原始长问题", after: "压缩后问题" }], summary: "整理展览信息" });
const start = vi.fn().mockResolvedValue(true);
function Panel() {
  const [options, setOptions] = useState<ChatContextOptions>();
  return <AnswerContextPanel agent={agent} messages={messages} contextOptions={options} onContextChange={setOptions}
    onPreviewContext={preview} onStartFromSummary={start} />;
}

afterEach(() => { cleanup(); vi.clearAllMocks(); });
async function open() {
  render(<Panel />);
  fireEvent.click(screen.getByLabelText("查看回答上下文"));
  return screen.findByRole("dialog");
}

it("分别展示用量和文本分布，未知上限不显示容量比例", async () => {
  const panel = await open();
  const trigger = screen.getByLabelText("查看回答上下文");
  expect(trigger).toHaveAccessibleDescription("已用 95.5%");
  expect(trigger.querySelector('[pathLength="100"]')).toHaveAttribute("stroke-dasharray", "95.5 100");
  expect(trigger.textContent).toBe("");
  expect(panel).toHaveTextContent("95.5%");
  expect(panel).toHaveTextContent("75%");
  expect(panel).toHaveTextContent("字符");
  expect(screen.getAllByRole("tab")).toHaveLength(3);
  expect(panel).not.toHaveTextContent("相关记忆 · 0");
  cleanup();
  render(<AnswerContextPanel agent={{ ...agent, answer_context: { input_tokens: 31, context_limit: null, history_count: 0, memory_ids: [] } }} messages={messages} />);
  fireEvent.click(screen.getByLabelText("查看回答上下文"));
  expect(await screen.findByRole("dialog")).toHaveTextContent("31 tokens");
  const unknown = screen.getByLabelText("查看回答上下文");
  expect(unknown).toHaveAccessibleDescription("上限未知");
  expect(unknown.querySelector("circle")).toHaveAttribute("stroke-dasharray", "3 3");
  expect(unknown.textContent).toBe("");
  expect(unknown.querySelectorAll("circle")).toHaveLength(1);
  expect(screen.queryByRole("progressbar")).toBeNull();
});

it.each([[699, "normal"], [700, "notice"], [800, "warning"], [950, "critical"]] as const)("容量 %i 对应 %s 提示", async (tokens, level) => {
  render(<AnswerContextPanel agent={{ ...agent, answer_context: { input_tokens: tokens, context_limit: 1000, history_count: 0, memory_ids: [] } }} messages={messages} />);
  fireEvent.click(screen.getByLabelText("查看回答上下文"));
  expect(await screen.findByRole("dialog")).toHaveAttribute("data-capacity", level);
  expect(Boolean(screen.queryByRole("status"))).toBe(tokens >= 700);
});

it("固定和排除互斥，撤销还原上一状态，按当前选择预览压缩", async () => {
  await open();
  fireEvent.click(screen.getByRole("tab", { name: "管理" }));
  fireEvent.click(screen.getByText("固定"));
  fireEvent.click(screen.getByText("排除"));
  expect(screen.getByText("已排除")).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(screen.getByText("撤销"));
  expect(screen.getByText("已固定")).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(screen.getByText("默认"));
  fireEvent.click(screen.getByText("预览压缩"));
  expect(await screen.findByText("压缩后问题")).toBeVisible();
  expect(preview).toHaveBeenCalledWith(expect.objectContaining({ pinned_turns: [], excluded_turns: [] }));
  fireEvent.click(screen.getByText("查看原文"));
  expect(screen.getByText("原始长问题")).toBeVisible();
  fireEvent.click(screen.getByText("启用压缩"));
  expect(screen.getByLabelText("压缩历史")).toBeChecked();
  fireEvent.click(screen.getByText("撤销"));
  expect(screen.getByLabelText("压缩历史")).not.toBeChecked();
});

it("草稿合并输入并丢弃过期结果，保留上次实测，冲突需主动排除", async () => {
  const change = vi.fn();
  let resolveOld!: (result: ContextPreview) => void;
  const delayed = new Promise<ContextPreview>(resolve => { resolveOld = resolve; });
  const load = vi.fn().mockReturnValueOnce(delayed).mockResolvedValue({
    ...agent, estimated_tokens: 256, context_limit: 1024, items: [{ kind: "history", label: "问答 #15", included: true, reason: "近期问答" }],
    suggestions: [{ kind: "conflict", reason: "输出格式冲突", turn_ids: [15], memory_ids: [] }]
  });
  const view = (draftKey: string) => <AnswerContextPanel agent={agent} messages={messages} draftKey={draftKey} editing
    onPreviewContext={load} onContextChange={change} />;
  const { rerender } = render(view("旧"));
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  rerender(view("新"));
  rerender(view("新问题"));
  const trigger = screen.getByLabelText("查看回答上下文");
  await vi.waitFor(() => expect(trigger).toHaveAccessibleDescription("下轮预估 25%"));
  expect(load).toHaveBeenCalledTimes(2);
  expect(load.mock.calls[0][1].aborted).toBe(true);
  resolveOld({ before_chars: 0, after_chars: 0, changes: [], summary: "", estimated_tokens: 999, context_limit: 1000 });
  fireEvent.click(trigger);
  const panel = await screen.findByRole("dialog");
  expect(panel).toHaveTextContent("955");
  expect(trigger).toHaveAccessibleDescription("下轮预估 25%");
  expect(panel).toHaveTextContent("输出格式冲突");
  expect(change).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("仅本轮排除"));
  expect(change).toHaveBeenCalledWith(expect.objectContaining({ excluded_turns: [15], once: { turn_ids: [15], memory_ids: [] } }));
});

it.each(["excluded_turns", "excluded_memories"] as const)("本轮建议合并后超过 %s 上限时不可应用", field => {
  const options = { compact: false, pause_memory: false, excluded_turns: [], excluded_attachments: [],
    [field]: Array.from({ length: 500 }, (_, i) => i + 10) };
  const result: ContextPreview = { before_chars: 0, after_chars: 0, changes: [], summary: "",
    suggestions: [{ kind: "conflict", reason: "格式不同", turn_ids: [1], memory_ids: [2] }] };
  render(<NextContext preview={result} options={options} change={vi.fn()} />);
  expect(screen.getByRole("button", { name: "仅本轮排除" })).toBeDisabled();
});

it("下轮引用定位到带来源的回答，忽略后续无执行记录的消息", async () => {
  const change = vi.fn();
  const result = { ...agent, events: [{ round: 1, tool_call_id: "a", tool_name: "search_public_web", status: "done" as const,
    message: "完成", data: { sources: [{ title: "展览公告", url: "https://example.org/show" }] } }] };
  const reply = { ...messages[0], id: 16, role: "assistant" as const, payload: { agent: result } };
  render(<AnswerContextPanel agent={result} messages={[...messages, reply, { ...reply, id: 17, payload: undefined }]}
    conversationId={1} onContextChange={change} />);
  fireEvent.click(screen.getByLabelText("查看回答上下文"));
  fireEvent.click(await screen.findByRole("tab", { name: "参考来源" }));
  fireEvent.click(screen.getByRole("button", { name: "下轮引用 展览公告" }));
  expect(change.mock.calls[0][0].references[0].message_id).toBe(16);
});

it("摘要可在新建前编辑，请求失败后允许重试", async () => {
  preview.mockRejectedValueOnce(new Error("暂时不可用"));
  await open();
  fireEvent.click(screen.getByText("整理摘要并开启新对话"));
  fireEvent.click(await screen.findByText("重试"));
  const draft = await screen.findByDisplayValue("整理展览信息");
  fireEvent.change(draft, { target: { value: "只保留展期" } });
  expect(draft).toBeInTheDocument();
  expect(start).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("带入新对话"));
  expect(start).toHaveBeenCalledWith("只保留展期");
});

it("弹窗关闭时普通打字仅本地增量估算，不重复请求后端预览", async () => {
  const load = vi.fn().mockResolvedValue({
    before_chars: 0, after_chars: 0, changes: [], summary: "", estimated_tokens: 100, context_limit: 1000,
  });
  const view = (draftText: string) => <AnswerContextPanel agent={agent} messages={messages} draftKey="stable" draftText={draftText} editing
    onPreviewContext={load} />;
  const { rerender } = render(view("hello"));
  const trigger = screen.getByLabelText("查看回答上下文");
  await vi.waitFor(() => expect(trigger).toHaveAccessibleDescription("下轮预估 10%"));
  expect(load).toHaveBeenCalledTimes(1);

  rerender(view("hello " + "团".repeat(100)));
  await vi.waitFor(() => expect(trigger).toHaveAccessibleDescription("下轮预估 20%"));
  expect(load).toHaveBeenCalledTimes(1);

  fireEvent.click(trigger);
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
});

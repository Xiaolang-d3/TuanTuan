import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createAssistantStream } from "./assistantStream";
import { AssistantRuntimeProvider, ThreadPrimitive, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { useCallback, type ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ChatContextChips, ChatTurn, ResearchPanel, RunProcess } from "./MessagePresentation";
import type { ChatImageProposalServices, ChatMessage } from "./types";

const turnSpy = vi.hoisted(() => ({
  markdownCalls: [] as string[],
  proposalCalls: [] as string[]
}));

vi.mock("./ChatMarkdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ChatMarkdown")>();
  const ActualMarkdown = actual.MarkdownContent;
  return {
    ...actual,
    MarkdownContent: (props: ComponentProps<typeof ActualMarkdown>) => {
      turnSpy.markdownCalls.push(props.children);
      return <ActualMarkdown {...props} />;
    }
  };
});

vi.mock("./ImageProposal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ImageProposal")>();
  const ActualProposal = actual.ImageProposal;
  return {
    ...actual,
    ImageProposal: (props: ComponentProps<typeof ActualProposal>) => {
      turnSpy.proposalCalls.push(props.proposal.request_id);
      return <ActualProposal {...props} />;
    }
  };
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("does not reserve composer space for saved materials alone", () => {
  const view = render(<ChatContextChips context={{ sourceLabel: "阅读笔记", analysisLabel: null }} />);
  expect(view.container).toBeEmptyDOMElement();
});

it("shows source headings as direct links without summary controls", () => {
  render(<ResearchPanel open sources={[
    { title: "公开资料", url: "https://example.com/first", snippet: "来源摘要" },
    { title: "另一份资料", url: "https://example.com/second", snippet: "第二份摘要" }
  ]} selectedSource={0} streaming={false} onClose={vi.fn()} />);
  expect(screen.getByText("检索来源")).toBeInTheDocument();
  for (const [title, url] of [["公开资料", "https://example.com/first"], ["另一份资料", "https://example.com/second"]]) {
    const link = screen.getByRole("link", { name: title });
    expect(link).toHaveAttribute("href", url);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noreferrer");
    expect(link.closest("button")).toBeNull();
  }
  expect(screen.queryByRole("button", { name: /^来源 \d/ })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /展开摘要|收起摘要/ })).not.toBeInTheDocument();
  expect(screen.queryByText("来源摘要")).not.toBeInTheDocument();
  expect(screen.queryByText("第二份摘要")).not.toBeInTheDocument();
  expect(screen.queryByRole("link", { name: /打开原网页/ })).not.toBeInTheDocument();
});

it("keeps selected sources compact when switching citations and reopening the panel", () => {
  const summary = `${"这是可核对的公开资料摘要。".repeat(20)}摘要结尾`;
  const sources = [
    { title: "公开资料", url: "https://example.com/first", snippet: summary },
    { title: "简短资料", url: "https://example.com/second", snippet: "一段简短摘要。" }
  ];
  const props = {
    open: true,
    sources,
    selectedSource: 0,
    streaming: false,
    onClose: vi.fn()
  };
  const view = render(<ResearchPanel {...props} />);
  expect(screen.getByRole("link", { name: "公开资料" })).toBeVisible();
  expect(screen.queryByRole("article")).not.toBeInTheDocument();
  expect(screen.queryByText(/这是可核对的公开资料摘要/)).not.toBeInTheDocument();
  view.rerender(<ResearchPanel {...props} selectedSource={1} />);
  expect(screen.getByRole("link", { name: "简短资料" })).toBeVisible();
  expect(screen.queryByText("一段简短摘要。")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /展开摘要|收起摘要/ })).not.toBeInTheDocument();
  view.rerender(<ResearchPanel {...props} open={false} />);
  expect(screen.queryByRole("complementary", { name: "来源详情" })).not.toBeInTheDocument();
  view.rerender(<ResearchPanel {...props} selectedSource={0} />);
  expect(screen.getByRole("link", { name: "公开资料" })).toBeVisible();
  expect(screen.queryByRole("article")).not.toBeInTheDocument();
});

it("skips re-rendering historical ChatTurn during active streaming and wrapper-only imageProposals updates", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: vi.fn() });
  turnSpy.markdownCalls = [];
  turnSpy.proposalCalls = [];

  const apiA = { task: vi.fn(() => new Promise<never>(() => {})) };
  const apiB = { task: vi.fn(() => new Promise<never>(() => {})) };

  const historicalTurn: ChatMessage = {
    id: 101,
    role: "assistant",
    content: "历史已定稿回答",
    created_at: "2026-10-08T00:00:00Z",
    payload: { image_proposal: { request_id: "req-1", prompt: "cat" } }
  };
  const secondTurn: ChatMessage = {
    id: 102,
    role: "user",
    content: "继续",
    created_at: "2026-10-08T00:00:01Z"
  };
  const stream = createAssistantStream(-1, "2026-10-08T00:00:02Z");
  stream.text.publish("第一段");
  const streamingTurn = stream.message;

  function ThreadHarness({ messages, chatBusy, imageProposals }: {
    messages: ChatMessage[];
    chatBusy: boolean;
    imageProposals?: ChatImageProposalServices;
  }) {
    const convertMessage = useCallback((msg: ChatMessage): ThreadMessageLike => ({
      id: String(msg.id),
      role: msg.role,
      content: [{ type: "text", text: msg.content }],
      createdAt: new Date(msg.created_at),
      metadata: { custom: { source: msg } }
    }), []);
    const runtime = useExternalStoreRuntime({ messages, convertMessage, isRunning: chatBusy, onNew: async () => {} });
    return (
      <AssistantRuntimeProvider runtime={runtime}>
        <ThreadPrimitive.Root>
          <ThreadPrimitive.Viewport autoScroll={false}>
            <ThreadPrimitive.Messages>
              {({ message }) => <ChatTurn state={message} chatBusy={chatBusy} imageProposals={imageProposals} />}
            </ThreadPrimitive.Messages>
          </ThreadPrimitive.Viewport>
        </ThreadPrimitive.Root>
      </AssistantRuntimeProvider>
    );
  }

  const view = render(
    <ThreadHarness
      messages={[historicalTurn, secondTurn, streamingTurn]}
      chatBusy
      imageProposals={{ api: apiA, onOpenHistory: vi.fn() }}
    />
  );

  expect(turnSpy.markdownCalls).toContain("历史已定稿回答");
  expect(turnSpy.markdownCalls).toContain("第一段");
  expect(turnSpy.proposalCalls).toContain("req-1");

  turnSpy.markdownCalls = [];
  turnSpy.proposalCalls = [];

  act(() => stream.text.publish("第一段续写"));
  expect(screen.getByText("第一段续写")).toBeVisible();
  expect(turnSpy.markdownCalls).toEqual(["第一段续写"]);
  expect(turnSpy.proposalCalls).toEqual([]);
  turnSpy.markdownCalls = [];

  view.rerender(
    <ThreadHarness
      messages={[historicalTurn, secondTurn, { ...streamingTurn, content: "第一段第二段" }]}
      chatBusy
      imageProposals={{ api: apiA, onOpenHistory: vi.fn() }}
    />
  );

  await screen.findByText("第一段第二段");
  expect(turnSpy.markdownCalls).toEqual(["第一段第二段"]);
  expect(turnSpy.proposalCalls).toEqual([]);

  view.rerender(
    <ThreadHarness
      messages={[historicalTurn, secondTurn, { ...streamingTurn, content: "第一段第二段" }]}
      chatBusy
      imageProposals={{ api: apiB, onOpenHistory: vi.fn() }}
    />
  );

  await waitFor(() => expect(turnSpy.proposalCalls).toContain("req-1"));
});

it("updates RunProcess trace entries when an earlier event status changes", () => {
  const view = render(
    <RunProcess
      streaming
      agent={{
        provider: "test",
        platform: "local",
        rounds: 1,
        status: "done",
        events: [
          { round: 1, tool_call_id: "t1", tool_name: "search_library", status: "running", message: "正在检索资料" },
          { round: 1, tool_call_id: "t2", tool_name: "search_public_web", status: "running", message: "正在联网检索" }
        ]
      }}
    />
  );

  const toggle = screen.getByRole("button", { name: /思考与执行过程/ });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");

  view.rerender(
    <RunProcess
      streaming
      agent={{
        provider: "test",
        platform: "local",
        rounds: 1,
        status: "done",
        events: [
          { round: 1, tool_call_id: "t1", tool_name: "search_library", status: "failed", message: "资料检索失败" },
          { round: 1, tool_call_id: "t2", tool_name: "search_public_web", status: "running", message: "正在联网检索" }
        ]
      }}
    />
  );

  const list = screen.getByRole("list", { name: "任务过程" });
  expect(within(list).getByText("资料检索失败")).toBeInTheDocument();
  expect(within(list).getByText("正在联网检索")).toBeInTheDocument();
});

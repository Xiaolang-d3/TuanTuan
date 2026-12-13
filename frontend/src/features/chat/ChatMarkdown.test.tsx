import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MarkdownContent } from "./ChatMarkdown";

const mermaidRenderCount = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../components/ChatWorkspaceMermaid", () => ({
  ChatWorkspaceMermaid: ({ source }: { source: string }) => {
    mermaidRenderCount.count += 1;
    return <div aria-label="Mermaid 图">{source}</div>;
  }
}));
vi.mock("../../components/ChatWorkspaceMindmap", () => ({ ChatWorkspaceMindmap: ({ source }: { source: string }) => <div aria-label="思维导图">{source}</div> }));
vi.mock("../../components/ChatWorkspaceChart", () => ({
  ChatWorkspaceChart: ({ source, streaming }: { source: string; streaming?: boolean }) => (
    <div aria-label="数据图表" data-streaming={String(Boolean(streaming))}>{source}</div>
  )
}));
vi.mock("../../components/ChatWorkspaceCards", () => ({
  ChatWorkspaceCards: ({ source, streaming }: { source: string; streaming?: boolean }) => (
    <div aria-label="要点卡片" data-streaming={String(Boolean(streaming))}>{source}</div>
  )
}));
vi.mock("../../components/ChatWorkspaceChoices", () => ({
  QuickReplyContext: { Provider: ({ children }: { children: unknown }) => children },
  ChatWorkspaceChoices: ({ source, streaming }: { source: string; streaming?: boolean }) => (
    <div aria-label="快捷选择" data-streaming={String(Boolean(streaming))}>{source}</div>
  )
}));
vi.mock("../../components/ChatWorkspaceTimeline", () => ({
  ChatWorkspaceTimeline: ({ source, streaming }: { source: string; streaming?: boolean }) => (
    <div aria-label="时间轴" data-streaming={String(Boolean(streaming))}>{source}</div>
  )
}));

const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
afterEach(() => {
  cleanup();
  if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});

const fenced = (language: string, lines: string[]) => `~~~${language}\n${lines.join("\n")}\n~~~`;

it("removes a translated paragraph prefix during a streamed update", () => {
  const prefix = "我先检查资料。";
  const { rerender } = render(<MarkdownContent streaming>{`${prefix}**结论**`}</MarkdownContent>);
  const text = screen.getByText(prefix).firstChild as Text;
  expect(text.nodeType).toBe(Node.TEXT_NODE);
  const translation = document.createElement("font");
  translation.textContent = "I will review the source.";
  text.replaceWith(translation);

  rerender(<MarkdownContent streaming>{"**结论**"}</MarkdownContent>);

  const conclusion = screen.getByText("结论");
  expect(conclusion.tagName).toBe("STRONG");
  expect(conclusion.closest("p")?.textContent).toBe("结论");
});

it("renders bound web references as source chips and keeps other links separate", () => {
  const url = "https://example.com/report?a=1&b=2";
  render(<MarkdownContent sources={[{ url, title: "报告", domain: "example.com" }]}>
    {"[来源](<https://example.com/report?a=1&amp;b=2>) 和 [其他网站](https://other.example)"}
  </MarkdownContent>);
  expect(screen.getByRole("link", { name: "来源 1：报告" })).toHaveAttribute("href", url);
  expect(screen.getByRole("link", { name: "其他网站" })).not.toHaveClass("md-citation");
});

it("numbers fenced lines without modifying copied code or inline code", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const lines = ["  const count = 1;  ", "", "  count + 1;", ""];
  const { container } = render(<MarkdownContent>{`行内 \`count\`\n\n${fenced("js", lines)}`}</MarkdownContent>);
  expect(container.querySelector("p code")).toHaveTextContent("count");
  expect([...container.querySelectorAll("[data-line-number]")].map(node => node.getAttribute("data-line-number"))).toEqual(["1", "2", "3", "4"]);
  expect(container.querySelector("pre code")?.textContent).toBe(`${lines.join("\n")}\n`);
  fireEvent.click(screen.getByRole("button", { name: "复制" }));
  expect(await screen.findByRole("button", { name: "已复制" })).toBeVisible();
  expect(writeText).toHaveBeenCalledWith(`${lines.join("\n")}\n`);
});

it("classifies explicit and canonical unified diffs but not ordinary plus/minus code", () => {
  const patch = ["--- a/example", "+++ b/example", "@@ -1,2 +1,2 @@", "--- removed content", "+++ added content", " context"];
  const { container } = render(<MarkdownContent>{[
    fenced("diff", patch), fenced("", patch), fenced("patch", ["-before", "+after"]), fenced("js", ["+counter", "-counter"]), fenced("", ["+counter", "-counter"]),
  ].join("\n\n")}</MarkdownContent>);
  const kinds = (block: Element) => [...block.querySelectorAll(".chat-code-line")].map(line => line.getAttribute("data-diff-kind"));
  const [explicit, inferred, shorthand, ordinary, untagged] = container.querySelectorAll("pre");
  const unified = ["metadata", "metadata", "metadata", "deletion", "addition", null];
  expect(kinds(explicit)).toEqual(unified);
  expect(kinds(inferred)).toEqual(unified);
  expect(kinds(shorthand)).toEqual(["deletion", "addition"]);
  expect(kinds(ordinary)).toEqual([null, null]);
  expect(kinds(untagged)).toEqual([null, null]);
});

it("shows copy errors and preserves long-block expansion and streaming behavior", async () => {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } });
  const code = fenced("text", Array.from({ length: 25 }, (_, index) => `line ${index + 1}`));
  const { rerender } = render(<MarkdownContent streaming>{code}</MarkdownContent>);
  expect(screen.getByRole("button", { name: "下载代码" })).toBeDisabled();
  expect(screen.queryByRole("button", { name: /展开完整代码/ })).not.toBeInTheDocument();
  rerender(<MarkdownContent>{code}</MarkdownContent>);
  const toggle = screen.getByRole("button", { name: "展开完整代码（25 行）" });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(toggle);
  expect(screen.getByRole("button", { name: "收起代码" })).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(screen.getByRole("button", { name: "复制" }));
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("复制失败，请重试"));
});

it("does not wrap Mermaid or mindmap blocks with code controls", () => {
  const { container } = render(<MarkdownContent>{[fenced("mermaid", ["graph TD", "A --> B"]), fenced("mermaid", ["mindmap", "  root((开始))"])].join("\n\n")}</MarkdownContent>);
  expect(screen.getByLabelText("Mermaid 图")).toHaveTextContent("A --> B");
  expect(screen.getByLabelText("思维导图")).toHaveTextContent("root((开始))");
  expect(container.querySelector(".chat-code-block")).toBeNull();
});

it("memoizes MarkdownContent across parent rerenders with unchanged props and omitted defaults", () => {
  mermaidRenderCount.count = 0;
  function Parent({ tick }: { tick: number }) {
    return (
      <div data-tick={tick}>
        <MarkdownContent>{fenced("mermaid", ["graph TD", "A --> B"])}</MarkdownContent>
      </div>
    );
  }
  const view = render(<Parent tick={1} />);
  expect(mermaidRenderCount.count).toBe(1);
  view.rerender(<Parent tick={2} />);
  view.rerender(<Parent tick={3} />);
  expect(mermaidRenderCount.count).toBe(1);
});

it("keeps completed blocks memoized and skips per-line code spans while streaming", () => {
  mermaidRenderCount.count = 0;
  const diagram = fenced("mermaid", ["graph TD", "A --> B"]);
  const view = render(<MarkdownContent streaming>{`${diagram}\n\n第一段`}</MarkdownContent>);
  expect(mermaidRenderCount.count).toBe(1);

  view.rerender(<MarkdownContent streaming>{`${diagram}\n\n第一段继续补充`}</MarkdownContent>);
  expect(mermaidRenderCount.count).toBe(1);

  const code = fenced("ts", ["const a = 1;", "const b = 2;"]);
  const codeView = render(<MarkdownContent streaming>{code}</MarkdownContent>);
  expect(codeView.container.querySelectorAll(".chat-code-line")).toHaveLength(0);
  expect(codeView.container.querySelector("pre code")?.textContent).toBe("const a = 1;\nconst b = 2;\n");

  codeView.rerender(<MarkdownContent>{code}</MarkdownContent>);
  expect(codeView.container.querySelectorAll(".chat-code-line")).toHaveLength(2);
});

it("keeps loose lists together while the next marker is incomplete", () => {
  const view = render(<MarkdownContent streaming>{"- 第一项\n\n-"}</MarkdownContent>);
  expect(view.container.querySelectorAll("ul")).toHaveLength(1);
  view.rerender(<MarkdownContent streaming>{"- 第一项\n\n- 第二项\n\n  续段"}</MarkdownContent>);
  expect(view.container.querySelector("ul")?.children).toHaveLength(2);
  expect(view.container.querySelector("li:last-child p:last-child")).toHaveTextContent("续段");
});

it("resolves late nested definitions and invalidates cached blocks on rewrites", () => {
  const prefix = "[参考][id]\n\n一段说明\n\n> [id]";
  const view = render(<MarkdownContent streaming>{prefix}</MarkdownContent>);
  view.rerender(<MarkdownContent streaming>{`${prefix}: https://example.org`}</MarkdownContent>);
  expect(screen.getByRole("link", { name: "参考" })).toHaveAttribute("href", "https://example.org");
  view.rerender(<MarkdownContent streaming>{"改写\n\n正文"}</MarkdownContent>);
  expect(screen.queryByRole("link")).toBeNull();
  expect(view.container.querySelector("p")).toHaveTextContent("改写");
});

it("renders chart, cards, and choices fences as rich blocks without code chrome", () => {
  const { container } = render(
    <MarkdownContent>
      {[
        fenced("chart", ["{\"type\":\"bar\",\"categories\":[\"A\"],\"series\":[{\"name\":\"S\",\"data\":[1]}]}"]),
        fenced("cards", ["{\"items\":[{\"title\":\"项目\",\"summary\":\"推荐\"}]}"]),
        fenced("choices", ["{\"items\":[{\"label\":\"看路线\",\"send\":\"安排路线\"}]}"]),
        fenced("timeline", ["{\"items\":[{\"time\":\"07:30\",\"title\":\"入园\"}]}"])
      ].join("\n\n")}
    </MarkdownContent>
  );
  expect(screen.getByLabelText("数据图表")).toHaveTextContent("\"type\":\"bar\"");
  expect(screen.getByLabelText("要点卡片")).toHaveTextContent("\"title\":\"项目\"");
  expect(screen.getByLabelText("快捷选择")).toHaveTextContent("\"label\":\"看路线\"");
  expect(screen.getByLabelText("时间轴")).toHaveTextContent("\"title\":\"入园\"");
  expect(container.querySelector(".chat-code-block")).toBeNull();
});

it("applies lazy syntax highlighting after streaming finishes without altering code text", async () => {
  const code = fenced("python", ["def hello():", '    return "world"']);
  const { container, rerender } = render(<MarkdownContent streaming>{code}</MarkdownContent>);
  expect(container.querySelector(".hljs-keyword")).toBeNull();

  rerender(<MarkdownContent>{code}</MarkdownContent>);
  await waitFor(() => expect(container.querySelector(".hljs-keyword")).toBeInTheDocument());
  expect(container.querySelector(".hljs-string")).toHaveTextContent('"world"');
  expect(container.querySelector("pre code")?.textContent).toBe('def hello():\n    return "world"\n');
});

it("toggles code block word-wrapping", () => {
  const { container } = render(<MarkdownContent>{fenced("bash", ["curl -X POST https://example.com/very/long/endpoint"])}</MarkdownContent>);
  const wrapBtn = screen.getByRole("button", { name: "自动换行" });
  expect(wrapBtn).toHaveAttribute("aria-pressed", "false");
  expect(container.querySelector("pre.chat-code-scroll")).not.toHaveClass("is-wrapped");

  fireEvent.click(wrapBtn);
  expect(screen.getByRole("button", { name: "取消换行" })).toHaveAttribute("aria-pressed", "true");
  expect(container.querySelector("pre.chat-code-scroll")).toHaveClass("is-wrapped");
});

it("shows citation hover popover with excerpt and published date, then opens source panel", () => {
  const onOpenSource = vi.fn();
  const url = "https://example.com/guide";
  render(
    <MarkdownContent
      onOpenSource={onOpenSource}
      sources={[{
        url,
        title: "迪士尼入园攻略",
        domain: "example.com",
        snippet: "早享卡可提前一小时入园，建议优先体验热门项目。",
        published_at: "2026-12-01T08:00:00Z"
      }]}
    >
      {"详见[攻略](https://example.com/guide)。"}
    </MarkdownContent>
  );

  const link = screen.getByRole("link", { name: "来源 1：迪士尼入园攻略" });
  fireEvent.mouseEnter(link);
  const tooltip = screen.getByRole("tooltip");
  expect(tooltip).toHaveTextContent("早享卡可提前一小时入园");
  expect(tooltip).toHaveTextContent("2026-12-01");

  fireEvent.click(screen.getByRole("button", { name: "查看完整来源" }));
  expect(onOpenSource).toHaveBeenCalledWith(0);
});

it("opens Markdown image in an in-app lightbox with zoom and Escape close", () => {
  render(<MarkdownContent>{"![路线图](https://example.com/map.png)"}</MarkdownContent>);
  fireEvent.click(screen.getByRole("button", { name: "路线图" }));
  const dialog = screen.getByRole("dialog", { name: "路线图" });
  expect(dialog).toBeInTheDocument();

  const zoomBtn = screen.getByRole("button", { name: "放大图片" });
  fireEvent.click(zoomBtn);
  expect(screen.getByRole("button", { name: "还原大小" })).toHaveAttribute("aria-pressed", "true");

  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("toggles sandboxed live preview for html and svg blocks without allow-same-origin", () => {
  const { container } = render(
    <MarkdownContent>
      {[
        fenced("html", ["<div><h1>原型卡片</h1></div>"]),
        fenced("svg", ['<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="8"/></svg>']),
        fenced("python", ["print('no preview')"])
      ].join("\n\n")}
    </MarkdownContent>
  );

  const previewBtns = screen.getAllByRole("button", { name: "实时预览" });
  expect(previewBtns).toHaveLength(2);

  fireEvent.click(previewBtns[0]);
  const frame = container.querySelector("iframe.chat-code-preview-frame");
  expect(frame).toBeInTheDocument();
  expect(frame).toHaveAttribute("sandbox", "allow-scripts");
  expect(frame?.getAttribute("sandbox")).not.toContain("allow-same-origin");
  expect(frame?.getAttribute("srcdoc")).toContain("原型卡片");

  fireEvent.click(screen.getByRole("button", { name: "查看源码" }));
  expect(container.querySelector("iframe.chat-code-preview-frame")).toBeNull();
});

it("标识结论引用和代码文件名，普通引用保持原样", () => {
  const { container } = render(<MarkdownContent>{'> 核心结论：先验证。\n\n> 其他引用\n\n~~~ts filename=demo.ts\nconst n = 1;\n~~~'}</MarkdownContent>);
  expect(container.querySelectorAll("blockquote.answer-takeaway")).toHaveLength(1);
  expect(screen.getByText("demo.ts")).toBeVisible();
});

it("图片预览仅在本条回答内循环，支持键盘切换", () => {
  render(<><MarkdownContent>{"![图一](https://example.com/a.png)\n\n![图二](https://example.com/b.png)"}</MarkdownContent>
    <MarkdownContent>{"![其他回答](https://example.com/c.png)"}</MarkdownContent></>);
  fireEvent.click(screen.getByRole("button", { name: "图二" }));
  fireEvent.click(screen.getByLabelText("下一张"));
  expect(screen.getByRole("dialog", { name: "图一" })).toHaveTextContent("1 / 2");
  fireEvent.keyDown(document, { key: "ArrowLeft" });
  expect(screen.getByRole("dialog", { name: "图二" })).toHaveTextContent("2 / 2");
});

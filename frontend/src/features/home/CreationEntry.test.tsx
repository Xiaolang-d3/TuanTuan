import { useState } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CreationEntry } from "./CreationEntry";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("places the workspace between shortcuts and three illustrated recommendations", () => {
  const options = props();
  render(<CreationEntry {...options} workspace={<h2>继续工作</h2>} />);
  const title = screen.getByRole("heading", { name: "让想法成为现实" });
  expect(title.querySelector("img")).toHaveAttribute("alt", "");
  const workspace = screen.getByText("继续工作");
  expect(screen.getByRole("button", { name: "做 PPT" }).compareDocumentPosition(workspace) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const cards = screen.getAllByRole("article");
  expect(workspace.compareDocumentPosition(cards[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  for (const card of cards.slice(0, 3)) expect(card.querySelector("img")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /商品宣传海报/ }));
  expect(options.onDraft).toHaveBeenCalled();
  expect(options.onOpen).not.toHaveBeenCalled();
});

it("rotates text recommendations without changing the three covers", () => {
  render(<CreationEntry {...props()} accountKey="rotate" />);
  const titles = () => screen.getAllByRole("article").map(card => card.querySelector("strong")!.textContent);
  const first = titles();
  fireEvent.click(screen.getByRole("button", { name: "换一换" }));
  expect(titles().slice(0, 3)).toEqual(first.slice(0, 3));
  expect(titles().slice(3).every(title => !first.includes(title))).toBe(true);
  fireEvent.click(screen.getByRole("checkbox", { name: "个性化推荐" }));
  expect(titles()).toEqual(first);
});

it("records only confirmed use and never persists preview edits in history", () => {
  localStorage.clear();
  const options = props();
  render(<CreationEntry {...options} draft="原稿" accountKey="preview" />);
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  fireEvent.click(screen.getAllByRole("button", { name: "预览提示词" })[0]);
  fireEvent.change(screen.getByRole("textbox", { name: "提示词内容" }), { target: { value: "临时文案" } });
  click("填入草稿");
  click("取消");
  click("最近使用");
  expect(screen.queryByRole("article")).toBeNull();
  click("为你推荐");
  fireEvent.click(screen.getAllByRole("button", { name: "预览提示词" })[0]);
  fireEvent.change(screen.getByRole("textbox", { name: "提示词内容" }), { target: { value: "临时文案" } });
  click("填入草稿");
  click("追加到末尾");
  expect(options.onDraft).toHaveBeenCalledWith("原稿\n\n临时文案");
  click("最近使用");
  expect(screen.getByRole("article")).toHaveTextContent("治愈系游戏场景");
  expect(JSON.stringify(localStorage)).not.toContain("临时文案");
  click("清空记录");
  expect(screen.queryByRole("article")).toBeNull();
});

it("keeps legacy templates, pins favorites, edits originals and isolates accounts", () => {
  localStorage.setItem("tuantuan-home-custom-templates:old", JSON.stringify([{ id: "tpl-1", title: "旧模板", prompt: "旧正文" }]));
  const view = render(<CreationEntry {...props()} accountKey="old" />);
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  fireEvent.click(screen.getAllByRole("button", { name: "预览提示词" })[0]);
  click("收藏模板");
  click("关闭预览");
  click("我的模板（2）");
  const favorite = screen.getByText("治愈系游戏场景").closest("article")!;
  fireEvent.click(within(favorite).getByRole("button", { name: "置顶" }));
  expect(screen.getAllByRole("article")[0]).toBe(favorite);
  click("编辑模板");
  fireEvent.change(screen.getByRole("textbox", { name: "模板名称" }), { target: { value: "新模板" } });
  click("保存模板");
  expect(screen.getByText("新模板")).toBeInTheDocument();
  expect(screen.queryByText("旧模板")).toBeNull();
  view.rerender(<CreationEntry {...props()} accountKey="other" />);
  click("我的模板");
  expect(screen.queryByRole("article")).toBeNull();
});

it("saves a copy without changing built-ins and sends only the edited preview", () => {
  const options = props();
  render(<CreationEntry {...options} accountKey="copies" />);
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const previewFirst = () => fireEvent.click(screen.getAllByRole("button", { name: "预览提示词" })[0]);
  previewFirst();
  const original = screen.getByLabelText<HTMLTextAreaElement>("提示词内容").value;
  fireEvent.change(screen.getByLabelText("模板名称"), { target: { value: "副本" } });
  fireEvent.change(screen.getByLabelText("提示词内容"), { target: { value: "副本正文" } });
  click("另存模板");
  expect(screen.getByText("副本")).toBeInTheDocument();
  previewFirst();
  fireEvent.change(screen.getByLabelText("提示词内容"), { target: { value: "临时发送" } });
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "直接发送" }));
  expect(options.onOpen).toHaveBeenCalledWith("临时发送");
  expect(screen.getByText("副本正文")).toBeInTheDocument();
  click("最近使用");
  expect(screen.getByText("副本")).toBeInTheDocument();
  click("我的模板（1）");
  click("删除模板");
  click("最近使用");
  expect(screen.queryByRole("article")).toBeNull();
  click("为你推荐");
  previewFirst();
  expect(screen.getByLabelText("提示词内容")).toHaveValue(original);
});

it("protects all twelve templates and reports failed saves", () => {
  const key = "tuantuan-home-custom-templates:full";
  const stored = JSON.stringify(Array.from({ length: 12 }, (_, i) => ({ id: `tpl-${i}`, title: `模板${i}`, prompt: "正文" })));
  localStorage.setItem(key, stored);
  render(<CreationEntry {...props()} accountKey="full" />);
  fireEvent.click(screen.getByRole("button", { name: "我的模板（12）" }));
  fireEvent.click(screen.getByRole("button", { name: "新建模板" }));
  expect(screen.getByRole("alert")).toHaveTextContent("上限");
  expect(localStorage.getItem(key)).toBe(stored);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
  fireEvent.click(screen.getAllByRole("button", { name: "删除模板" })[0]);
  expect(screen.getByRole("alert")).toHaveTextContent("保存失败");
  expect(screen.getAllByRole("article")).toHaveLength(12);
});

it("首页只显示联网开关，不提供设置入口", () => {
  render(<CreationEntry {...props()} webSearchEnabled webSearchStrategy="required" />);
  expect(screen.queryByLabelText("联网设置")).toBeNull();
  expect(screen.getByLabelText("联网搜索")).toHaveTextContent("强制联网");
});

it("同步输入区的可见视口高度并在卸载后清理", async () => {
  const viewport = Object.assign(new EventTarget(), { height: 360 });
  vi.stubGlobal("visualViewport", viewport);
  try {
    const view = render(<div className="home-page--creation"><CreationEntry {...props()} /></div>);
    const root = view.container.querySelector<HTMLElement>(".home-page--creation")!;
    await vi.waitFor(() => expect(root.style.getPropertyValue("--composer-viewport-height")).toBe("360px"));
    viewport.height = 280;
    viewport.dispatchEvent(new Event("resize"));
    await vi.waitFor(() => expect(root.style.getPropertyValue("--composer-viewport-height")).toBe("280px"));
    view.unmount();
    expect(root.style.getPropertyValue("--composer-viewport-height")).toBe("");
  } finally {
    vi.unstubAllGlobals();
  }
});

function props() {
  return {
    draft: "", files: [] as File[], onFiles: vi.fn(), onDraft: vi.fn(), onOpen: vi.fn(),
    onOpenVideo: vi.fn(), onOpenSkills: vi.fn(),
    voiceInput: { prepare: vi.fn(), open: vi.fn() }, ready: true, busy: false,
    webSearchAvailable: true, webSearchEnabled: false, onWebSearchChange: vi.fn(),
  };
}

it("shows a default-off web search toggle next to attachments and allows toggling both ways", () => {
  const options = props();
  const { rerender } = render(<CreationEntry {...options} />);
  const search = screen.getByRole("button", { name: "联网搜索" });
  expect(search.parentElement).toContainElement(screen.getByRole("button", { name: "添加资料" }));
  expect(search).toHaveAttribute("aria-pressed", "false");
  fireEvent.click(search);
  expect(options.onWebSearchChange).toHaveBeenLastCalledWith(true);
  rerender(<CreationEntry {...options} webSearchEnabled />);
  expect(search).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(search);
  expect(options.onWebSearchChange).toHaveBeenLastCalledWith(false);
});

it("keeps the toggle visible but disabled when search is unavailable or the workspace is busy", () => {
  const options = props();
  const { rerender } = render(<CreationEntry {...options} webSearchEnabled webSearchAvailable={false} />);
  const search = screen.getByRole("button", { name: "联网搜索" });
  expect(search).toBeDisabled();
  expect(search).toHaveAttribute("aria-pressed", "false");
  expect(search).toHaveAttribute("title", "联网搜索服务未启用");
  fireEvent.click(search);
  expect(options.onWebSearchChange).not.toHaveBeenCalled();
  rerender(<CreationEntry {...options} busy />);
  expect(search).toBeDisabled();
  rerender(<CreationEntry {...options} ready={false} />);
  expect(search).toBeDisabled();
});

it("keeps an accessible icon-only attachment action and the model picker inside the input frame", () => {
  const options = props();
  render(<CreationEntry {...options} modelPicker={<button type="button">选择模型</button>} />);
  const attachment = screen.getByRole("button", { name: "添加资料" });
  expect(attachment).toHaveAttribute("title", "添加资料");
  expect(attachment.textContent).toBe("");
  const input = screen.getByRole("textbox", { name: "工作台草稿" });
  expect(input.closest("form")).toContainElement(screen.getByRole("button", { name: "选择模型" }));
});

it("blocks sending an empty draft and prompts the user instead of opening a new conversation", () => {
  const options = props();
  render(<CreationEntry {...options} />);
  const form = screen.getByRole("textbox", { name: "工作台草稿" }).closest("form")!;
  fireEvent.submit(form);
  expect(options.onOpen).not.toHaveBeenCalled();
  expect(screen.getByRole("alert")).toHaveTextContent("请先输入内容");
  fireEvent.change(screen.getByRole("textbox", { name: "工作台草稿" }), { target: { value: "你好" } });
  expect(screen.queryByRole("alert")).toBeNull();
});

it("sends a non-empty draft without showing the empty-draft prompt", () => {
  const options = props();
  render(<CreationEntry {...options} draft="写一份周报" />);
  const form = screen.getByRole("textbox", { name: "工作台草稿" }).closest("form")!;
  fireEvent.submit(form);
  expect(options.onOpen).toHaveBeenCalledWith("写一份周报");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("submits on Enter while ignoring Shift+Enter and IME composition", () => {
  const options = props();
  render(<CreationEntry {...options} draft="写一份方案" />);
  const input = screen.getByRole("textbox", { name: "工作台草稿" });
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  expect(options.onOpen).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(options.onOpen).toHaveBeenCalledWith("写一份方案");
});

it("opens slash format commands on '/' and inserts template on Enter without sending", () => {
  const onOpen = vi.fn();
  function StatefulEntry() {
    const [draft, setDraft] = useState("");
    const [files, setFiles] = useState<File[]>([]);
    return <CreationEntry {...props()} draft={draft} files={files} onDraft={setDraft} onFiles={setFiles} onOpen={onOpen} />;
  }
  render(<StatefulEntry />);
  const input = screen.getByRole("textbox", { name: "工作台草稿" });
  expect(input.closest(".composer-slash-anchor")).toHaveAttribute("data-slash-placement", "bottom");
  fireEvent.change(input, { target: { value: "/" } });
  const menu = screen.getByRole("listbox", { name: "可视化格式快捷指令" });
  expect(within(menu).getAllByRole("option")).toHaveLength(5);
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(input).toHaveValue("请整理数据并用图表可视化：");
  expect(onOpen).not.toHaveBeenCalled();
});

it("supports pasting images and dropping files with thumbnail previews", () => {
  const originalCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  const originalRevoke = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
  const createUrl = vi.fn(() => "blob:home-preview");
  const revokeUrl = vi.fn();
  Object.defineProperty(URL, "createObjectURL", { configurable: true, writable: true, value: createUrl });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, writable: true, value: revokeUrl });
  try {
    const onFiles = vi.fn();
    const base = props();
    const { rerender, unmount } = render(<CreationEntry {...base} onFiles={onFiles} />);
    const input = screen.getByRole("textbox", { name: "工作台草稿" });
    const dropzone = input.closest(".composer-dropzone")!;

    const pastedImage = new File(["img"], "", { type: "image/png" });
    fireEvent.paste(input, { clipboardData: { files: [pastedImage] } });
    expect(onFiles).toHaveBeenCalledWith([expect.objectContaining({ name: "粘贴的图片.png", type: "image/png" })]);

    const droppedDoc = new File(["doc"], "方案.pdf", { type: "application/pdf" });
    fireEvent.drop(dropzone, { dataTransfer: { files: [droppedDoc] } });
    expect(onFiles).toHaveBeenLastCalledWith([droppedDoc]);

    const namedImage = new File(["img"], "截图.png", { type: "image/png" });
    rerender(<CreationEntry {...base} files={[namedImage, droppedDoc]} onFiles={onFiles} />);
    const list = screen.getByLabelText("对话草稿附件");
    expect(within(list).getByAltText("截图.png 预览")).toHaveAttribute("src", "blob:home-preview");
    expect(within(list).getByText("方案.pdf")).toBeInTheDocument();
    expect(createUrl).toHaveBeenCalledOnce();
    fireEvent.click(within(list).getByRole("button", { name: "预览 截图.png" }));
    const preview = screen.getByRole("dialog", { name: "截图.png" });
    expect(within(preview).getByRole("img", { name: "截图.png" })).toHaveAttribute("src", "blob:home-preview");
    expect(within(preview).queryByText("文件大小")).not.toBeInTheDocument();
    expect(within(preview).queryByText("待随消息发送")).not.toBeInTheDocument();
    fireEvent.click(within(preview).getByRole("button", { name: "关闭附件预览" }));
    rerender(<CreationEntry {...base} files={[namedImage]} onFiles={onFiles} />);
    expect(createUrl).toHaveBeenCalledOnce();
    expect(revokeUrl).not.toHaveBeenCalled();
    rerender(<CreationEntry {...base} files={[]} onFiles={onFiles} />);
    expect(revokeUrl).toHaveBeenCalledWith("blob:home-preview");
    expect(revokeUrl).toHaveBeenCalledOnce();
    unmount();
    expect(revokeUrl).toHaveBeenCalledOnce();
  } finally {
    if (originalCreate) Object.defineProperty(URL, "createObjectURL", originalCreate);
    else delete (URL as unknown as Record<string, unknown>).createObjectURL;
    if (originalRevoke) Object.defineProperty(URL, "revokeObjectURL", originalRevoke);
    else delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
  }
});

it("keeps attachment management in the composer and reports duplicate selections", () => {
  const doc = new File(["doc"], "方案.pdf", { type: "application/pdf", lastModified: 100 });
  const other = new File(["notes"], "会议.md", { type: "text/markdown", lastModified: 200 });
  const duplicate = new File(["doc"], "方案.pdf", { type: "application/pdf", lastModified: 100 });
  const base = props();
  const { rerender } = render(<CreationEntry {...base} files={[doc]} />);
  const input = screen.getByLabelText("选择对话附件");
  fireEvent.change(input, { target: { files: [duplicate, other] } });
  expect(base.onFiles).toHaveBeenLastCalledWith([doc, other]);
  expect(screen.getByRole("alert")).toHaveTextContent("重复文件未添加。");
  rerender(<CreationEntry {...base} files={[doc, other]} draft="保留草稿" />);
  const draft = screen.getByRole("textbox", { name: "工作台草稿" });
  expect(draft.closest("form")).toContainElement(screen.getByLabelText("对话草稿附件"));
  expect(draft.closest("form")).toHaveAttribute("data-has-text", "true");
  fireEvent.click(screen.getByRole("button", { name: "查看全部" }));
  const group = screen.getByLabelText("对话草稿附件");
  expect(within(group).getByRole("button", { name: "收起" })).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(within(group).getByRole("button", { name: "移除 方案.pdf" }));
  expect(base.onFiles).toHaveBeenLastCalledWith([other]);
  expect(draft).toHaveValue("保留草稿");
});

it("allows up to 200,000 characters and displays live character count past threshold", () => {
  const options = props();
  render(<CreationEntry {...options} draft={"字".repeat(180_001)} />);
  const input = screen.getByRole("textbox", { name: "工作台草稿" });
  expect(input).toHaveAttribute("maxlength", "200000");
  expect(screen.getByText("180,001 / 200,000 字")).toHaveAttribute("role", "status");
});

it("exposes all-capability shortcuts and categories, and replaces or appends drafts inline without window.confirm", () => {
  const confirmSpy = vi.spyOn(window, "confirm");
  const onOpenWorks = vi.fn();
  const onOpenLibrary = vi.fn();
  function StatefulEntry() {
    const [draft, setDraft] = useState("");
    const [files, setFiles] = useState<File[]>([]);
    return (
      <CreationEntry
        {...props()}
        draft={draft}
        files={files}
        onDraft={setDraft}
        onFiles={setFiles}
        onOpenWorks={onOpenWorks}
        onOpenLibrary={onOpenLibrary}
      />
    );
  }
  render(<StatefulEntry />);
  const shortcuts = screen.getByRole("group", { name: "创作快捷入口" });
  fireEvent.click(within(shortcuts).getByRole("button", { name: "我的作品" }));
  fireEvent.click(within(shortcuts).getByRole("button", { name: "资料库" }));
  expect(onOpenWorks).toHaveBeenCalledOnce();
  expect(onOpenLibrary).toHaveBeenCalledOnce();

  fireEvent.click(within(shortcuts).getByRole("button", { name: "做 PPT" }));
  const input = screen.getByRole("textbox", { name: "工作台草稿" });
  expect(input).toHaveValue("帮我制作一份演示文稿（PPT），主题是：");

  const filters = screen.getByRole("group", { name: "灵感分类" });
  fireEvent.click(within(filters).getByRole("button", { name: "PPT 与文档" }));
  fireEvent.click(screen.getByRole("button", { name: /长文档提炼与评审/ }));
  expect(confirmSpy).not.toHaveBeenCalled();
  expect(screen.getByRole("status")).toHaveTextContent("已有草稿，是否使用「长文档提炼与评审」？");
  fireEvent.click(screen.getByRole("button", { name: "追加到末尾" }));
  expect((input as HTMLTextAreaElement).value).toContain("帮我制作一份演示文稿（PPT），主题是：");
  expect((input as HTMLTextAreaElement).value).toContain("请帮我精读并评审这份方案材料");

  fireEvent.click(screen.getByRole("button", { name: /演示文稿制作/ }));
  fireEvent.click(screen.getByRole("button", { name: "替换草稿" }));
  expect((input as HTMLTextAreaElement).value).toMatch(/^帮我制作一份面向团队的季度工作复盘 PPT/);
});

it("centers the selected inspiration category and fades only scrollable edges", () => {
  render(<CreationEntry {...props()} />);
  const filters = screen.getByRole("group", { name: "灵感分类" });
  const category = within(filters).getByRole("button", { name: "视觉创作" });
  Object.defineProperties(filters, { clientWidth: { value: 200 }, scrollWidth: { value: 420 } });
  Object.defineProperties(category, { offsetLeft: { value: 270 }, offsetWidth: { value: 60 } });
  fireEvent.scroll(filters);
  expect(filters).toHaveClass("can-scroll-right");
  expect(filters).not.toHaveClass("can-scroll-left");
  fireEvent.click(category);
  expect(filters.scrollLeft).toBe(200);
  fireEvent.scroll(filters, { target: { scrollLeft: 220 } });
  expect(filters).toHaveClass("can-scroll-left");
  expect(filters).not.toHaveClass("can-scroll-right");
});

it("renders skillPicker in composer tools, exposes coding templates, supports quick send and persisted collapse", () => {
  localStorage.clear();
  const options = props();
  const view = render(
    <CreationEntry
      {...options}
      accountKey="tester@example.com"
      skillPicker={<button type="button">技能</button>}
    />
  );
  const search = screen.getByRole("button", { name: "联网搜索" });
  expect(search.parentElement).toContainElement(screen.getByRole("button", { name: "技能" }));

  const filters = screen.getByRole("group", { name: "灵感分类" });
  fireEvent.click(within(filters).getByRole("button", { name: "代码与研发" }));
  const card = screen.getByRole("button", { name: /代码评审与重构/ }).closest("article")!;
  fireEvent.click(within(card).getByRole("button", { name: "直接发送" }));
  expect(options.onOpen).toHaveBeenCalledWith(expect.stringContaining("评审下面这段代码"));

  fireEvent.click(screen.getByRole("button", { name: "收起" }));
  expect(screen.queryByRole("group", { name: "灵感分类" })).not.toBeInTheDocument();
  expect(localStorage.getItem("tuantuan-home-inspiration-collapsed:tester@example.com")).toBe("1");

  view.unmount();
  render(<CreationEntry {...options} accountKey="tester@example.com" />);
  expect(screen.queryByRole("group", { name: "灵感分类" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "展开" }));
  expect(screen.getByRole("group", { name: "灵感分类" })).toBeInTheDocument();
  localStorage.clear();
});

it("focuses the draft box on global '/' and saves, quick-sends, persists, and deletes custom templates", () => {
  localStorage.clear();
  const onOpen = vi.fn();
  function StatefulEntry() {
    const [draft, setDraft] = useState("每周项目进展总结：");
    const [files, setFiles] = useState<File[]>([]);
    return <CreationEntry {...props()} accountKey="tpl@example.com" draft={draft} files={files} onDraft={setDraft} onFiles={setFiles} onOpen={onOpen} />;
  }
  const view = render(<StatefulEntry />);
  const input = screen.getByRole("textbox", { name: "工作台草稿" });
  expect(input).not.toHaveFocus();
  const bubbleSpy = vi.fn();
  window.addEventListener("keydown", bubbleSpy);
  try {
    fireEvent.keyDown(document.body, { key: "/" });
    expect(input).toHaveFocus();
    expect(bubbleSpy).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("keydown", bubbleSpy);
  }

  const filters = screen.getByRole("group", { name: "灵感分类" });
  fireEvent.click(within(filters).getByRole("button", { name: "我的模板" }));
  fireEvent.click(screen.getByRole("button", { name: "将当前草稿存为模板" }));
  fireEvent.change(screen.getByRole("textbox", { name: "模板名称" }), { target: { value: "项目周报" } });
  fireEvent.click(screen.getByRole("button", { name: "保存模板" }));

  expect(within(filters).getByRole("button", { name: "我的模板（1）" })).toBeInTheDocument();
  const card = screen.getByRole("button", { name: /项目周报/ }).closest("article")!;
  fireEvent.click(within(card).getByRole("button", { name: "直接发送" }));
  expect(onOpen).toHaveBeenCalledWith("每周项目进展总结：");

  view.unmount();
  const remounted = render(<CreationEntry {...props()} accountKey="tpl@example.com" />);
  fireEvent.click(within(screen.getByRole("group", { name: "灵感分类" })).getByRole("button", { name: "我的模板（1）" }));
  const restoredCard = screen.getByRole("button", { name: /项目周报/ }).closest("article")!;
  fireEvent.click(within(restoredCard).getByRole("button", { name: "删除模板" }));
  expect(screen.queryByRole("button", { name: /项目周报/ })).not.toBeInTheDocument();
  expect(screen.getByText(/还没有自定义模板/)).toBeInTheDocument();
  remounted.unmount();
  localStorage.clear();
});


it("collapses attachment management when only one file remains", () => {
  const first = new File(["a"], "第一份.pdf", { type: "application/pdf" });
  const second = new File(["b"], "第二份.pdf", { type: "application/pdf" });
  const options = props();
  function Controlled() {
    const [files, setFiles] = useState([first, second]);
    return <CreationEntry {...options} files={files} onFiles={setFiles} />;
  }
  render(<Controlled />);
  const attachments = within(screen.getByLabelText("对话草稿附件"));
  fireEvent.click(attachments.getByRole("button", { name: "查看全部" }));
  const list = screen.getByLabelText("对话草稿附件").querySelector(".home-draft-attachment-list")!;
  expect(list).toHaveClass("is-expanded");
  fireEvent.click(attachments.getByRole("button", { name: "移除 第二份.pdf" }));
  expect(list).not.toHaveClass("is-expanded");
  expect(attachments.queryByRole("button", { name: "收起" })).not.toBeInTheDocument();
  expect(attachments.queryByRole("button", { name: "查看全部" })).not.toBeInTheDocument();
  expect(attachments.queryByRole("button", { name: "预览 第二份.pdf" })).not.toBeInTheDocument();
  expect(attachments.getByRole("button", { name: "预览 第一份.pdf" })).toBeInTheDocument();
});

it("does not consume slash-menu shortcuts during IME composition", () => {
  const options = props();
  render(<CreationEntry {...options} draft="/" />);
  const input = screen.getByRole("textbox", { name: "工作台草稿" });
  expect(screen.getByRole("listbox", { name: "可视化格式快捷指令" })).toBeInTheDocument();
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  expect(options.onDraft).not.toHaveBeenCalled();
  expect(options.onOpen).not.toHaveBeenCalled();
});

it("reads the latest draft when opening a reused inspiration template form", () => {
  function StatefulEntry() {
    const [draft, setDraft] = useState("旧内容");
    return <CreationEntry {...props()} accountKey="latest-template@example.test" draft={draft} onDraft={setDraft} />;
  }
  render(<StatefulEntry />);
  const input = screen.getByRole("textbox", { name: "工作台草稿" });
  fireEvent.click(within(screen.getByRole("group", { name: "灵感分类" })).getByRole("button", { name: "我的模板" }));
  fireEvent.change(input, { target: { value: "最新草稿内容" } });
  fireEvent.click(screen.getByRole("button", { name: "将当前草稿存为模板" }));
  expect(screen.getByRole("textbox", { name: "模板名称" })).toHaveValue("最新草稿内容");
});

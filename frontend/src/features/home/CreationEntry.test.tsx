import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ExtensionPreviewProvider } from "../extensions/ExtensionPreviewContext";
import { CreationEntry } from "./CreationEntry";
import { CreationInspiration } from "./CreationInspiration";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("places illustrated recommendations directly after the shortcuts", () => {
  const options = props();
  const onSelectSkill = vi.fn();
  render(<CreationEntry {...options} onSelectSkill={onSelectSkill} />);
  const title = screen.getByRole("heading", { name: "让想法成为现实" });
  expect(title.querySelector("img")).toHaveAttribute("alt", "");
  const inspiration = screen.getByRole("region", { name: "探索创作灵感" });
  expect(screen.getByRole("group", { name: "创作快捷入口" }).parentElement!.nextElementSibling).toBe(inspiration);
  const cards = within(inspiration).getAllByRole("article");
  expect(cards).toHaveLength(6);
  for (const card of cards) expect(card.querySelector("img")).toBeInTheDocument();
  for (const card of cards) expect(within(card).getByRole("button", { name: /^做同款：/ })).toBeInTheDocument();
  const titleText = cards[1].querySelector("strong")!.textContent!;
  fireEvent.click(within(cards[1]).getByRole("button", { name: "预览提示词：" + titleText }));
  const dialog = screen.getByRole("dialog", { name: titleText });
  expect(within(dialog).getByRole("img", { name: titleText })).toHaveAttribute("src", cards[1].querySelector("img")!.getAttribute("src"));
  expect(options.onDraft).not.toHaveBeenCalled();
  expect(options.onOpen).not.toHaveBeenCalled();
  expect(within(dialog).queryByRole("textbox")).toBeNull();
  const prompt = dialog.querySelector(".art-text p")!.textContent!;
  fireEvent.click(within(dialog).getByRole("button", { name: "做同款" }));
  expect(options.onDraft).toHaveBeenCalledWith(prompt);
  expect(onSelectSkill).toHaveBeenCalledWith("imagegen");
  expect(options.onOpen).not.toHaveBeenCalled();
});

it("作品标题可直接编辑，复制当前提示词并在切换后清除反馈", async () => {
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"));
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  try {
    render(<CreationEntry {...props()} />);
    fireEvent.click(screen.getAllByRole("button", { name: /^预览提示词：/ })[0]);
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "编辑" }));
    expect(dialog.getByLabelText("模板名称")).toHaveValue(dialog.getByRole("img").getAttribute("alt"));
    fireEvent.change(dialog.getByLabelText("提示词内容"), { target: { value: "自定义光影" } });
    fireEvent.click(dialog.getByRole("button", { name: "复制提示词" }));
    expect(await dialog.findByText("已复制")).toBeVisible();
    expect(writeText).toHaveBeenCalledWith("自定义光影");
    fireEvent.click(dialog.getByRole("button", { name: "下一张" }));
    fireEvent.click(dialog.getByRole("button", { name: "复制提示词" }));
    expect(await dialog.findByText("复制失败，请手动复制")).toBeVisible();
  } finally {
    Reflect.deleteProperty(navigator, "clipboard");
  }
});

it("预览在当前分类循环切换，编辑提示词时保留光标操作与各自的草稿", () => {
  const options = props();
  render(<CreationEntry {...options} accountKey="preview-navigation" />);
  fireEvent.click(screen.getByRole("button", { name: "插画" }));
  const titles = screen.getAllByRole("article").map(card => card.querySelector("strong")!.textContent);
  fireEvent.click(screen.getAllByRole("button", { name: /^预览提示词：/ })[0]);
  const dialog = screen.getByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "编辑" }));
  const prompt = within(dialog).getByLabelText("提示词内容");
  fireEvent.change(prompt, { target: { value: "我的新提示词" } });
  fireEvent.keyDown(prompt, { key: "ArrowRight" });
  expect(dialog).toHaveAccessibleName(titles[0]);
  fireEvent.click(within(dialog).getByRole("button", { name: "上一张" }));
  expect(dialog).toHaveAccessibleName(titles.at(-1));
  expect(dialog).not.toHaveTextContent("我的新提示词");
  fireEvent.keyDown(dialog, { key: "ArrowRight" });
  expect(dialog).toHaveTextContent("我的新提示词");
  fireEvent.click(within(dialog).getByRole("button", { name: "下一张" }));
  expect(dialog).toHaveAccessibleName(titles[1]);
  fireEvent.keyDown(dialog, { key: "ArrowLeft" });
  fireEvent.click(within(dialog).getByRole("button", { name: "做同款" }));
  expect(options.onDraft).toHaveBeenCalledWith("我的新提示词");
  expect(options.onOpen).not.toHaveBeenCalled();
});

it("按作品类型筛选，做同款只填入草稿", () => {
  const options = props();
  render(<CreationEntry {...options} accountKey="remix" />);
  expect(screen.queryByRole("button", { name: "代码与研发" })).toBeNull();
  for (const name of ["摄影", "海报", "插画", "产品设计"]) {
    fireEvent.click(screen.getByRole("button", { name }));
    for (const card of screen.getAllByRole("article")) {
      expect(card).toHaveAttribute("data-category", name);
      expect(card.querySelector("small")).toBeNull();
    }
  }
  fireEvent.click(screen.getByRole("button", { name: "做同款：鼠尾草精华大片" }));
  expect(options.onDraft).toHaveBeenCalledWith(expect.stringContaining("鼠尾草绿磨砂滴管瓶"));
  expect(options.onOpen).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("推荐只展示图片，三批遍历全部作品且相邻批次不重复", () => {
  render(<CreationEntry {...props()} accountKey="rotate" />);
  const titles = () => screen.getAllByRole("article").map(card => card.querySelector("strong")!.textContent);
  const first = titles();
  const covers = new Set(first);
  const rotate = screen.getByRole("button", { name: "换一换" });
  for (let i = 1; i <= 4; i++) {
    const previous = titles();
    fireEvent.click(rotate);
    const next = titles();
    expect(next).toHaveLength(6);
    expect(document.querySelectorAll("article img")).toHaveLength(6);
    expect(next.every(title => !previous.includes(title))).toBe(true);
    next.forEach(title => covers.add(title));
    expect(covers.size).toBe(Math.min(16, (i + 1) * 6));
  }
  fireEvent.click(rotate);
  fireEvent.click(screen.getByRole("switch", { name: "个性化推荐" }));
  expect(titles()).toEqual(first);
  fireEvent.click(screen.getByRole("button", { name: "实用模板" }));
  for (const name of ["效率与分析", "代码与研发", "PPT 与文档"]) {
    fireEvent.click(screen.getByRole("button", { name }));
    expect(titles()).toHaveLength(8);
  }
});

it("同日重开推荐一致，跨本地午夜自动切换，手动翻页不会带到次日", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 59));
  const titles = () => screen.getAllByRole("article").map(card => card.querySelector("strong")!.textContent);
  const mount = () => render(<CreationEntry {...props()} accountKey="daily" />);
  const view = mount();
  const first = titles();
  fireEvent.click(screen.getByRole("button", { name: "换一换" }));
  const manual = titles();
  view.unmount();
  const second = mount();
  expect(titles()).toEqual(first);
  act(() => vi.advanceTimersByTime(1000));
  expect(titles().every(title => !first.includes(title))).toBe(true);
  expect(titles()).not.toEqual(manual);
  fireEvent.click(screen.getByRole("button", { name: "换一换" }));
  act(() => vi.advanceTimersByTime(86_400_000));
  const thirdDay = titles();
  second.unmount();
  mount();
  expect(titles()).toEqual(thirdDay);
});

it("records only confirmed use and never persists preview edits in history", () => {
  localStorage.clear();
  const options = props();
  render(<CreationEntry {...options} draft="原稿" accountKey="preview" />);
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const selected = screen.getAllByRole("article")[0].querySelector("strong")!.textContent!;
  fireEvent.click(screen.getAllByRole("button", { name: /^预览提示词：/ })[0]);
  click("编辑");
  fireEvent.change(screen.getByRole("textbox", { name: "提示词内容" }), { target: { value: "临时文案" } });
  click("做同款");
  click("取消");
  click("实用模板");
  click("最近使用");
  expect(screen.queryByRole("article")).toBeNull();
  click("返回作品");
  fireEvent.click(screen.getAllByRole("button", { name: /^预览提示词：/ })[0]);
  click("编辑");
  fireEvent.change(screen.getByRole("textbox", { name: "提示词内容" }), { target: { value: "临时文案" } });
  click("做同款");
  click("追加到末尾");
  expect(options.onDraft).toHaveBeenCalledWith("原稿\n\n临时文案");
  click("实用模板");
  click("最近使用");
  expect(screen.getByRole("article")).toHaveTextContent(selected);
  expect(JSON.stringify(localStorage)).not.toContain("临时文案");
  click("清空记录");
  expect(screen.queryByRole("article")).toBeNull();
});

it("keeps legacy templates, pins favorites, edits originals and isolates accounts", () => {
  localStorage.setItem("tuantuan-home-custom-templates:old", JSON.stringify([{ id: "tpl-1", title: "旧模板", prompt: "旧正文" }]));
  const view = render(<CreationEntry {...props()} accountKey="old" />);
  const selected = screen.getAllByRole("article")[0].querySelector("strong")!.textContent!;
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  fireEvent.click(screen.getAllByRole("button", { name: /^预览提示词：/ })[0]);
  click("收藏模板");
  click("关闭预览");
  click("实用模板");
  click("我的模板（2）");
  const favorite = screen.getByText(selected).closest("article")!;
  fireEvent.click(within(favorite).getByRole("button", { name: "置顶" }));
  expect(screen.getAllByRole("article")[0]).toBe(favorite);
  click("编辑模板");
  fireEvent.change(screen.getByRole("textbox", { name: "模板名称" }), { target: { value: "新模板" } });
  click("保存模板");
  expect(screen.getByText("新模板")).toBeInTheDocument();
  expect(screen.queryByText("旧模板")).toBeNull();
  view.rerender(<CreationEntry {...props()} accountKey="other" />);
  click("实用模板");
  click("我的模板");
  expect(screen.queryByRole("article")).toBeNull();
});

it("saves a copy without changing built-ins and sends only the edited preview", async () => {
  const options = props();
  render(<CreationEntry {...options} accountKey="copies" />);
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const previewFirst = () => fireEvent.click(screen.getAllByRole("button", { name: /^预览提示词：/ })[0]);
  previewFirst();
  click("编辑");
  const original = screen.getByLabelText<HTMLTextAreaElement>("提示词内容").value;
  fireEvent.change(screen.getByLabelText("模板名称"), { target: { value: "副本" } });
  fireEvent.change(screen.getByLabelText("提示词内容"), { target: { value: "副本正文" } });
  click("更多操作");
  fireEvent.click(await screen.findByRole("menuitem", { name: "另存模板" }));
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
  click("返回作品");
  previewFirst();
  expect(screen.getByRole("dialog")).toHaveTextContent(original);
});

it("protects all twelve templates and reports failed saves", () => {
  const key = "tuantuan-home-custom-templates:full";
  const stored = JSON.stringify(Array.from({ length: 12 }, (_, i) => ({ id: `tpl-${i}`, title: `模板${i}`, prompt: "正文" })));
  localStorage.setItem(key, stored);
  render(<CreationEntry {...props()} accountKey="full" />);
  fireEvent.click(screen.getByRole("button", { name: "实用模板" }));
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
  const menu = screen.getByRole("listbox", { name: "快捷指令" });
  expect(within(menu).getAllByRole("option")).toHaveLength(6);
  fireEvent.keyDown(input, { key: "ArrowDown" });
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
  fireEvent.click(screen.getByRole("button", { name: "实用模板" }));
  fireEvent.click(within(filters).getByRole("button", { name: "PPT 与文档" }));
  fireEvent.click(screen.getByRole("button", { name: "预览提示词：长文档提炼与评审" }));
  fireEvent.click(screen.getByRole("button", { name: "填入草稿" }));
  expect(confirmSpy).not.toHaveBeenCalled();
  expect(screen.getByRole("status")).toHaveTextContent("已有草稿，是否使用「长文档提炼与评审」？");
  fireEvent.click(screen.getByRole("button", { name: "追加到末尾" }));
  expect((input as HTMLTextAreaElement).value).toContain("帮我制作一份演示文稿（PPT），主题是：");
  expect((input as HTMLTextAreaElement).value).toContain("请评审下面这份试点方案");

  fireEvent.click(screen.getByRole("button", { name: "预览提示词：把复盘做成 5 页 PPT" }));
  fireEvent.click(screen.getByRole("button", { name: "填入草稿" }));
  fireEvent.click(screen.getByRole("button", { name: "替换草稿" }));
  expect((input as HTMLTextAreaElement).value).toMatch(/^给经营会做一份 5 页/);
});

it("centers the selected inspiration category and fades only scrollable edges", () => {
  render(<CreationEntry {...props()} />);
  const filters = screen.getByRole("group", { name: "灵感分类" });
  const category = within(filters).getByRole("button", { name: "更多灵感" });
  Object.defineProperties(filters, { clientWidth: { value: 200 }, scrollWidth: { value: 420 } });
  Object.defineProperties(category, { offsetLeft: { value: 270 }, offsetWidth: { value: 60 } });
  fireEvent.scroll(filters);
  expect(filters).toHaveClass("can-scroll-right");
  expect(filters).not.toHaveClass("can-scroll-left");
  fireEvent.click(category);
  expect(filters.scrollLeft).toBe(200);
  expect(screen.getAllByRole("article")).toHaveLength(16);
  fireEvent.scroll(filters, { target: { scrollLeft: 220 } });
  expect(filters).toHaveClass("can-scroll-left");
  expect(filters).not.toHaveClass("can-scroll-right");
});

it("selects and clears skills via '/' menu without a toolbar button, exposes coding templates, and persists collapse", async () => {
  localStorage.clear();
  const options = props();
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({
    extensions: [
      { id: "weekly", kind: "skill", name: "周报助手", description: "整理每周进展", source: "user", enabled: true, permissions: [], user_invocable: true },
    ],
    connections: [],
    execution: { available: true, reason: "" },
  }), { status: 200 }));
  function StatefulHome({ accountKey }: { accountKey?: string }) {
    const [draft, setDraft] = useState("");
    const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);
    return (
      <ExtensionPreviewProvider apiBase="/api" accessToken="test-session">
        <CreationEntry
          {...options}
          accountKey={accountKey}
          draft={draft}
          onDraft={setDraft}
          selectedSkillId={selectedSkillId}
          onSelectSkill={setSelectedSkillId}
        />
      </ExtensionPreviewProvider>
    );
  }
  const view = render(<StatefulHome accountKey="tester@example.com" />);
  const search = screen.getByRole("button", { name: "联网搜索" });
  expect(within(search.parentElement!).queryByRole("button", { name: "技能" })).not.toBeInTheDocument();

  const input = screen.getByRole("textbox", { name: "工作台草稿" });
  fireEvent.change(input, { target: { value: "/" } });
  const menu = screen.getByRole("listbox", { name: "快捷指令" });
  await waitFor(() => expect(within(menu).getByRole("option", { name: /周报助手/ })).toBeInTheDocument());
  fireEvent.click(within(menu).getByRole("option", { name: /周报助手/ }));
  expect(input).toHaveValue("");
  expect(screen.getByRole("status", { name: "当前技能：周报助手" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "取消技能 周报助手" }));
  expect(screen.queryByRole("status", { name: "当前技能：周报助手" })).not.toBeInTheDocument();

  const filters = screen.getByRole("group", { name: "灵感分类" });
  fireEvent.click(screen.getByRole("button", { name: "实用模板" }));
  fireEvent.click(within(filters).getByRole("button", { name: "代码与研发" }));
  const card = screen.getByRole("button", { name: /预览提示词：找出搜索框的竞态/ }).closest("article")!;
  fireEvent.click(within(card).getByRole("button", { name: /^预览提示词：/ }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "直接发送" }));
  expect(options.onOpen).toHaveBeenCalledWith(expect.stringContaining("评审这段搜索逻辑"));

  fireEvent.click(screen.getByRole("button", { name: "收起" }));
  expect(screen.queryByRole("group", { name: "灵感分类" })).not.toBeInTheDocument();
  expect(localStorage.getItem("tuantuan-home-inspiration-collapsed:tester@example.com")).toBe("1");

  view.unmount();
  render(<CreationEntry {...options} accountKey="tester@example.com" />);
  expect(screen.queryByRole("group", { name: "灵感分类" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "展开" }));
  expect(screen.getByRole("group", { name: "灵感分类" })).toBeInTheDocument();
  fetchMock.mockRestore();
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
  fireEvent.click(screen.getByRole("button", { name: "实用模板" }));
  fireEvent.click(within(filters).getByRole("button", { name: "我的模板" }));
  fireEvent.click(screen.getByRole("button", { name: "将当前草稿存为模板" }));
  fireEvent.change(screen.getByRole("textbox", { name: "模板名称" }), { target: { value: "项目周报" } });
  fireEvent.click(screen.getByRole("button", { name: "保存模板" }));

  expect(within(filters).getByRole("button", { name: "我的模板（1）" })).toBeInTheDocument();
  const card = screen.getByRole("button", { name: /预览提示词：项目周报/ }).closest("article")!;
  fireEvent.click(within(card).getByRole("button", { name: /^预览提示词：/ }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "直接发送" }));
  expect(onOpen).toHaveBeenCalledWith("每周项目进展总结：");

  view.unmount();
  const remounted = render(<CreationEntry {...props()} accountKey="tpl@example.com" />);
  fireEvent.click(screen.getByRole("button", { name: "实用模板" }));
  fireEvent.click(within(screen.getByRole("group", { name: "灵感分类" })).getByRole("button", { name: "我的模板（1）" }));
  const restoredCard = screen.getByRole("button", { name: /预览提示词：项目周报/ }).closest("article")!;
  fireEvent.click(within(restoredCard).getByRole("button", { name: "删除模板" }));
  expect(screen.queryByRole("button", { name: /预览提示词：项目周报/ })).not.toBeInTheDocument();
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
  expect(screen.getByRole("listbox", { name: "快捷指令" })).toBeInTheDocument();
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
  fireEvent.click(screen.getByRole("button", { name: "实用模板" }));
  fireEvent.click(within(screen.getByRole("group", { name: "灵感分类" })).getByRole("button", { name: "我的模板" }));
  fireEvent.change(input, { target: { value: "最新草稿内容" } });
  fireEvent.click(screen.getByRole("button", { name: "将当前草稿存为模板" }));
  expect(screen.getByRole("textbox", { name: "模板名称" })).toHaveValue("最新草稿内容");
});

it("确认替换后才使用图片生成，取消时不改变草稿和技能", () => {
  const options = props();
  const onSelectSkill = vi.fn();
  render(<CreationEntry {...options} draft="保留原稿" onSelectSkill={onSelectSkill} />);
  const remix = screen.getAllByRole("button", { name: /^做同款：/ })[0];
  fireEvent.click(remix);
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(onSelectSkill).not.toHaveBeenCalled();
  expect(options.onDraft).not.toHaveBeenCalled();
  fireEvent.click(remix);
  fireEvent.click(screen.getByRole("button", { name: "替换草稿" }));
  expect(onSelectSkill).toHaveBeenCalledWith("imagegen");
  expect(options.onOpen).not.toHaveBeenCalled();
});

it("图片模型不可用时保留草稿并提供设置入口", async () => {
  const options = props();
  const onSelectSkill = vi.fn();
  const imageOptions = vi.fn().mockResolvedValue({ models: [], default_profile_id: null });
  render(<CreationEntry {...options} draft="橡木宝箱" selectedSkillId="imagegen" onSelectSkill={onSelectSkill} imageOptions={imageOptions} />);
  expect(await screen.findByRole("link", { name: "模型设置" })).toHaveAttribute("href", "#/settings/model");
  expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
  expect(screen.getByLabelText("工作台草稿")).toHaveValue("橡木宝箱");
  expect(onSelectSkill).not.toHaveBeenCalled();
  expect(options.onOpen).not.toHaveBeenCalled();
});

it("读取图片模型失败可重试，重新检查后按原提示词发送", async () => {
  const options = props();
  const imageOptions = vi.fn().mockRejectedValueOnce(new Error("服务连接失败")).mockResolvedValue({
    models: [{ id: "art", name: "图片测试模型", sizes: [] }], default_profile_id: "art",
  });
  render(<CreationEntry {...options} draft="灯塔" selectedSkillId="imagegen" imageOptions={imageOptions} />);
  expect(await screen.findByText("服务连接失败")).toBeVisible();
  expect(screen.queryByText("暂无可用的图片生成模型")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重新检查" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
  expect(screen.queryByText("图片测试模型")).toBeNull();
  expect(screen.queryByText("图片生成")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  expect(options.onOpen).toHaveBeenCalledWith("灯塔");
});

it("灵感区独立挂载及亚像素/无效样式下高度测量不崩溃且列数准确", () => {
  const observed: Element[] = [];
  class FakeResizeObserver {
    observe(target: Element) { observed.push(target); }
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.stubGlobal("innerHeight", 1200);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const parent = this.parentElement;
    if (!parent?.classList.contains("creation-inspiration-grid")) {
      return new DOMRect(0, 0, 200, 120);
    }
    const index = Array.prototype.indexOf.call(parent.children, this);
    // 前 3 张位于第一行但带亚像素偏移（0.5px），应识别为 3 列，行距 140px。
    const row = Math.floor(index / 3);
    const top = row === 0 ? (index === 2 ? 200.5 : 200) : 200 + row * 140;
    return new DOMRect(0, top, 180, 120);
  });

  const view = render(
    <CreationInspiration
      accountKey="standalone-grid"
      hasDraft={false}
      getCurrentDraft={() => ""}
      onChoose={vi.fn()}
    />
  );

  expect(observed.some(el => el.classList.contains("creation-inspiration-grid"))).toBe(true);
  expect(within(screen.getByRole("region", { name: "探索创作灵感" })).getAllByRole("article")).toHaveLength(12);

  // 包裹 .home-content（jsdom 默认 paddingBottom 为 ""）时仍按 3 列计算为 12 张，之后 step === 0 保持有效值 12。
  view.rerender(
    <div className="home-content">
      <CreationInspiration
        accountKey="standalone-grid"
        hasDraft={false}
        getCurrentDraft={() => ""}
        onChoose={vi.fn()}
      />
    </div>
  );
  expect(within(screen.getByRole("region", { name: "探索创作灵感" })).getAllByRole("article")).toHaveLength(12);

  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 100, 180, 120));
  act(() => { window.dispatchEvent(new Event("resize")); });
  expect(within(screen.getByRole("region", { name: "探索创作灵感" })).getAllByRole("article")).toHaveLength(12);
});

it("模型不可用时禁用灵感弹窗直接发送（含画图模型不可用与文生图选中下非图片模板）", async () => {
  const options = props();
  const imageOptions = vi.fn().mockResolvedValue({ models: [], default_profile_id: null });
  render(<CreationEntry {...options} selectedSkillId="imagegen" chatModelBlocked imageOptions={imageOptions} />);

  // 等待图片模型不可用状态就绪后，预览图片作品菜单中的“直接发送”应被禁用。
  expect(await screen.findByRole("link", { name: "模型设置" })).toHaveAttribute("href", "#/settings/model");
  fireEvent.click(screen.getAllByRole("button", { name: /^预览提示词：/ })[0]);
  const artDialog = screen.getByRole("dialog");
  fireEvent.click(within(artDialog).getByRole("button", { name: "更多操作" }));
  const artQuickSend = screen.getByRole("menuitem", { name: "直接发送" });
  expect(artQuickSend).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(artQuickSend);
  expect(options.onOpen).not.toHaveBeenCalled();
  fireEvent.click(within(artDialog).getByRole("button", { name: "关闭预览" }));

  // 切换到非图片实用模板并保留对话模型不可用，非图片“直接发送”同样应被禁用且不触发发送。
  fireEvent.click(screen.getByRole("button", { name: "实用模板" }));
  fireEvent.click(screen.getAllByRole("button", { name: /^预览提示词：/ })[0]);
  const tplDialog = screen.getByRole("dialog");
  const tplQuickSend = within(tplDialog).getByRole("button", { name: "直接发送" });
  expect(tplQuickSend).toBeDisabled();
  fireEvent.click(tplQuickSend);
  expect(options.onOpen).not.toHaveBeenCalled();
});

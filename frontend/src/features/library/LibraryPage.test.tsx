import type { ReactElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LibrarySource, LibrarySourceDetail } from "../../types";
import { Toast } from "@base-ui/react/toast";
import { Feedback, FeedbackViewport } from "../../components/ui/Feedback";
import { LibraryPage } from "./LibraryPage";
import type { DocumentReviewService } from "../chat/document-review-service";

const source: LibrarySource = {
  id: 7,
  source_kind: "paste",
  title: "读书笔记",
  original_filename: "",
  mime_type: "text/plain",
  source_uri: "",
  privacy_mode: "redacted",
  enabled: true,
  parse_status: "ready",
  character_count: 120,
  file_available: false,
  created_at: "2026-09-21T00:00:00Z",
  updated_at: "2026-09-21T00:00:00Z"
};

const detail: LibrarySourceDetail = {
  ...source,
  content: "问题 reader@example.com",
  redacted_content: "问题 [邮箱已隐藏]",
  metadata: {}
};

function props() {
  return {
    editor: { name: "", privacyMode: "redacted" as const },
    sources: [source],
    folders: [{ id: 3, name: "项目资料" }],
    busy: false,
    sourceBusy: false,
    enhancedParse: false,
    onChange: vi.fn(),
    onEnhancedParseChange: vi.fn(),
    onImportFiles: vi.fn(),
    onCreateText: vi.fn().mockResolvedValue(undefined),
    onLoadSource: vi.fn().mockResolvedValue(detail),
    onUpdateSource: vi.fn().mockResolvedValue(undefined),
    onDownloadSource: vi.fn().mockResolvedValue(undefined),
    onDeleteSource: vi.fn().mockResolvedValue(undefined),
    onSave: vi.fn().mockResolvedValue(true),
    onOrganizeSource: vi.fn().mockResolvedValue(undefined),
    onCreateFolder: vi.fn().mockResolvedValue(undefined),
    onUseForChat: vi.fn().mockResolvedValue(undefined)
  };
}

function renderWithTools(ui: ReactElement) {
  const view = render(ui);
  const more = screen.queryByRole("button", { name: "文件更多选项" });
  if (more) {
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("button", { name: "搜索与筛选" }));
  }
  return view;
}

async function preview() {
  fireEvent.click(screen.getByRole("button", { name: "预览 读书笔记" }));
  return screen.findByRole("dialog", { name: "文件快速预览" });
}

describe("file library (MyFilesView)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("offers explicit full review in file preview without enabling knowledge indexing", async () => {
    const target = { source_kind: "library" as const, source_id: 7, source_revision: "a".repeat(64) };
    const service = {
      list: vi.fn().mockResolvedValue({ jobs: [] }),
      create: vi.fn().mockResolvedValue({
        id: "review",
        kind: "document.review",
        status: "queued",
        revision: 1,
        request: { target },
        checkpoint: {},
        cancel_requested: false
      })
    } as unknown as DocumentReviewService;
    const p = props();
    p.onLoadSource.mockResolvedValue({ ...detail, source_revision: target.source_revision, enabled: false });
    render(<LibraryPage {...p} documentReviewService={service} />);
    await preview();
    fireEvent.click(await screen.findByText("全文审阅"));
    fireEvent.click(screen.getByRole("button", { name: "开始全文审阅" }));
    await waitFor(() => expect(service.create).toHaveBeenCalledWith(expect.objectContaining({ target })));
    expect(p.onUpdateSource).not.toHaveBeenCalled();
    expect(p.onUseForChat).not.toHaveBeenCalled();
  });

  it("accepts dropped files in the empty page without an upload button", async () => {
    const p = props();
    const view = render(<LibraryPage {...p} sources={[]} />);
    expect(screen.queryByRole("button", { name: "上传文件" })).not.toBeInTheDocument();
    expect(screen.getByText("将文件拖入此处，开始整理资料。")).toBeInTheDocument();
    const browser = view.container.querySelector(".fl-browser")!;
    const file = new File(["example"], "笔记.txt", { type: "text/plain" });
    fireEvent.dragOver(browser, { dataTransfer: { files: [file] } });
    expect(screen.getByText("松开即可添加文件")).toBeInTheDocument();
    fireEvent.drop(browser, { dataTransfer: { files: [file] } });
    await waitFor(() => expect(p.onImportFiles).toHaveBeenCalledWith([file], null));
    expect(screen.queryByText("松开即可添加文件")).not.toBeInTheDocument();
  });

  it("exposes file types without knowledge tab or collection controls and initially hides search tools", () => {
    render(<LibraryPage {...props()} />);
    const tabs = screen.getByRole("navigation", { name: "我的文件类型" });
    expect(within(tabs).getAllByRole("button").map((button) => button.textContent)).toEqual(["全部", "图像", "文档", "视频"]);
    expect(tabs.closest("header")).toHaveClass("fl-header");
    expect(screen.queryByRole("button", { name: "知识" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "搜索文件名或内容" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "筛选" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("筛选目录")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("选择主题集合")).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "文件视图" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "添加" })).toBeInTheDocument();
    expect(screen.getByLabelText("选择上传文件")).toHaveAttribute("accept", ".png,.jpg,.jpeg,.webp,.pdf,.docx,.txt,.md");
  });

  it("shows only pictures in the gallery and keeps document controls in the list", async () => {
    const image = { ...source, id: 8, title: "海边照片", mime_type: "image/png" };
    const p = props();
    renderWithTools(<LibraryPage {...p} sources={[source, image]} />);
    const gallery = screen.getByRole("group", { name: "图片列表" });
    expect(gallery).toHaveClass("fl-image-gallery");
    expect(within(gallery).getByRole("button", { name: "预览 海边照片" })).toBeInTheDocument();
    expect(within(screen.getByRole("table", { name: "文件列表" })).getByRole("button", { name: "预览 读书笔记" })).toBeInTheDocument();
    expect(within(gallery).queryByRole("checkbox")).not.toBeInTheDocument();
    expect(within(gallery).queryByRole("button", { name: "操作 海边照片" })).not.toBeInTheDocument();
    expect(within(gallery).queryByText("海边照片")).not.toBeInTheDocument();
    expect(gallery.querySelectorAll("button")).toHaveLength(1);
    expect(screen.getByRole("contentinfo")).toHaveTextContent("单击文件行快速预览");
    expect(screen.getByRole("contentinfo")).toHaveTextContent("双击完整打开");
    expect(screen.getByRole("contentinfo")).toHaveTextContent("单击图片打开大图");
    fireEvent.click(screen.getByLabelText("选择当前全部文件"));
    expect(screen.getByText("已选 1 个文件")).toBeInTheDocument();
    expect(screen.getByLabelText("选择 读书笔记")).toBeChecked();
    expect(screen.queryByLabelText("选择 海边照片")).not.toBeInTheDocument();
    expect(p.onLoadSource).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "网格视图" }));
    fireEvent.click(screen.getByRole("button", { name: "列表视图" }));
    expect(gallery).toHaveClass("fl-image-gallery");
    expect(screen.getByRole("table", { name: "文件列表" })).not.toHaveClass("fl-grid");
    fireEvent.click(within(gallery).getByRole("button", { name: "预览 海边照片" }));
    await waitFor(() => expect(p.onLoadSource).toHaveBeenCalledWith(8));
  });

  it("reveals secondary controls only when requested and keeps active filters visible", () => {
    renderWithTools(<LibraryPage {...props()} />);
    expect(screen.queryByRole("button", { name: "上传文件" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "文件设置" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("筛选来源")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    expect(screen.getByRole("button", { name: "上传文件" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "新建笔记" })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("button", { name: "添加" }), { key: "Escape" });
    expect(screen.queryByRole("button", { name: "上传文件" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "筛选" }));
    fireEvent.change(screen.getByLabelText("筛选来源"), { target: { value: "chat" } });
    fireEvent.click(screen.getByRole("button", { name: "筛选" }));
    expect(screen.queryByLabelText("筛选来源")).not.toBeInTheDocument();
    expect(screen.getByText("对话成果")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "筛选" })).toHaveClass("is-filtered");
    expect(screen.getByLabelText("1 个筛选条件")).toHaveTextContent("1");
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(screen.getByRole("button", { name: "筛选" })).not.toHaveClass("is-filtered");
    expect(screen.queryByLabelText("1 个筛选条件")).not.toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: "知识库状态" })).not.toBeInTheDocument();
    expect(screen.getByRole("table", { name: "文件列表" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "列表视图" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "网格视图" }));
    expect(screen.getByRole("table")).toHaveClass("fl-grid");
    expect(screen.getByRole("button", { name: "网格视图" })).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps directory selection visible when filters are cleared", () => {
    renderWithTools(<LibraryPage {...props()} />);
    const directory = screen.getByLabelText("筛选目录");
    expect(directory.closest("label")).not.toHaveClass("is-active");
    fireEvent.change(directory, { target: { value: "unfiled" } });
    expect(directory.closest("label")).toHaveClass("is-active");
    expect(screen.getByRole("button", { name: "预览 读书笔记" })).toBeInTheDocument();
    fireEvent.change(directory, { target: { value: "3" } });
    expect(directory.closest("label")).toHaveClass("is-active");
    expect(screen.queryByRole("button", { name: "预览 读书笔记" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "筛选" }));
    fireEvent.change(screen.getByLabelText("筛选来源"), { target: { value: "chat" } });
    fireEvent.click(screen.getByRole("button", { name: "关闭筛选" }));
    expect(screen.getByText("没有找到匹配的文件")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(directory).toHaveValue("3");
    expect(directory.closest("label")).toHaveClass("is-active");
  });

  it("shows the selected time order and sorts files accordingly", () => {
    renderWithTools(
      <LibraryPage
        {...props()}
        sources={[source, { ...source, id: 8, title: "最新笔记", updated_at: "2026-10-19T00:00:00Z" }]}
      />
    );
    const titles = () =>
      within(screen.getByRole("table", { name: "文件列表" }))
        .getAllByRole("button", { name: /^预览 / })
        .map((button) => button.getAttribute("aria-label"));
    const sort = screen.getByRole("button", { name: "按时间从旧到新" });
    expect(sort).toHaveTextContent("最新优先");
    expect(sort).toHaveAttribute("aria-pressed", "false");
    expect(titles()).toEqual(["预览 最新笔记", "预览 读书笔记"]);
    fireEvent.click(sort);
    expect(sort).toHaveTextContent("最早优先");
    expect(sort).toHaveAttribute("aria-pressed", "true");
    expect(titles()).toEqual(["预览 读书笔记", "预览 最新笔记"]);
    fireEvent.click(sort);
    expect(sort).toHaveTextContent("最新优先");
    expect(titles()).toEqual(["预览 最新笔记", "预览 读书笔记"]);
  });

  it("previews filenames without selecting and opens the reader without loading the file twice", async () => {
    const p = props();
    renderWithTools(<LibraryPage {...p} />);
    const row = screen.getByRole("button", { name: "预览 读书笔记" }).closest("tr")!;
    const pane = await preview();
    expect(within(pane).getByRole("heading", { name: "读书笔记" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "选择 读书笔记" })).not.toBeChecked();
    expect(screen.queryByRole("toolbar", { name: "批量文件操作" })).not.toBeInTheDocument();
    expect(row).toHaveClass("is-previewing");
    fireEvent.doubleClick(row);
    expect(screen.getByRole("region", { name: "文件阅读器" })).toBeInTheDocument();
    expect(p.onLoadSource).toHaveBeenCalledOnce();
  });

  it("traps focus in the mobile preview and restores focus after closing", async () => {
    const p = props();
    renderWithTools(<LibraryPage {...p} />);
    const opener = screen.getByRole("button", { name: "预览 读书笔记" });
    opener.focus();
    const pane = await preview();
    expect(pane).toHaveAttribute("aria-modal", "true");
    expect(document.querySelector(".fl-browser")).toHaveAttribute("inert");
    await waitFor(() => expect(within(pane).getByRole("button", { name: "关闭快速预览" })).toHaveFocus());
    fireEvent.keyDown(pane, { key: "Tab" });
    expect(within(pane).getByRole("button", { name: "关闭快速预览" })).toHaveFocus();
    fireEvent.keyDown(pane, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "文件快速预览" })).not.toBeInTheDocument());
    expect(opener).toHaveFocus();
    expect(document.body.style.overflow).toBe("");
  });

  it("keeps checkbox and file actions separate from reading and exposes batch actions directly", () => {
    const p = props();
    renderWithTools(<LibraryPage {...p} />);
    const checkbox = screen.getByRole("checkbox", { name: "选择 读书笔记" });
    fireEvent.click(checkbox);
    fireEvent.doubleClick(checkbox);
    const toolbar = screen.getByRole("toolbar", { name: "批量文件操作" });
    expect(within(toolbar).queryByRole("button", { name: "加入知识库" })).not.toBeInTheDocument();
    expect(within(toolbar).queryByRole("button", { name: "移出知识库" })).not.toBeInTheDocument();
    expect(within(toolbar).getByRole("button", { name: "移动" })).toBeInTheDocument();
    expect(within(toolbar).queryByRole("button", { name: "加入主题集合" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "操作 读书笔记" }));
    expect(screen.getByRole("button", { name: "快速预览" })).toBeInTheDocument();
    expect(p.onLoadSource).not.toHaveBeenCalled();
  });

  it("supports keyboard preview and full reading without changing file selections", async () => {
    const p = props();
    renderWithTools(<LibraryPage {...p} />);
    const row = screen.getByRole("button", { name: "预览 读书笔记" }).closest("tr")!;
    fireEvent.keyDown(row, { key: " ", code: "Space" });
    await screen.findByRole("dialog", { name: "文件快速预览" });
    expect(screen.getByRole("checkbox", { name: "选择 读书笔记" })).not.toBeChecked();
    fireEvent.keyDown(row, { key: "Enter" });
    expect(screen.getByRole("region", { name: "文件阅读器" })).toBeInTheDocument();
    expect(p.onLoadSource).toHaveBeenCalledOnce();
  });

  it("closes the filter popover with Escape without closing the reading panel", async () => {
    renderWithTools(<LibraryPage {...props()} />);
    await preview();
    const trigger = screen.getByRole("button", { name: "筛选" });
    trigger.focus();
    fireEvent.click(trigger);
    const panel = screen.getByRole("dialog", { name: "文件筛选" });
    await waitFor(() => expect(within(panel).getByRole("button", { name: "关闭筛选" })).toHaveFocus());
    fireEvent.keyDown(within(panel).getByRole("combobox", { name: "筛选来源" }), { key: "Escape" });
    expect(panel).not.toBeInTheDocument();
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.getByRole("dialog", { name: "文件快速预览" })).toBeInTheDocument();
  });

  it("opens a saved result directly and consumes the initial source once", async () => {
    const p = props(),
      consumed = vi.fn();
    const view = renderWithTools(<LibraryPage {...p} initialSourceId={7} onInitialSourceConsumed={consumed} />);
    await screen.findByText("问题 reader@example.com");
    expect(screen.getByRole("button", { name: "返回我的文件" })).toBeInTheDocument();
    expect(p.onLoadSource).toHaveBeenCalledWith(7);
    expect(consumed).toHaveBeenCalledOnce();
    view.rerender(<LibraryPage {...p} initialSourceId={null} onInitialSourceConsumed={consumed} />);
    expect(p.onLoadSource).toHaveBeenCalledOnce();
  });

  it("keeps categories in the module and protects AI text", async () => {
    const p = props();
    renderWithTools(<LibraryPage {...p} />);
    expect(screen.getByRole("navigation", { name: "我的文件类型" })).toHaveTextContent(/全部.*图像.*文档.*视频/);
    const pane = await preview();
    await waitFor(() => expect(p.onOrganizeSource).toHaveBeenCalledWith(7, { opened: true }));
    fireEvent.click(within(pane).getByRole("button", { name: "AI 读取内容" }));
    expect(pane).toHaveTextContent("[邮箱已隐藏]");
    expect(pane).not.toHaveTextContent("reader@example.com");
    fireEvent.click(screen.getByRole("button", { name: "编辑正文" }));
    fireEvent.change(screen.getByLabelText("编辑资料正文"), { target: { value: "校正内容" } });
    fireEvent.click(screen.getByRole("button", { name: "保存正文" }));
    await waitFor(() => expect(p.onUpdateSource).toHaveBeenCalledWith(7, { content: "校正内容" }));
  });

  it("filters files by type", () => {
    const p = props();
    renderWithTools(
      <LibraryPage
        {...p}
        sources={[
          source,
          { ...source, id: 8, title: "照片", mime_type: "image/png" },
          { ...source, id: 9, title: "影片", mime_type: "video/mp4" }
        ]}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "图像" }));
    expect(screen.getByRole("button", { name: "预览 照片" })).toBeInTheDocument();
    expect(screen.queryByText("影片")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "视频" }));
    expect(screen.getByText("影片")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "预览 照片" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "文档" }));
    expect(screen.getByText("读书笔记")).toBeInTheDocument();
    expect(screen.queryByText("影片")).not.toBeInTheDocument();
  });

  it("keeps file filters clean without knowledge-status controls", () => {
    const image = { ...source, id: 8, title: "照片", mime_type: "image/png", enabled: false };
    renderWithTools(<LibraryPage {...props()} sources={[source, image]} />);
    expect(screen.queryByRole("columnheader", { name: "知识库状态" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "筛选" }));
    expect(screen.getByRole("combobox", { name: "筛选来源" })).toBeInTheDocument();
    expect(screen.queryByLabelText("筛选知识库状态")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭筛选" }));
    fireEvent.click(screen.getByRole("button", { name: "图像" }));
    expect(screen.getByRole("button", { name: "预览 照片" })).toBeInTheDocument();
  });

  it("preserves search and directory when changing file type and clears empty results", () => {
    renderWithTools(<LibraryPage {...props()} />);
    fireEvent.change(screen.getByLabelText("筛选目录"), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText("搜索文件名或内容"), { target: { value: "笔记" } });
    fireEvent.click(screen.getByRole("button", { name: "图像" }));
    expect(screen.getByLabelText("筛选目录")).toHaveValue("3");
    expect(screen.getByLabelText("搜索文件名或内容")).toHaveValue("笔记");
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(screen.getByLabelText("筛选目录")).toHaveValue("3");
    expect(screen.getByLabelText("搜索文件名或内容")).toHaveValue("");
    expect(screen.getByRole("button", { name: "全部" })).toHaveAttribute("aria-current", "page");
  });

  it("opens images in a clean large viewer without knowledge-base footer", async () => {
    vi.stubGlobal("URL", { createObjectURL: vi.fn().mockReturnValue("blob:library-cat"), revokeObjectURL: vi.fn() });
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });
    const image: LibrarySource = {
      ...source,
      id: 8,
      title: "小猫",
      original_filename: "小猫.png",
      mime_type: "image/png",
      file_available: true,
      enabled: false,
      character_count: 0,
      parse_status: "failed"
    };
    const p = props();
    p.onLoadSource.mockResolvedValue({ ...detail, ...image, content: "", redacted_content: "" });
    const loadOriginal = vi.fn().mockResolvedValue(new Blob(["image"], { type: "image/png" }));
    const loadThumbnail = vi.fn().mockResolvedValue(new Blob(["thumb"], { type: "image/webp" }));
    render(<LibraryPage {...p} sources={[image]} onLoadOriginal={loadOriginal} onLoadThumbnail={loadThumbnail} />);
    // 网格缩略图只读取后端缩略图，打开预览前不下载原图。
    await waitFor(() => expect(loadThumbnail).toHaveBeenCalledWith(expect.objectContaining({ id: image.id }), expect.any(AbortSignal)));
    expect(loadOriginal).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "预览 小猫" }));
    expect(screen.queryByRole("dialog", { name: "文件快速预览" })).not.toBeInTheDocument();
    const viewer = await screen.findByRole("dialog", { name: "小猫.png 预览" });
    expect(await within(viewer).findByRole("img")).toHaveAttribute("src", "blob:library-cat");
    expect(within(viewer).queryByRole("button", { name: "加入知识库" })).not.toBeInTheDocument();
    expect(within(viewer).getByRole("button", { name: "放大图片" })).toBeInTheDocument();
    expect(loadOriginal).toHaveBeenCalledWith(expect.objectContaining({ id: image.id }), expect.any(AbortSignal));

    fireEvent.keyDown(viewer, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.doubleClick(screen.getByRole("button", { name: "预览 小猫" }));
    await screen.findByRole("dialog", { name: "小猫.png 预览" });
    expect(screen.queryByRole("region", { name: "文件阅读器" })).not.toBeInTheDocument();
  });

  it("creates redacted notes in the current folder without enabling knowledge base", async () => {
    const p = props();
    renderWithTools(<LibraryPage {...p} />);
    fireEvent.change(screen.getByLabelText("筛选目录"), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    fireEvent.click(screen.getByRole("button", { name: "新建笔记" }));
    fireEvent.change(screen.getByLabelText("文件名称"), { target: { value: "会议纪要" } });
    fireEvent.change(screen.getByLabelText("笔记内容"), { target: { value: "检索评测" } });
    fireEvent.click(screen.getByRole("button", { name: "创建笔记" }));
    await waitFor(() => expect(p.onCreateText).toHaveBeenCalledWith("会议纪要", "检索评测", "redacted", 3));
  });

  it("undoes a completed trash operation from the shared notification without deleting files", async () => {
    const p = props();
    const manager = Toast.createToastManager<object>();
    renderWithTools(<Feedback.Provider value={manager}>
      <LibraryPage {...p} />
      <Toast.Provider toastManager={manager}><FeedbackViewport /></Toast.Provider>
    </Feedback.Provider>);
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 读书笔记" }));
    fireEvent.click(screen.getByRole("button", { name: "更多文件操作" }));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    fireEvent.click(screen.getByRole("button", { name: "移入回收站" }));
    fireEvent.click(await screen.findByRole("button", { name: "撤销" }));
    await screen.findByText("文件已恢复");
    expect(p.onOrganizeSource.mock.calls).toEqual([[7, { trashed: true }], [7, { trashed: false }]]);
    expect(p.onDeleteSource).not.toHaveBeenCalled();
  });

  it("trashes reversibly with knowledge removal notice and keeps permanent delete open on failure", async () => {
    const p = props();
    let failDeletion!: (error: Error) => void;
    p.onDeleteSource.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        failDeletion = reject;
      })
    );
    const view = renderWithTools(<LibraryPage {...p} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 读书笔记" }));
    fireEvent.click(screen.getByRole("button", { name: "更多文件操作" }));
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(p.onDeleteSource).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "移入回收站" })).toHaveTextContent("可以恢复");
    fireEvent.click(screen.getByRole("button", { name: "移入回收站" }));
    await waitFor(() => expect(p.onOrganizeSource).toHaveBeenCalledWith(7, { trashed: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    view.rerender(<LibraryPage {...p} sources={[{ ...source, trashed_at: "2026-10-06T08:00:00Z" }]} />);
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("文件范围"), { target: { value: "trash" } });
    expect(screen.getByText("恢复后可预览文件")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "恢复 读书笔记" }));
    await waitFor(() => expect(p.onOrganizeSource).toHaveBeenCalledWith(7, { trashed: false }));
    await waitFor(() => expect(screen.getByRole("button", { name: "恢复 读书笔记" })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 读书笔记" }));
    fireEvent.click(screen.getByRole("button", { name: "永久删除" }));
    expect(p.onDeleteSource).not.toHaveBeenCalled();
    const confirmation = screen.getByRole("alertdialog", { name: "永久删除" });
    expect(confirmation).toHaveAccessibleDescription("永久删除 1 个文件及原件？此操作无法恢复。");
    const close = within(confirmation).getByRole("button", { name: "关闭弹窗" });
    await waitFor(() => expect(close).toHaveFocus());
    fireEvent.click(within(confirmation).getByRole("button", { name: "永久删除" }));
    expect(p.onDeleteSource).toHaveBeenCalledExactlyOnceWith(7);
    expect(close).toBeDisabled();
    expect(within(confirmation).getByRole("button", { name: "取消" })).toBeDisabled();
    fireEvent.keyDown(confirmation, { key: "Escape" });
    expect(confirmation).toBeInTheDocument();

    failDeletion(new Error("永久删除失败"));
    expect(await within(confirmation).findByRole("alert")).toHaveTextContent("永久删除失败");
    expect(close).toBeEnabled();
    fireEvent.click(within(confirmation).getByRole("button", { name: "永久删除" }));
    await waitFor(() => expect(confirmation).not.toBeInTheDocument());
    expect(p.onDeleteSource.mock.calls).toEqual([[7], [7]]);
  });

  it("moves selected files and uses selected IDs for chat without adding to knowledge base", async () => {
    const p = props();
    renderWithTools(<LibraryPage {...p} sources={[source, { ...source, id: 8, title: "会议笔记" }]} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "选择当前全部文件" }));
    fireEvent.click(screen.getByRole("button", { name: "用于对话" }));
    expect(p.onUseForChat).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "用于新对话" })).toHaveTextContent("当前文件副本");
    fireEvent.click(screen.getByRole("button", { name: "创建对话" }));
    await waitFor(() => expect(p.onUseForChat).toHaveBeenCalledWith([8, 7]));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("checkbox", { name: "选择当前全部文件" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "移动" })).not.toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: "移动" }));
    fireEvent.change(screen.getByLabelText("目标文件夹"), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "移动文件" }));
    await waitFor(() => expect(p.onOrganizeSource).toHaveBeenCalledWith(7, { folder_id: 3 }));
    expect(p.onOrganizeSource).toHaveBeenCalledWith(8, { folder_id: 3 });
  });

  it("ignores stale search results", async () => {
    let complete!: (value: LibrarySource[]) => void;
    const search = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          })
      )
      .mockResolvedValue([]);
    renderWithTools(<LibraryPage {...props()} onSearchSources={search} />);
    fireEvent.change(screen.getByLabelText("搜索文件名或内容"), { target: { value: "正文" } });
    await waitFor(() => expect(search).toHaveBeenCalledWith("正文", expect.any(AbortSignal)));
    fireEvent.change(screen.getByLabelText("搜索文件名或内容"), { target: { value: "不存在" } });
    await waitFor(() => expect(search).toHaveBeenCalledWith("不存在", expect.any(AbortSignal)));
    expect(search.mock.calls[0][1].aborted).toBe(true);
    complete([source]);
    await waitFor(() => expect(screen.queryByRole("table")).not.toBeInTheDocument());
  });

  it("opens file preferences dialog with optional name", () => {
    render(<LibraryPage {...props()} />);
    fireEvent.click(screen.getByRole("button", { name: "文件更多选项" }));
    fireEvent.click(screen.getByRole("button", { name: "文件设置" }));
    expect(screen.getByLabelText("称呼")).not.toBeRequired();
  });

  it("does not reopen cancelled previews", async () => {
    let complete!: (value: LibrarySourceDetail) => void;
    renderWithTools(
      <LibraryPage
        {...props()}
        onLoadSource={() =>
          new Promise((resolve) => {
            complete = resolve;
          })
        }
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "操作 读书笔记" }));
    fireEvent.click(screen.getByRole("button", { name: "快速预览" }));
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    complete(detail);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "文件快速预览" })).not.toBeInTheDocument());
  });

  it("combines directory, origin and content search", async () => {
    const p = props();
    const files: LibrarySource[] = [
      { ...source, folder_id: 3 },
      { ...source, id: 8, title: "对话纪要", folder_id: 3, source_kind: "upload", source_uri: "chat:1:2", enabled: false },
      { ...source, id: 9, title: "其他目录", folder_id: null, source_kind: "upload", source_uri: "chat:1:3", enabled: false }
    ];
    const search = vi.fn().mockResolvedValue(files);
    renderWithTools(<LibraryPage {...p} sources={files} onSearchSources={search} />);
    fireEvent.change(screen.getByLabelText("筛选目录"), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "筛选" }));
    fireEvent.change(screen.getByLabelText("筛选来源"), { target: { value: "chat" } });
    fireEvent.change(screen.getByLabelText("搜索文件名或内容"), { target: { value: "正文关键词" } });
    await waitFor(() => expect(search).toHaveBeenCalledWith("正文关键词", expect.any(AbortSignal)));
    expect(await screen.findByText("对话纪要")).toBeInTheDocument();
    expect(screen.queryByText("读书笔记")).not.toBeInTheDocument();
    expect(screen.queryByText("其他目录")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(screen.getByText("读书笔记")).toBeInTheDocument();
    expect(screen.getByLabelText("搜索文件名或内容")).toHaveValue("");
    expect(screen.getByLabelText("筛选目录")).toHaveValue("3");
  });

  it("clears selections when a filter hides their files", () => {
    renderWithTools(<LibraryPage {...props()} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 读书笔记" }));
    fireEvent.click(screen.getByRole("button", { name: "筛选" }));
    fireEvent.change(screen.getByLabelText("筛选来源"), { target: { value: "chat" } });
    expect(screen.queryByText("已选 1 个文件")).not.toBeInTheDocument();
    expect(screen.getByText("没有找到匹配的文件")).toBeInTheDocument();
  });

  it("disables 用于对话 on files without readable text and hides knowledge-base actions", async () => {
    const emptyVideo: LibrarySource = {
      ...source,
      id: 11,
      title: "演示视频.mp4",
      mime_type: "video/mp4",
      character_count: 0,
      text_parse_status: "not_required",
      parse_status: "failed",
      enabled: false
    };
    const p = props();
    p.onLoadSource.mockResolvedValue({ ...detail, ...emptyVideo, content: "", redacted_content: "" });
    renderWithTools(<LibraryPage {...p} sources={[emptyVideo]} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 演示视频.mp4" }));
    expect(screen.getByRole("button", { name: "用于对话" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "加入知识库" })).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("请先提取图片文字或补充文字说明");

    fireEvent.click(screen.getByRole("button", { name: "预览 演示视频.mp4" }));
    const pane = await screen.findByRole("dialog", { name: "文件快速预览" });
    expect(within(pane).queryByRole("button", { name: "加入知识库" })).not.toBeInTheDocument();
    expect(within(pane).getByRole("button", { name: "用于对话" })).toBeDisabled();
  });

  it("blocks chat batches beyond the send limit", async () => {
    const p = props();
    renderWithTools(
      <LibraryPage
        {...p}
        sources={Array.from({ length: 9 }, (_, i) => ({ ...source, id: i + 7, title: `资料${i}` }))}
      />
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "选择当前全部文件" }));
    expect(screen.getByRole("button", { name: "用于对话" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("最多带入 8 个文件");
  });
});

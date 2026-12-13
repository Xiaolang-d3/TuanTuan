import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentViewer, previewFormat } from "./DocumentViewer";
vi.mock("../../features/library/PdfReader", () => ({ default: ({ bytes }: { bytes: Uint8Array }) => <div>{new TextDecoder().decode(bytes)}</div> }));
const file = (text: string) => { const bytes = new TextEncoder().encode(text); return { size: bytes.length, arrayBuffer: async () => bytes.buffer } as Blob; };
afterEach(cleanup);

describe("shared document content", () => {
  it("detects supported formats and hands PDF original bytes to the existing reader", async () => {
    expect(previewFormat("测试.PDF")).toBe("pdf");
    expect(previewFormat("报告.DOCX")).toBe("word");
    expect(previewFormat("笔记.MD")).toBe("markdown");
    expect(previewFormat("照片.webp")).toBe("image");
    render(<DocumentViewer file={file("%PDF-test")} format="pdf" title="测试.pdf" />);
    expect(await screen.findByText("%PDF-test")).toBeInTheDocument();
  });
  it("renders Markdown as content, not executable or remotely loaded elements", async () => {
    const view = render(<DocumentViewer file={file("# 文档标题\n\n|任务|状态|\n|---|---|\n|附件|完成|\n\n![外链](https://example.test/track.png)\n\n<script>bad()</script>")} format="markdown" title="笔记.md" />);
    expect(await screen.findByRole("heading", { name: "文档标题" })).toBeVisible();
    expect(screen.getByRole("table")).toHaveTextContent("完成");
    expect(view.container.querySelector("script, img")).toBeNull();
  });
  it("does not show a late read after changing the selected file", async () => {
    let finish!: (value: ArrayBuffer) => void;
    const old = { size: 10, arrayBuffer: () => new Promise<ArrayBuffer>(resolve => { finish = resolve; }) } as Blob;
    const view = render(<DocumentViewer file={old} format="text" title="old.txt" />);
    view.rerender(<DocumentViewer file={file("当前正文")} format="text" title="new.txt" />);
    expect(await screen.findByText("当前正文")).toBeInTheDocument();
    finish(new TextEncoder().encode("迟到正文").buffer);
    await waitFor(() => expect(screen.queryByText("迟到正文")).not.toBeInTheDocument());
  });
  it("falls back to previously extracted Word text and refuses oversized PDF reads", async () => {
    const view = render(<DocumentViewer file={file("invalid docx")} format="word" title="报告.docx" fallbackText="原有提取文字" />);
    expect(await screen.findByText("原有提取文字")).toBeInTheDocument();
    expect(screen.getByText(/完整排版请下载原文件查看/)).toBeInTheDocument();
    const arrayBuffer = vi.fn();
    const oversized = new Blob();
    Object.defineProperties(oversized, {
      size: { value: 100 * 1024 * 1024 },
      arrayBuffer: { value: arrayBuffer },
    });
    view.rerender(<DocumentViewer file={oversized} format="pdf" title="大文件.pdf" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("PDF 过大");
    expect(arrayBuffer).not.toHaveBeenCalled();
  });
});

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ getDocument: vi.fn(), render: vi.fn(), cancel: vi.fn(), destroy: vi.fn() }));
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({
  GlobalWorkerOptions: {}, getDocument: mocks.getDocument,
  TextLayer: class {
    textDivs: HTMLElement[];
    constructor({ container, textContentSource }: { container: HTMLElement; textContentSource: string[] }) {
      this.textDivs = textContentSource.map(text => {
        const span = document.createElement("span");
        span.textContent = text;
        container.append(span);
        return span;
      });
    }
    async render() {}
    cancel() {}
  }
}));
import PdfReader from "./PdfReader";

describe("PDF original reader", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });
  it("marks partial PDF runs only on the cited page and keeps the page when text extraction fails", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const page = {
      getViewport: () => ({ width: 595, height: 842, scale: 1 }), render: mocks.render,
      getTextContent: vi.fn().mockResolvedValueOnce(["起始第三", "页事实结束"]).mockRejectedValue(new Error("no text"))
    };
    mocks.render.mockReturnValue({ promise: Promise.resolve(), cancel: mocks.cancel });
    const pdf = { numPages: 3, getPage: vi.fn().mockResolvedValue(page) };
    mocks.getDocument.mockReturnValue({ promise: Promise.resolve(pdf), destroy: mocks.destroy });
    const view = render(<PdfReader bytes={new Uint8Array([1])} title="来源" initialPage={2} excerpt="第三 页事实" />);
    await waitFor(() => expect([...view.container.querySelectorAll("mark")].map(node => node.textContent)).toEqual(["第三", "页事实"]));
    const frame = screen.getByRole("region", { name: "PDF 页面" });
    expect(frame).toHaveAttribute("tabindex", "0");
    fireEvent.keyDown(frame, { key: "ArrowRight" });
    await waitFor(() => expect(pdf.getPage).toHaveBeenCalledWith(3));
    expect(view.container.querySelector("mark")).toBeNull();
    expect(page.getTextContent).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(frame, { key: "ArrowLeft" });
    expect(await screen.findByText(/仅定位到第 2 页/)).toBeVisible();
    expect(screen.getByRole("img", { name: "来源，第 2 页" })).toBeVisible();
  });
  it("does not highlight a clamped page or repeated excerpt", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const page = {
      getViewport: () => ({ width: 595, height: 842, scale: 1, userUnit: 1 }), render: mocks.render,
      getTextContent: vi.fn().mockResolvedValue(["第一句", "第一句"])
    };
    mocks.render.mockReturnValue({ promise: Promise.resolve(), cancel: mocks.cancel });
    const pdf = { numPages: 1, getPage: vi.fn().mockResolvedValue(page) };
    mocks.getDocument.mockReturnValue({ promise: Promise.resolve(pdf), destroy: mocks.destroy });
    const bytes = new Uint8Array([1]);
    const view = render(<PdfReader bytes={bytes} title="来源" initialPage={3} excerpt="第一句" />);
    expect(await screen.findByText(/没有引用页/)).toBeVisible();
    expect(page.getTextContent).not.toHaveBeenCalled();
    view.rerender(<PdfReader bytes={bytes} title="来源" initialPage={1} excerpt="第一句" />);
    expect(await screen.findByText(/仅定位到第 1 页/)).toBeVisible();
    expect(view.container.querySelector("mark")).toBeNull();
  });
  it("starts at the cited page and bounds an out-of-range target", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const page = { getViewport: () => ({ width: 595, height: 842 }), render: mocks.render };
    mocks.render.mockReturnValue({ promise: Promise.resolve(), cancel: mocks.cancel });
    const pdf = { numPages: 3, getPage: vi.fn().mockResolvedValue(page) };
    mocks.getDocument.mockReturnValue({ promise: Promise.resolve(pdf), destroy: mocks.destroy });
    const bytes = new Uint8Array([37, 80, 68, 70]);
    const view = render(<PdfReader bytes={bytes} title="来源" initialPage={3} />);
    await waitFor(() => expect(pdf.getPage).toHaveBeenCalledWith(3));
    view.rerender(<PdfReader bytes={bytes} title="来源" initialPage={99} />);
    expect(screen.getByText("3 / 3")).toBeVisible();
    view.rerender(<PdfReader bytes={bytes} title="来源" initialPage={2} />);
    await waitFor(() => expect(pdf.getPage).toHaveBeenCalledWith(2));
  });
  it("renders the original, bounds pages and cancels superseded renders", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      }
    );
    const page = {
      getViewport: ({ scale }: { scale: number }) => ({ width: 595 * scale, height: 842 * scale }),
      render: mocks.render
    };
    mocks.render.mockReturnValue({ promise: Promise.resolve(), cancel: mocks.cancel });
    const pdf = { numPages: 2, getPage: vi.fn().mockResolvedValue(page) };
    mocks.getDocument.mockReturnValue({ promise: Promise.resolve(pdf), destroy: mocks.destroy });
    const view = render(<PdfReader bytes={new Uint8Array([37, 80, 68, 70])} title="资料" />);
    await waitFor(() => expect(mocks.render).toHaveBeenCalled());
    expect(mocks.getDocument).toHaveBeenCalledWith(
      expect.objectContaining({ data: new Uint8Array([37, 80, 68, 70]), useWorkerFetch: false })
    );
    expect(screen.getByRole("button", { name: "上一页" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "下一页" }));
    await waitFor(() => expect(pdf.getPage).toHaveBeenCalledWith(2));
    expect(screen.getByRole("button", { name: "下一页" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "放大 PDF" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "适应宽度" })).toHaveTextContent("125%"));
    expect(mocks.cancel).toHaveBeenCalled();
    view.unmount();
    expect(mocks.destroy).toHaveBeenCalled();
  });
  it("shows a recoverable message for malformed originals", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      }
    );
    mocks.getDocument.mockReturnValue({ promise: Promise.reject(new Error("broken PDF")), destroy: mocks.destroy });
    render(<PdfReader bytes={new Uint8Array([0])} title="损坏文件" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("请下载原文件检查");
    expect(screen.getByRole("button", { name: "下一页" })).toBeDisabled();
  });
});

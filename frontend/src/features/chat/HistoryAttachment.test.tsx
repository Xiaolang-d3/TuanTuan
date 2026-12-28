import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AttachmentThumbnailContext, HistoryAttachment } from "./HistoryAttachment";
import type { ChatAttachment } from "./types";

const image: ChatAttachment = { id: "image", kind: "image", original_filename: "示意图.png", parse_status: "pending" };
beforeEach(() => vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: vi.fn().mockReturnValue("blob:thumb"), revokeObjectURL: vi.fn() })));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("fetches a private thumbnail, opens the preview, and releases the URL", async () => {
  const load = vi.fn().mockResolvedValue(new Blob(["thumbnail"], { type: "image/webp" }));
  const preview = vi.fn();
  const view = render(<AttachmentThumbnailContext.Provider value={load}><HistoryAttachment attachment={image} onPreview={preview} /></AttachmentThumbnailContext.Provider>);
  await waitFor(() => expect(view.container.querySelector("img")).toHaveAttribute("src", "blob:thumb"));
  fireEvent.click(screen.getByRole("button", { name: "预览 示意图.png" }));
  expect(preview).toHaveBeenCalledOnce();
  const signal = load.mock.calls[0][1] as AbortSignal;
  view.unmount();
  expect(signal.aborted).toBe(true); expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:thumb");
});

it("keeps preview available when a thumbnail fails and retries without re-uploading", async () => {
  const load = vi.fn().mockRejectedValueOnce(new Error("missing")).mockResolvedValueOnce(new Blob(["thumbnail"]));
  const view = render(<AttachmentThumbnailContext.Provider value={load}><HistoryAttachment attachment={image} onPreview={vi.fn()} /></AttachmentThumbnailContext.Provider>);
  fireEvent.click(await screen.findByRole("button", { name: "缩略图加载失败，重试" }));
  await waitFor(() => expect(view.container.querySelector("img")).toHaveAttribute("src", "blob:thumb"));
  expect(screen.getByRole("button", { name: "预览 示意图.png" })).toBeEnabled();
  expect(load).toHaveBeenCalledTimes(2);
});

it("shows only the type and filename in a document preview button", () => {
  const preview = vi.fn();
  render(<HistoryAttachment attachment={{ ...image, kind: "document", original_filename: "示例文件.pdf" }} onPreview={preview} />);
  const button = screen.getByRole("button", { name: "预览 示例文件.pdf" });
  expect(button).toHaveTextContent(/^PDF\s*示例文件\.pdf$/);
  expect(button).toHaveAttribute("title", "示例文件.pdf");
  expect(screen.getAllByRole("button")).toEqual([button]);
  fireEvent.click(button);
  expect(preview).toHaveBeenCalledOnce();
});

it("keeps the generated preview pending until the mounted image loads, including after a retry", async () => {
  const load = vi.fn().mockResolvedValue(new Blob(["thumbnail"], { type: "image/webp" }));
  const ready = vi.fn();
  const view = render(<AttachmentThumbnailContext.Provider value={load}>
    <HistoryAttachment attachment={image} variant="generated" onPreview={vi.fn()} onPreviewReadyChange={ready} />
  </AttachmentThumbnailContext.Provider>);
  const preview = screen.getByRole("button", { name: "预览 示意图.png" });
  const preparing = () => screen.queryByRole("status", { name: "正在准备图片预览" });
  await waitFor(() => expect(view.container.querySelector("img")).toHaveAttribute("src", "blob:thumb"));
  expect(preparing()).toBeVisible();
  expect(preview).toBeDisabled();
  expect(ready).not.toHaveBeenCalled();

  fireEvent.error(view.container.querySelector("img")!);
  expect(preparing()).not.toBeInTheDocument();
  expect(ready).toHaveBeenLastCalledWith(image.id, false);
  fireEvent.click(screen.getByRole("button", { name: "缩略图加载失败，重试" }));
  await waitFor(() => expect(view.container.querySelector("img")).toHaveAttribute("src", "blob:thumb"));
  expect(preparing()).toBeVisible();
  fireEvent.load(view.container.querySelector("img")!);
  expect(ready).toHaveBeenLastCalledWith(image.id, true);
  expect(preparing()).not.toBeInTheDocument();
  expect(preview).toBeEnabled();
});

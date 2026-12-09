import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  AttachmentActionsContext,
  AttachmentThumbnailContext,
  HistoryAttachment
} from "./HistoryAttachment";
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

it("exposes save-to-files action on regular attachments and hides it on generated images", async () => {
  const onSaveToFiles = vi.fn().mockResolvedValue(undefined);

  const view = render(
    <AttachmentActionsContext.Provider value={{ onSaveToFiles }}>
      <HistoryAttachment attachment={image} onPreview={vi.fn()} />
    </AttachmentActionsContext.Provider>
  );
  expect(screen.queryByRole("button", { name: "加入知识库" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "沉淀为知识" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "保存到我的文件" }));
  await waitFor(() => expect(onSaveToFiles).toHaveBeenCalledWith(image));

  view.rerender(
    <AttachmentActionsContext.Provider value={{ onSaveToFiles }}>
      <HistoryAttachment attachment={image} variant="generated" onPreview={vi.fn()} />
    </AttachmentActionsContext.Provider>
  );
  expect(screen.queryByRole("button", { name: "保存到我的文件" })).not.toBeInTheDocument();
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

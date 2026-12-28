import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatAttachment } from "../../features/chat/types";
import { useComposerAttachments } from "./useComposerAttachments";
import { useConversationAttachments } from "./useConversationAttachments";

afterEach(() => { vi.unstubAllGlobals(); });

function file(name: string) {
  return new File(["正文"], name);
}

function setup(draftFiles: File[] = []) {
  const requests: { signal: AbortSignal; parse: () => void; finish: () => void; fail: () => void }[] = [];
  const onRemoveAttachment = vi.fn(async () => undefined);
  const view = renderHook((currentConversationId: number) => {
    const props = {
      currentConversationId, draftFiles, attachmentBusy: false, chatBusy: false, onRemoveAttachment,
      onAttachmentInvalid: vi.fn(),
      onUploadAttachment: (input: File, signal?: AbortSignal, parse?: () => void) => new Promise<ChatAttachment>((resolve, reject) => {
        requests.push({ signal: signal!, parse: parse!, fail: () => reject(new Error("读取失败")),
          finish: () => resolve({ id: input.name, original_filename: input.name, kind: input.name.endsWith(".png") ? "image" : "document", parse_status: "parsed" }) });
      }),
    };
    const attachments = useConversationAttachments(props);
    const queue = useComposerAttachments({ ...props, pendingAttachments: attachments.pendingAttachments, onUpload: attachments.uploadAttachment });
    return { ...attachments, ...queue };
  }, { initialProps: 1 });
  return { ...view, requests, onRemoveAttachment };
}

it("keeps two uploads active across selections and retains selection order through a retry", async () => {
  const { result, requests } = setup();
  act(() => {
    result.current.selectAttachments([file("a.txt"), file("b.txt")]);
    result.current.selectAttachments([file("c.txt")]);
  });
  expect(requests).toHaveLength(2);
  act(() => requests[1].parse());
  expect(result.current.uploads.map(job => job.phase)).toEqual(["uploading", "parsing", "queued"]);
  await act(async () => requests[1].finish());
  expect(requests).toHaveLength(3);
  await act(async () => { requests[0].fail(); requests[2].finish(); });
  expect(result.current.uploads[0].error).toBe("读取失败");
  expect(result.current.sendBlocked).toBe(true);
  act(() => result.current.retryUpload(result.current.uploads[0].id));
  await act(async () => requests[3].finish());
  expect(result.current.pendingAttachments.map(item => item.id)).toEqual(["a.txt", "b.txt", "c.txt"]);
  expect(result.current.sendBlocked).toBe(false);
});

it("discards queued and late results after cancellation and switching away and back", async () => {
  const { result, requests, rerender, onRemoveAttachment } = setup();
  act(() => result.current.selectAttachments(["a.txt", "b.txt", "c.txt", "d.txt"].map(file)));
  act(() => result.current.cancelUpload(result.current.uploads[0].id));
  expect(requests[0].signal.aborted).toBe(true);
  rerender(2);
  rerender(1);
  expect(requests[1].signal.aborted).toBe(true);
  await act(async () => { requests[0].finish(); requests[1].finish(); });
  expect(requests.length).toBeLessThanOrEqual(3);
  expect(onRemoveAttachment).toHaveBeenCalledWith("b.txt");
  expect(result.current.pendingAttachments).toEqual([]);
  expect(result.current.uploads).toEqual([]);
});

it("retains image consent order, releases previews, and unblocks only after invalid files are removed", async () => {
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: (input: File) => `blob:${input.name}`, revokeObjectURL }));
  const { result, requests, rerender } = setup();
  act(() => result.current.selectAttachments([file("1.png"), file("2.png"), file("bad.exe")]));
  await act(async () => { requests[1].finish(); requests[0].finish(); });
  expect(result.current.visionAttachmentIds).toEqual(["1.png", "2.png"]);
  expect(result.current.localFiles["1.png"].name).toBe("1.png");
  expect(result.current.previewUrls["2.png"]).toBe("blob:2.png");
  expect(result.current.sendBlocked).toBe(true);
  act(() => result.current.cancelUpload(result.current.uploads[0].id));
  expect(result.current.sendBlocked).toBe(false);
  rerender(2);
  expect(revokeObjectURL).toHaveBeenCalledTimes(4);
});

it("counts drafts and rejects invalid files without silently sending a partial selection", () => {
  const { result, requests } = setup([...Array.from({ length: 4 }, () => file("a.jpg")), file("1.txt"), file("2.txt")]);
  const large = Object.defineProperty(file("large.pdf"), "size", { value: 8 * 1024 * 1024 + 1 });
  act(() => result.current.selectAttachments([file("bad.zip"), large, file("extra.png"), file("a.md"), file("b.txt"), file("extra.txt")]));
  expect(requests).toHaveLength(2);
  const errors = result.current.uploads.filter(job => job.error).map(job => job.error);
  expect(errors).toEqual([expect.stringContaining("支持"), expect.stringContaining("8MB"), expect.stringContaining("4 张"), expect.stringContaining("8 个")]);
  expect(result.current.sendBlocked).toBe(true);
});

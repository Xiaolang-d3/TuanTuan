import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useConversationAttachments } from "./useConversationAttachments";
import type { ChatAttachment } from "../../features/chat/types";

const image: ChatAttachment = { id: "a", kind: "image", original_filename: "私密照片.jpg", parse_status: "parsed", vision_status: "consented" };
const doc: ChatAttachment = { id: "b", kind: "document", original_filename: "个人简历.pdf", parse_status: "parsed" };
const props = {
  readingScope: "one", currentConversationId: 1, onAttachmentInvalid: vi.fn(), onRemoveAttachment: vi.fn(),
  onUploadAttachment: vi.fn(), onListDraftAttachments: vi.fn(async () => [doc, { ...image, vision_status: "not_requested" as const }]),
  libraryAttachments: { conversationId: 1, attachments: [image, doc] } as { conversationId: number; attachments: ChatAttachment[] } | null,
};
const plain = { ...props, libraryAttachments: null };
afterEach(() => { localStorage.clear(); vi.clearAllMocks(); });

it("切换账号或会话不混入旧附件，刷新保留顺序和图片选择，发送后清空", async () => {
  const view = renderHook(useConversationAttachments, { initialProps: props });
  expect(JSON.stringify(localStorage)).not.toContain("个人简历");
  view.rerender({ ...plain, currentConversationId: 2 });
  expect(view.result.current.pendingAttachments).toEqual([]);
  view.rerender({ ...plain, readingScope: "two" });
  expect(view.result.current.pendingAttachments).toEqual([]);
  view.rerender(plain);
  await waitFor(() => expect(view.result.current.pendingAttachments.map(item => item.id)).toEqual(["a", "b"]));
  expect(view.result.current.visionAttachmentIds).toEqual(["a"]);
  await act(() => view.result.current.removePendingAttachment("b"));
  view.unmount();
  const next = renderHook(useConversationAttachments, { initialProps: plain });
  await waitFor(() => expect(next.result.current.pendingAttachments.map(item => item.id)).toEqual(["a"]));
  act(() => next.result.current.clearSentAttachments());
  next.unmount();
  expect(renderHook(useConversationAttachments, { initialProps: plain }).result.current.pendingAttachments).toEqual([]);
  expect(props.onListDraftAttachments).toHaveBeenCalledTimes(2);
});

it("切换后发送完成，只清理已提交的引用，恢复中的附件不会重复带入", async () => {
  const view = renderHook(useConversationAttachments, { initialProps: { ...props, libraryAttachments: { conversationId: 1, attachments: [image] } } });
  const finish = view.result.current.clearSentAttachments;
  view.rerender({ ...props, libraryAttachments: { conversationId: 1, attachments: [doc] } });
  view.rerender({ ...props, currentConversationId: 2, libraryAttachments: { conversationId: 2, attachments: [] } });
  view.rerender({ ...props, libraryAttachments: { conversationId: 1, attachments: [] } });
  act(finish);
  await waitFor(() => expect(view.result.current.restoringDraft).toBe(false));
  expect(view.result.current.pendingAttachments).toEqual([doc]);
  expect(view.result.current.visionAttachmentIds).toEqual([]);
});

it("校验失败不丢引用，切换后忽略过期请求，缺失文件明确提示", async () => {
  renderHook(useConversationAttachments, { initialProps: props }).unmount();
  props.onListDraftAttachments.mockRejectedValueOnce(new Error("offline"));
  const failed = renderHook(useConversationAttachments, { initialProps: plain });
  await waitFor(() => expect(failed.result.current.draftRecovery).toBeTruthy());
  expect(failed.result.current.restoringDraft).toBe(true);
  failed.unmount();
  props.onListDraftAttachments.mockResolvedValueOnce([doc]);
  const view = renderHook(useConversationAttachments, { initialProps: plain });
  view.rerender({ ...plain, currentConversationId: 3 });
  await act(async () => {});
  expect(view.result.current.pendingAttachments).toEqual([]);
  props.onListDraftAttachments.mockResolvedValueOnce([doc]);
  view.rerender(plain);
  await waitFor(() => expect(view.result.current.pendingAttachments).toEqual([doc]));
  expect(view.result.current.visionAttachmentIds).toEqual([]);
  expect(view.result.current.draftRecovery).toBeTruthy();
});

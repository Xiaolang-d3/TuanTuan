import { createContext } from "react";
import { readStorageItem } from "../../storage";
import type { FileArtifact } from "../extensions/activity-service";
import type { PresentationService } from "../extensions/presentation-service";
import type { ChatAttachment } from "./types";

/** 工作台只编辑副本，图片和幻灯片保留原资源引用。 */
export type WorkItem = { id: string; title: string } & (
  | { kind: "document" | "code" | "table"; text: string; language?: string }
  | { kind: "image"; asset: ChatAttachment }
  | { kind: "slides"; pages: FileArtifact[]; service: PresentationService; pptx?: FileArtifact }
);

export const WorkbenchContext = createContext<((item: WorkItem) => void) | null>(null);

/** 去除回答末尾的交互选项，保留正文代码。 */
export function answerBody(text: string) {
  return text.replace(/(?:^|\n)(~{3}|\x60{3})(?:choices|options)\s*\n(?:(?!\n\1)[\s\S])*\n\1\s*$/i, "").trimEnd();
}

/** 从消息建立 Markdown 副本，标题取正文首行。 */
export function documentItem(id: number, content: string): WorkItem {
  const text = answerBody(content);
  return { id: "answer-" + id, kind: "document", text, title: text.split("\n")[0].replace(/^#+\s*/, "").slice(0, 42) || "对话笔记" };
}

/** 用来源内容区分同一条回答里的不同代码块和表格。 */
export function fingerprint(text: string) {
  return Array.from(text).reduce((hash, ch) => Math.imul(hash ^ ch.codePointAt(0)!, 16777619), 2166136261).toString(36);
}

/** 当前副本及最多八个还原点。 */
export type WorkDraft = { text: string; versions: string[] };

/** 本机草稿损坏时仍可打开原回答。 */
export function loadDraft(key: string, original: string): WorkDraft {
  const stored = readStorageItem(key);
  if (stored) {
    try {
      const data = JSON.parse(stored);
      if (typeof data?.text === "string" && Array.isArray(data.versions) && data.versions.every((v: unknown) => typeof v === "string")) return data;
    } catch { /* 无效缓存仅影响当前副本。 */ }
  }
  return { text: original, versions: [] };
}

/** 替换前保存当前内容，也可原地保存版本。 */
export function checkpoint(draft: WorkDraft, text = draft.text): WorkDraft {
  return { text, versions: [draft.text, ...draft.versions.filter(v => v !== draft.text)].slice(0, 8) };
}

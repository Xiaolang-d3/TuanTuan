import { createContext, useContext } from "react";
import { BookOpen, ChevronDown, ArrowUpRight } from "lucide-react";
import { AttachmentPreviewContext } from "./AttachmentPreviewDialog";
import { LocalCitation, LocalCitationContext } from "./LocalCitation";
import type { LocalEvidence } from "./local-evidence";
import type { AgentRunResult, ChatAttachment } from "./types";
import "./attachment-readings.css";

/** 仅在本会话界面把模型侧别名映射回原文件名。 */
export const ConversationFiles = createContext<ReadonlyMap<string, ChatAttachment>>(new Map());

type Readings = NonNullable<AgentRunResult["attachment_readings"]>;

function scopeLabel(item: Readings[number]) {
  if (item.status === "unavailable") return "未提供正文";
  if (item.status === "full") return `已提供完整正文${item.page_count ? ` · ${item.page_count} 页` : ""}`;
  const fragments = item.excerpt_count ? `已提供 ${item.excerpt_count} 个片段` : "已提供部分正文";
  return item.incomplete ? `${fragments} · 解析不完整` : fragments;
}

/** 展示后端记录的正文范围和可核对的来源，未记录的旧回答不推测阅读状态。 */
export function AttachmentReadings({ readings, evidence }: { readings: Readings; evidence: LocalEvidence[] }) {
  const files = useContext(ConversationFiles);
  const preview = useContext(AttachmentPreviewContext);
  const loaders = useContext(LocalCitationContext);
  const missing = readings.filter(item => item.status === "unavailable").length;
  const limited = readings.some(item => item.status === "partial");
  return <details className="attachment-readings">
    <summary><BookOpen aria-hidden="true" size={15} /><span>附件阅读范围 · {readings.length} 份</span>
      {missing ? <span className="reading-gap">{missing} 份无正文</span> : limited ? <span>含部分片段</span> : <span>完整正文</span>}
      <ChevronDown size={14} aria-hidden="true" />
    </summary>
    <ul>{readings.map(item => {
      const file = files.get(item.attachment_id);
      const cards = evidence.filter(card => card.attachment_id === item.attachment_id && card.source_revision === item.source_revision);
      const title = file?.original_filename ?? cards[0]?.title ?? `文档-${item.attachment_id.slice(0, 8)}`;
      return <li key={`${item.attachment_id}:${item.source_revision}`}>
        {file && preview ? <button type="button" className="reading-original" aria-label={`打开原件 ${title}`} title={title} onClick={() => preview(file)}>
          <span>{title}</span><ArrowUpRight size={14} aria-hidden="true" />
        </button> : <span>{title}</span>}
        <span className={item.status === "unavailable" ? "reading-gap" : undefined}>{scopeLabel(item)}</span>
        {loaders && cards.length > 0 && <div className="reading-locations">核对片段
          {cards.map(card => <LocalCitation key={card.citation_id} evidence={card} loaders={loaders} />)}
        </div>}
      </li>;
    })}</ul>
  </details>;
}

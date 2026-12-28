import { createContext, useState } from "react";
import { ChevronLeft, ChevronRight, Columns2, X } from "lucide-react";
import { Dialog, DialogContent, DialogClose, DialogTitle } from "../../components/ui/Dialog";
import { MarkdownContent } from "./ChatMarkdown";
import type { ChatMessage } from "./types";
import { answerDiff } from "./answerDiff";
import "./AnswerVersions.css";

function AnswerDiff({ before, after, version }: { before: string | null; after: string | null; version: number }) {
  if (!before || !after) return <p>版本 {before ? version : version - 1} 暂无回答，无法对比。</p>;
  if (before === after) return <p>两个版本内容相同</p>;
  return <pre className="revision-diff">{answerDiff(before, after).map(({ kind, text }, i) => {
    if (kind === "delete") return <del key={i}>{text}</del>;
    if (kind === "insert") return <ins key={i}>{text}</ins>;
    return text;
  })}</pre>;
}

/** 一组问答版本只保存定位信息。分支的第一条提问在创建时尚无消息 ID。 */
export type VersionLink = { conversation: number; question: number | null };

/** 当前会话可执行的版本、分支、引用与选区保存操作。 */
export type RevisionActions = {
  current: number;
  groups: VersionLink[][];
  messages: ChatMessage[];
  load: (conversation: number) => Promise<ChatMessage[]>;
  select: (conversation: number) => void;
  branch: (before?: number, draft?: string, regenerate?: boolean) => Promise<void>;
  retryAttachment?: (question: ChatMessage, assistantId: number) => Promise<void>;
  save: (text: string) => Promise<void>;
};

/** 为消息提供当前会话的操作，避免向独立 Markdown 预览传入聊天动作。 */
export const RevisionContext = createContext<RevisionActions | undefined>(undefined);

/** 按原提问定位各分支回答，按需读取正文。 */
export function AnswerVersions({ actions, answer }: { actions: RevisionActions; answer: number }) {
  const [comparison, setComparison] = useState<(string | null)[]>();
  const [showDiff, setShowDiff] = useState(false);
  const [error, setError] = useState("");
  if (!actions.groups.length) return null;
  const question = actions.messages.slice(0, actions.messages.findIndex(item => item.id === answer)).reverse().find(item => item.role === "user");
  const group = actions.groups.find(items => items.some(item => item.conversation === actions.current &&
    (item.question === question?.id || item.question === null && question === actions.messages[0])));
  if (!group) return null;
  const index = group.findIndex(item => item.conversation === actions.current);
  async function compare(items: VersionLink[]) {
    setError("");
    setShowDiff(false);
    try {
      setComparison(await Promise.all(items.map(async link => {
        const messages = link.conversation === actions.current ? actions.messages : await actions.load(link.conversation);
        const pos = link.question === null ? 0 : messages.findIndex(item => item.id === link.question);
        const end = messages.findIndex((item, index) => index > pos && item.role === "user");
        const reply = messages[end < 0 ? messages.length - 1 : end - 1];
        return pos >= 0 && reply?.role === "assistant" ? reply.content.split(/\n(?:~~~|\x60{3})choices/)[0] : null;
      })));
    } catch {
      setError("部分分支无法读取，请检查会话是否仍存在。");
    }
  }
  return <div className="answer-versions">
    <button type="button" aria-label="上个版本" disabled={!index} onClick={() => actions.select(group[index - 1].conversation)}><ChevronLeft size={15} /></button>
    {index + 1} / {group.length}
    <button type="button" aria-label="下个版本" disabled={index === group.length - 1} onClick={() => actions.select(group[index + 1].conversation)}><ChevronRight size={15} /></button>
    <button type="button" onClick={() => void compare(group)}><Columns2 size={15} /> 对比</button>
    {error && <span role="alert">{error}</span>}
    <Dialog open={!!comparison} onOpenChange={open => { if (!open) setComparison(undefined); }}>
      <DialogContent className="revision-dialog" backdropClassName="chat-reading-backdrop">
        <header><DialogTitle>回答版本</DialogTitle><DialogClose aria-label="关闭版本对比"><X size={18} /></DialogClose></header>
        <div className="revision-mode">
          <button type="button" aria-pressed={showDiff} onClick={() => setShowDiff(!showDiff)}>显示差异</button>
          {showDiff && <><span className="revision-removed">− 删除</span><span className="revision-added">+ 新增</span></>}
        </div>
        <div className="revision-columns">{comparison?.map((text, i) => showDiff && !i ? null : <section key={group[i].conversation} data-current={i === index}>
          <strong>{showDiff && `版本 ${i} → `}版本 {i + 1}</strong>
          {i === index && <small className="revision-current">当前</small>}
          <button type="button" onClick={() => { setComparison(undefined); actions.select(group[i].conversation); }}>在此版本继续</button>
          {showDiff ? <AnswerDiff before={comparison[i - 1]} after={text} version={i + 1} />
            : <MarkdownContent allowRemoteImages={false}>{text || "该版本暂无回答"}</MarkdownContent>}
        </section>)}</div>
      </DialogContent>
    </Dialog>
  </div>;
}

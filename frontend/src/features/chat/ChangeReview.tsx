import { Fragment, useLayoutEffect, useRef } from "react";
import { Check, X } from "lucide-react";
import { MarkdownContent } from "./ChatMarkdown";
import { align, type Change } from "./editChanges";

/** 用字符级差异标出段内变更，相同文字不重复展示。 */
function InlineDiff({ before, after }: Change) {
  const left = Array.from(before.trimStart());
  const right = Array.from(after.trimStart());
  if (!left.length || !right.length || left.length * right.length > 250000) return <>
    {before && <del>{before.trimStart()}</del>}{after && <ins>{after.trimStart()}</ins>}
  </>;
  const runs: Change[] = [];
  for (const part of align(left, right)) {
    const last = runs.at(-1);
    if (last && (last.before === last.after) === (part.before === part.after)) {
      last.before += part.before;
      last.after += part.after;
      continue;
    }
    runs.push(part);
  }
  return <>{runs.map(({ before, after }, i) => before === after ? before :
    <Fragment key={i}>{before && <del>{before}</del>}{after && <ins>{after}</ins>}</Fragment>)}</>;
}

/** 在修改位置显示原文、新文及接受和保留操作。 */
export function ChangeReview({ code, parts, choices, prefix, suffix, blocked, decide }: {
  code?: boolean; parts: Change[]; choices: number[]; prefix: string; suffix: string; blocked: boolean;
  decide: (index: number, choice: number) => void;
}) {
  const review = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    review.current?.querySelector<HTMLElement>(".change-block[data-pending=true]")?.scrollIntoView?.({ block: "nearest" });
  }, [choices]);
  return <div ref={review} className="change-review" aria-label="逐段对比" role="region">
    {code && prefix && <pre>{prefix}</pre>}
    {!code && prefix.trim() && <div className="change-context"><MarkdownContent allowRemoteImages={false}>{prefix.trimEnd()}</MarkdownContent></div>}
    {parts.map((part, i) => {
      if (part.before === part.after) return <div className="change-context" key={i}><MarkdownContent allowRemoteImages={false}>{part.before}</MarkdownContent></div>;
      const choice = choices[i];
      return <section key={i} className="change-block" data-pending={!choice}>
        <header><strong>{choice ? choice === 1 ? "已接受" : "已保留原文" : "第 " + (i + 1) + " 段"}</strong>
          <button type="button" aria-pressed={choice === -1} disabled={blocked} onClick={() => decide(i, -1)}><X />拒绝</button>
          <button type="button" aria-pressed={choice === 1} disabled={blocked} onClick={() => decide(i, 1)}><Check />接受</button>
        </header>
        {code ? <div className="studio-diff"><pre><del>{part.before}</del></pre><pre><ins>{part.after}</ins></pre></div> : <div>{choice ? (choice === 1 ? part.after : part.before).trimStart() || "此段已移除" : <InlineDiff {...part} />}</div>}
      </section>;
    })}
    {code && suffix && <pre>{suffix}</pre>}
    {!code && suffix.trim() && <div className="change-context"><MarkdownContent allowRemoteImages={false}>{suffix.trimStart()}</MarkdownContent></div>}
  </div>;
}

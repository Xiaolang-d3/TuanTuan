type MarkdownStream = {
  source: string;
  stable: string[];
  tailStart: number;
  lineStart: number;
  fence: string;
  afterBlank: boolean;
  whole: boolean;
};

function wholeDocument(source: string): MarkdownStream {
  return { source, stable: [], tailStart: 0, lineStart: 0, fence: "", afterBlank: false, whole: true };
}

const LINK_REF_DEF = /^(?:[ \t>]|[-*+]|\d+[.)])*\[[^\]\n]+\]:/;

/** 从上一帧的换行位置继续分块。正文发生回写时丢弃旧状态，返回新的不可变快照。 */
export function scanMarkdown(source: string, previous?: MarkdownStream): MarkdownStream {
  const cached = previous && source.slice(0, previous.source.length) === previous.source ? previous : undefined;
  const offset = cached?.source.length ?? 0;
  if (cached?.whole) {
    return wholeDocument(source);
  }

  const stable = cached?.stable ?? [];
  const added: string[] = [];
  let tailStart = cached?.tailStart ?? 0;
  let lineStart = cached?.lineStart ?? 0;
  let fence = cached?.fence ?? "";
  let afterBlank = cached?.afterBlank ?? false;
  let end = source.indexOf("\n", offset);
  while (lineStart < source.length) {
    // 只看首字符即可排除缩进、引用或尚未收全的列表标记，避免提前封口。
    if (afterBlank && !/[ \t\r\n>+*\d-]/.test(source[lineStart])) {
      added.push(source.slice(tailStart, lineStart));
      tailStart = lineStart;
      afterBlank = false;
    }
    if (end < 0) break;
    const line = source.slice(lineStart, end).replace(/\r$/, "");
    lineStart = end + 1;
    end = source.indexOf("\n", lineStart);
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close?.[1].startsWith(fence)) fence = "";
      continue;
    }
    if (LINK_REF_DEF.test(line)) return wholeDocument(source);
    // 原始 HTML 和注释能跨空行，拆开后可能把被 skipHtml 隐藏的内容显示出来。
    if (/^ {0,3}<(?:[!?]|(?:pre|script|style|textarea)(?:\s|>|$))/i.test(line)) return wholeDocument(source);
    afterBlank = /^[ \t]*$/.test(line);
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) fence = open[1];
  }
  if (!fence && lineStart < source.length && LINK_REF_DEF.test(source.slice(lineStart))) {
    return wholeDocument(source);
  }
  return { source, stable: added.length ? stable.concat(added) : stable, tailStart, lineStart, fence, afterBlank, whole: false };
}

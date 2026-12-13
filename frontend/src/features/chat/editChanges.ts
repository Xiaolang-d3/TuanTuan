import { fromMarkdown } from "mdast-util-from-markdown";
import type { Node as ProseNode } from "@tiptap/pm/model";
import type { Nodes } from "mdast";

/** 以文档位置对齐富文本和源码，避免重复文本被替换到第一次出现的位置。 */
export function sourceRange(source: string, doc: ProseNode, from: number, to: number) {
  const ranges: { start: number; value: string }[] = [];
  const marks: { from: number; to: number; innerStart: number; innerEnd: number }[] = [];
  function visit(node: Nodes) {
    if ((node.type === "strong" || node.type === "emphasis" || node.type === "link") && node.children.length) {
      marks.unshift({
        from: node.position!.start.offset!, to: node.position!.end.offset!,
        innerStart: node.children[0].position!.start.offset!, innerEnd: node.children.at(-1)!.position!.end.offset!
      });
    }
    if ("children" in node) return node.children.forEach(visit);
    if (!("value" in node) || !node.value) return;
    const start = node.position!.start.offset!;
    const end = node.position!.end.offset!;
    const offset = source.slice(start, end).indexOf(node.value);
    ranges.push({ start: offset < 0 ? -1 : start + offset, value: node.value });
  }
  visit(fromMarkdown(source));
  const plain = ranges.map(part => part.value).join("");
  let cursor = 0;
  let left = -1;
  let right = -1;
  doc.descendants((node, pos) => {
    if (!node.isText || pos >= to || cursor < 0) return;
    const index = plain.indexOf(node.text!, cursor);
    if (index < 0) { cursor = -1; return; }
    cursor = index + node.nodeSize;
    if (pos + node.nodeSize <= from) return;
    if (left < 0) left = index + Math.max(0, from - pos);
    right = index + Math.min(to - pos, node.nodeSize);
  });
  if (cursor < 0 || left < 0 || right <= left) return;
  let offset = 0;
  let start = -1;
  for (const part of ranges) {
    const next = offset + part.value.length;
    if (next > left && part.start < 0) return;
    if (start < 0 && next > left) start = part.start + left - offset;
    if (next >= right) {
      let end = part.start + right - offset;
      // 选区跨出加粗、斜体或链接时保留成对标记；部分跨越则提示用源码选择。
      for (const mark of marks) {
        if (start >= mark.innerStart && start < mark.innerEnd && end > mark.innerEnd) {
          if (start !== mark.innerStart) return;
          start = mark.from;
        }
        if (end > mark.innerStart && end <= mark.innerEnd && start < mark.innerStart) {
          if (end !== mark.innerEnd) return;
          end = mark.to;
        }
      }
      return [start, end] as const;
    }
    offset = next;
  }
}

/** 差异片段的两个版本，空字符串表示纯插入或纯删除。 */
export type Change = { before: string; after: string };

/** 用公共子序列匹配不变内容，长文本仅对齐首尾以限制内存。 */
export function align(before: string[], after: string[]): Change[] {
  let prefix = 0;
  while (prefix < before.length && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (suffix < Math.min(before.length, after.length) - prefix && before.at(-1 - suffix) === after.at(-1 - suffix)) suffix++;
  const a = before.slice(prefix, before.length - suffix);
  const b = after.slice(prefix, after.length - suffix);
  const result: Change[] = before.slice(0, prefix).map(value => ({ before: value, after: value }));
  const pair = (x: string[], y: string[]) => {
    for (let i = 0; i < Math.max(x.length, y.length); i++) result.push({ before: x[i] ?? "", after: y[i] ?? "" });
  };
  if (a.length && b.length && a.length * b.length <= 250000) {
    const lengths = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--) {
      for (let j = b.length - 1; j >= 0; j--) {
        lengths[i][j] = a[i] === b[j] ? 1 + lengths[i + 1][j + 1] : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
      }
    }
    let i = 0, j = 0, x = 0, y = 0;
    while (i < a.length && j < b.length) {
      if (a[i] !== b[j]) {
        lengths[i + 1][j] >= lengths[i][j + 1] ? i++ : j++;
        continue;
      }
      pair(a.slice(x, i), b.slice(y, j));
      result.push({ before: a[i], after: b[j] });
      x = ++i;
      y = ++j;
    }
    pair(a.slice(x), b.slice(y));
  }
  if (!a.length || !b.length || a.length * b.length > 250000) pair(a, b);
  return result.concat(before.slice(before.length - suffix).map(value => ({ before: value, after: value })));
}

function blocks(value: string) {
  const nodes = fromMarkdown(value).children;
  return nodes.map(node => value.slice(node.position!.start.offset!, node.position!.end.offset!));
}

/** 在选区内按 Markdown 块分段，保持代码围栏、列表和表格完整。 */
export function compareBlocks(before: string, after: string) {
  const oldBlocks = blocks(before);
  const newBlocks = blocks(after);
  const changes = align(oldBlocks, newBlocks);
  // 将分隔符保留在所属版本，接受所有段落时可精确恢复原始换行。
  function attach(value: string, key: keyof Change) {
    let cursor = 0;
    for (const part of changes) {
      if (!part[key]) continue;
      const end = value.indexOf(part[key], cursor) + part[key].length;
      part[key] = value.slice(cursor, end);
      cursor = end;
    }
    const last = changes.filter(part => part[key]).at(-1);
    if (last) last[key] += value.slice(cursor);
  }
  attach(before, "before");
  attach(after, "after");
  return changes;
}

/** 应用已接受的修改，预览时额外展示尚未决定的段落。 */
export function mergeChanges(parts: Change[], choices: number[], preview = false) {
  const chosen = parts.map((part, i) => choices[i] === 1 || (preview && !choices[i]) ? part.after : part.before);
  if (parts.every((part, i) => part.before === chosen[i]) || parts.every((part, i) => part.after === chosen[i])) return chosen.join("");
  return parts.reduce((value, _, index) => {
    const chunk = chosen[index];
    if (!chunk) return value;
    if (!value) return chunk.replace(/^(?:\r?\n)+/, "");
    return value + (/^\s*\n/.test(chunk) ? "" : "\n\n") + chunk;
  }, "");
}

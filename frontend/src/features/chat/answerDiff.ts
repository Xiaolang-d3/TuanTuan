type Part = { kind: "equal" | "delete" | "insert"; text: string };

/** 比较前后两版回答，返回保留原始空白和顺序的连续文本片段。 */
export function answerDiff(before: string, after: string): Part[] {
  const parts: Part[] = [];
  function append(kind: Part["kind"], text: string) {
    if (!text) return;
    const last = parts.at(-1);
    if (last?.kind === kind) last.text += text;
    if (last?.kind !== kind) parts.push({ kind, text });
  }

  // 先去掉共同首尾，再按 Unicode 码点求最长公共子序列。大段改写时改按行对齐。
  function compare(a: string[], b: string[], byLine: boolean) {
    let start = 0;
    let endA = a.length;
    let endB = b.length;
    while (start < endA && a[start] === b[start]) start++;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
      endA--;
      endB--;
    }
    append("equal", a.slice(0, start).join(""));
    const rows = endA - start;
    const cols = endB - start;
    const size = (rows + 1) * (cols + 1);
    // 限制矩阵内存和渲染节点数；超长行集按整块增删，保留全部内容。
    if (!rows || !cols || size > 500_000 || rows + cols > 4000) {
      const left = a.slice(start, endA).join("");
      const right = b.slice(start, endB).join("");
      if (!byLine && rows && cols) {
        compare(left.split(/(?<=\n)/), right.split(/(?<=\n)/), true);
        append("equal", a.slice(endA).join(""));
        return;
      }
      append("delete", left);
      append("insert", right);
      append("equal", a.slice(endA).join(""));
      return;
    }

    const lengths = new Uint16Array(size);
    const stride = cols + 1;
    for (let i = rows - 1; i >= 0; i--) {
      for (let j = cols - 1; j >= 0; j--) {
        const k = i * stride + j;
        lengths[k] = a[start + i] === b[start + j]
          ? lengths[k + stride + 1] + 1 : Math.max(lengths[k + stride], lengths[k + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < rows && j < cols) {
      const k = i * stride + j;
      if (a[start + i] === b[start + j]) {
        append("equal", a[start + i++]);
        j++;
        continue;
      }
      if (lengths[k + stride] >= lengths[k + 1]) {
        append("delete", a[start + i++]);
        continue;
      }
      append("insert", b[start + j++]);
    }
    append("delete", a.slice(start + i, endA).join(""));
    append("insert", b.slice(start + j, endB).join(""));
    append("equal", a.slice(endA).join(""));
  }
  compare(Array.from(before), Array.from(after), false);
  return parts;
}

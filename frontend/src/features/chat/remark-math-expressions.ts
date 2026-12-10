type MarkdownNode = { type: string; value?: string; children?: MarkdownNode[]; data?: unknown };

type MathSegment =
  | { kind: "text"; value: string }
  | { kind: "math"; raw: string; expr: string; display: "block" | "inline" };

const PURE_NUMBER_PATTERN = /^\d+(?:[.,]\d+)*$/;

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9]/.test(ch));
}

function isDigitChar(ch: string | undefined): boolean {
  return Boolean(ch && /\d/.test(ch));
}

function findInlineDollarClose(text: string, start: number): number {
  let index = start;
  while (index < text.length) {
    const ch = text[index];
    if (ch === "\n") return -1;
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "$") {
      if (text[index + 1] === "$") return -1;
      const prev = text[index - 1];
      const next = text[index + 1];
      if (!/\s/.test(prev) && !isDigitChar(next)) return index;
      return -1;
    }
    index += 1;
  }
  return -1;
}

function splitMathSegments(text: string): MathSegment[] | null {
  if (!text.includes("$") && !text.includes("\\(") && !text.includes("\\[")) return null;
  const segments: MathSegment[] = [];
  let textStart = 0;
  let index = 0;
  let foundMath = false;

  const pushText = (end: number) => {
    if (end > textStart) segments.push({ kind: "text", value: text.slice(textStart, end) });
  };

  while (index < text.length) {
    if (text[index] === "\\") {
      const next = text[index + 1];
      if (next === "[" || next === "(") {
        const closeToken = next === "[" ? "\\]" : "\\)";
        const closeIndex = text.indexOf(closeToken, index + 2);
        const expr = closeIndex >= 0 ? text.slice(index + 2, closeIndex).trim() : "";
        if (closeIndex >= 0 && expr && (next === "[" || !expr.includes("\n"))) {
          pushText(index);
          segments.push({
            kind: "math",
            raw: text.slice(index, closeIndex + 2),
            expr,
            display: next === "[" ? "block" : "inline"
          });
          foundMath = true;
          index = closeIndex + 2;
          textStart = index;
          continue;
        }
      }
      index += 2;
      continue;
    }

    if (text[index] === "$") {
      if (text[index + 1] === "$") {
        const closeIndex = text.indexOf("$$", index + 2);
        const expr = closeIndex >= 0 ? text.slice(index + 2, closeIndex).trim() : "";
        if (closeIndex >= 0 && expr) {
          pushText(index);
          segments.push({
            kind: "math",
            raw: text.slice(index, closeIndex + 2),
            expr,
            display: "block"
          });
          foundMath = true;
          index = closeIndex + 2;
          textStart = index;
          continue;
        }
      } else {
        const prev = text[index - 1];
        const next = text[index + 1];
        if (!isWordChar(prev) && next && !/\s/.test(next)) {
          const closeIndex = findInlineDollarClose(text, index + 1);
          const expr = closeIndex > index + 1 ? text.slice(index + 1, closeIndex).trim() : "";
          if (expr && !PURE_NUMBER_PATTERN.test(expr)) {
            pushText(index);
            segments.push({
              kind: "math",
              raw: text.slice(index, closeIndex + 1),
              expr,
              display: "inline"
            });
            foundMath = true;
            index = closeIndex + 1;
            textStart = index;
            continue;
          }
        }
      }
    }

    index += 1;
  }

  if (!foundMath) return null;
  pushText(text.length);
  return segments;
}

/**
 * 解析正文中的 `$...$` / `$$...$$` / `\(...\)` / `\[...\]` 数学表达式，避开代码块与货币数字。
 */
export function remarkMathExpressions() {
  return (tree: MarkdownNode) => {
    function walk(node: MarkdownNode) {
      if (["code", "inlineCode", "html", "link", "image", "definition"].includes(node.type) || !node.children) return;
      node.children = node.children.flatMap<MarkdownNode>((child) => {
        if (child.type !== "text" || !child.value) {
          walk(child);
          return [child];
        }
        const parts = splitMathSegments(child.value);
        if (!parts) return [child];
        return parts.map((part) => (
          part.kind === "text"
            ? { type: "text", value: part.value }
            : {
              type: "mathExpression",
              data: {
                hName: "span",
                hProperties: {
                  "data-math-expr": part.expr,
                  "data-math-display": part.display
                },
                hChildren: [{ type: "text", value: part.raw }]
              }
            }
        ));
      });
    }
    walk(tree);
  };
}

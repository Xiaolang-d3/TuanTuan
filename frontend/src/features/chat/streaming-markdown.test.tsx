import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { expect, it } from "vitest";
import { scanMarkdown } from "./streaming-markdown";

function html(source: string) {
  return renderToStaticMarkup(<ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml>{source}</ReactMarkdown>);
}

it.each([
  "开头\n\n````ts\n代码\n\n```\n\n继续\n````\n\n结束",
  "开头\r\n\r\n~~~\r\n甲\r\n\r\n乙\r\n~~~\r\n\r\n结尾",
  "开头\n\n1. 甲\n\n2. 乙\n\n   - 子项\n\n结尾",
  "开头\n\n|甲|乙|\n|---|---|\n|1|2|\n\n结尾",
  "[参考][id]\n\n正文\n\n> [id]: /doc\n\n结尾",
  "<!-- 注释\n\n隐藏内容\n-->\n\n正文",
])("逐字追加与完整解析一致 %s", text => {
  let state = scanMarkdown("");
  for (const char of text) {
    state = scanMarkdown(state.source + char, state);
    const chunks = [...state.stable, state.source.slice(state.tailStart)];
    expect(chunks.join("")).toBe(state.source);
    expect(chunks.map(html).filter(Boolean).join("\n")).toBe(html(state.source));
  }
});

it("万字前缀保持封口块和扫描位置，较长回写重建快照", () => {
  const prefix = ("文".repeat(98) + "\n\n").repeat(100);
  const initial = scanMarkdown(prefix + "尾");
  expect(initial.stable).toHaveLength(100);
  let state = initial;
  for (let i = 0; i < 100; i++) {
    state = scanMarkdown(state.source + "字", state);
    expect(state.stable).toBe(initial.stable);
    expect(state.lineStart).toBe(10000);
  }
  const rewritten = state.source.replace("文", "新") + "结尾";
  expect(scanMarkdown(rewritten, state)).toEqual(scanMarkdown(rewritten));
});

it("围栏代码块与正文行内的冒号方括号不会触发整篇退化", () => {
  const codeBlock = "开头\n\n```json\n{\"items\": [1]: 2}\n```\n\n正文 arr[0]: 1\n\n结尾";
  let state = scanMarkdown("");
  for (const char of codeBlock) {
    state = scanMarkdown(state.source + char, state);
  }
  expect(state.whole).toBe(false);
  expect(state.stable.length).toBeGreaterThanOrEqual(2);
});

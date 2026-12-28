// @vitest-environment node
import { expect, it } from "vitest";
import { highlightCodeLines, normalizeHighlightLanguage, splitHighlightedHtmlByLines } from "./code-highlight";

it("normalizes common language aliases and returns null for unsupported tags", () => {
  expect(normalizeHighlightLanguage("TS")).toBe("typescript");
  expect(normalizeHighlightLanguage("py")).toBe("python");
  expect(normalizeHighlightLanguage("sh")).toBe("bash");
  expect(normalizeHighlightLanguage("yml")).toBe("yaml");
  expect(normalizeHighlightLanguage("text")).toBeNull();
  expect(normalizeHighlightLanguage("代码")).toBeNull();
});

it("balances multi-line spans cleanly across line breaks", () => {
  const html = '<span class="hljs-comment">/* line 1\nline 2 */</span>\n<span class="hljs-keyword">const</span> a = 1;';
  expect(splitHighlightedHtmlByLines(html)).toEqual([
    '<span class="hljs-comment">/* line 1</span>',
    '<span class="hljs-comment">line 2 */</span>',
    '<span class="hljs-keyword">const</span> a = 1;'
  ]);
});

it("highlights python, typescript, sql, json, and bash while skipping plain text", async () => {
  const py = await highlightCodeLines("def greet(name):\n    return 'hi'", "python");
  expect(py).toHaveLength(2);
  expect(py?.join("\n")).toContain("hljs-keyword");
  expect(py?.join("\n")).toContain("hljs-string");

  const sql = await highlightCodeLines("SELECT id FROM users WHERE active = 1;", "sql");
  expect(sql?.[0]).toContain("hljs-keyword");

  const json = await highlightCodeLines('{"ok": true, "count": 3}', "json");
  expect(json?.[0]).toContain("hljs-attr");

  const bash = await highlightCodeLines('echo "hello"', "bash");
  expect(bash?.[0]).toContain("hljs-built_in");

  expect(await highlightCodeLines("plain text", "text")).toBeNull();
});

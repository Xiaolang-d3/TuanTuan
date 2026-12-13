import { expect, it } from "vitest";
import { validFilename, validProjectPath } from "./CodeProject";
import { previewDocument, resolveReference } from "./CodePreview";

it.each(["../x.js", ".env", "x/xx.html", "x\\xx.css", "file", "a:foo.js"])("拒绝非法项目文件名 %s", name => {
  expect(validFilename(name)).toBe(false);
});

it("仅联动项目内资源并默认禁用脚本", () => {
  const entry = { id: "", name: "首页.html", text: '<base href="https://example.org"><link href="./main.css"><h1>Hello</h1><script src="app.js"></script><script src="https://example.org/a.js"></script>' };
  const files = [entry, { id: "1", name: "main.css", text: "h1{color:red}" }, { id: "2", name: "app.js", text: 'alert("</script>")' }];
  expect(validFilename(entry.name)).toBe(true);
  const html = previewDocument(files, entry, false);
  expect(html).toContain("<style>h1{color:red}</style>");
  expect(html).toContain("script-src 'none'");
  expect(html).not.toContain("example.org");
  expect(html).not.toContain('alert("</script>")');
  expect(previewDocument(files, entry, true)).toContain("studio-error");
});

it.each(["../bad.js", "/root.html", "a//x.js", "lib/../bad.css", "lib\\a.js", "lib/.a.js"])("拒绝越界或无效路径 %s", path => {
  expect(validProjectPath(path)).toBe(false);
});

it("解析目录内引用并限制上级路径", () => {
  expect(validProjectPath("网页/资源/site.js")).toBe(true);
  expect(resolveReference("pages/start.html", "../lib/main.js?v=1")).toBe("lib/main.js");
  expect(resolveReference("pages/start.html", "../../lib/main.js")).toBe("");
  expect(resolveReference("index.html", "//host/main.js")).toBe("");
  expect(resolveReference("index.html", "https://host/main.js")).toBe("");
  const page = { id: "", name: "pages/start.html", text: '<link href="../css/main.css"><h2>预览</h2>' };
  const html = previewDocument([page, { id: "1", name: "css/main.css", text: "h2{color:blue}" }], page, false);
  expect(html).toContain("h2{color:blue}");
  expect(html).not.toContain("studio-pick");
});

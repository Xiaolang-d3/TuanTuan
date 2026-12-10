import type { HLJSApi, LanguageFn } from "highlight.js";

type LanguageLoader = () => Promise<{ default: LanguageFn }>;

const LANGUAGE_LOADERS: Record<string, LanguageLoader> = {
  bash: () => import("highlight.js/lib/languages/bash"),
  c: () => import("highlight.js/lib/languages/c"),
  cpp: () => import("highlight.js/lib/languages/cpp"),
  csharp: () => import("highlight.js/lib/languages/csharp"),
  css: () => import("highlight.js/lib/languages/css"),
  dockerfile: () => import("highlight.js/lib/languages/dockerfile"),
  go: () => import("highlight.js/lib/languages/go"),
  graphql: () => import("highlight.js/lib/languages/graphql"),
  http: () => import("highlight.js/lib/languages/http"),
  ini: () => import("highlight.js/lib/languages/ini"),
  java: () => import("highlight.js/lib/languages/java"),
  javascript: () => import("highlight.js/lib/languages/javascript"),
  json: () => import("highlight.js/lib/languages/json"),
  kotlin: () => import("highlight.js/lib/languages/kotlin"),
  markdown: () => import("highlight.js/lib/languages/markdown"),
  nginx: () => import("highlight.js/lib/languages/nginx"),
  php: () => import("highlight.js/lib/languages/php"),
  powershell: () => import("highlight.js/lib/languages/powershell"),
  python: () => import("highlight.js/lib/languages/python"),
  ruby: () => import("highlight.js/lib/languages/ruby"),
  rust: () => import("highlight.js/lib/languages/rust"),
  scss: () => import("highlight.js/lib/languages/scss"),
  sql: () => import("highlight.js/lib/languages/sql"),
  swift: () => import("highlight.js/lib/languages/swift"),
  typescript: () => import("highlight.js/lib/languages/typescript"),
  xml: () => import("highlight.js/lib/languages/xml"),
  yaml: () => import("highlight.js/lib/languages/yaml")
};

const LANGUAGE_ALIASES: Record<string, string> = {
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  py: "python",
  python3: "python",
  jsonc: "json",
  json5: "json",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  ps1: "powershell",
  pwsh: "powershell",
  html: "xml",
  xhtml: "xml",
  svg: "xml",
  vue: "xml",
  yml: "yaml",
  md: "markdown",
  golang: "go",
  rs: "rust",
  cc: "cpp",
  cxx: "cpp",
  "c++": "cpp",
  h: "c",
  hpp: "cpp",
  cs: "csharp",
  "c#": "csharp",
  docker: "dockerfile",
  toml: "ini",
  env: "ini",
  dotenv: "ini",
  rb: "ruby",
  kt: "kotlin",
  gql: "graphql"
};

const MAX_HIGHLIGHT_CHARS = 50_000;
const SPAN_OPEN_PATTERN = /^<span\b[^>]*>/i;
const SPAN_CLOSE_PATTERN = /^<\/span>/i;

let corePromise: Promise<HLJSApi> | null = null;
const registeredLanguages = new Map<string, Promise<void>>();

function loadHljsCore(): Promise<HLJSApi> {
  if (!corePromise) {
    corePromise = import("highlight.js/lib/core")
      .then((mod) => mod.default)
      .catch((error) => {
        corePromise = null;
        throw error;
      });
  }
  return corePromise;
}

async function ensureLanguage(hljs: HLJSApi, canonical: string): Promise<void> {
  if (hljs.getLanguage(canonical)) return;
  let pending = registeredLanguages.get(canonical);
  if (!pending) {
    const loader = LANGUAGE_LOADERS[canonical];
    if (!loader) return;
    pending = loader()
      .then((mod) => {
        hljs.registerLanguage(canonical, mod.default);
      })
      .catch((error) => {
        registeredLanguages.delete(canonical);
        throw error;
      });
    registeredLanguages.set(canonical, pending);
  }
  await pending;
}

/** 将代码块语言标签归一化为可懒加载的 highlight.js 语言标识；不支持时返回 null。 */
export function normalizeHighlightLanguage(raw: string): string | null {
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  const canonical = LANGUAGE_ALIASES[key] ?? key;
  return canonical in LANGUAGE_LOADERS ? canonical : null;
}

/**
 * 按换行符切分 highlight.js 输出的 HTML，并在每行边界自动闭合及续接跨行 `<span>` 标签。
 */
export function splitHighlightedHtmlByLines(html: string): string[] {
  const lines: string[] = [];
  const openTags: string[] = [];
  let current = "";
  let index = 0;

  while (index < html.length) {
    const ch = html[index];
    if (ch === "\n") {
      lines.push(current + "</span>".repeat(openTags.length));
      current = openTags.join("");
      index += 1;
      continue;
    }
    if (ch === "<") {
      const slice = html.slice(index);
      const open = SPAN_OPEN_PATTERN.exec(slice);
      if (open) {
        openTags.push(open[0]);
        current += open[0];
        index += open[0].length;
        continue;
      }
      if (SPAN_CLOSE_PATTERN.test(slice)) {
        if (openTags.length) openTags.pop();
        current += "</span>";
        index += 7;
        continue;
      }
    }
    let next = index + 1;
    while (next < html.length && html[next] !== "\n" && html[next] !== "<") next += 1;
    current += html.slice(index, next);
    index = next;
  }

  lines.push(current);
  return lines;
}

/** 按需懒加载 highlight.js 核心与对应语言包，返回逐行安全的 HTML 片段数组。 */
export async function highlightCodeLines(code: string, language: string): Promise<string[] | null> {
  const canonical = normalizeHighlightLanguage(language);
  if (!canonical || !code || code.length > MAX_HIGHLIGHT_CHARS) return null;
  try {
    const hljs = await loadHljsCore();
    await ensureLanguage(hljs, canonical);
    if (!hljs.getLanguage(canonical)) return null;
    const { value } = hljs.highlight(code, { language: canonical, ignoreIllegals: true });
    return splitHighlightedHtmlByLines(value);
  } catch {
    return null;
  }
}

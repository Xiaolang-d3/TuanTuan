import { useEffect, useState } from "react";

type KatexModule = (typeof import("katex"))["default"];

let katexLoadPromise: Promise<KatexModule> | null = null;

function loadKatex(): Promise<KatexModule> {
  if (!katexLoadPromise) {
    katexLoadPromise = Promise.all([
      import("katex"),
      import("katex/dist/katex.min.css")
    ])
      .then(([mod]) => mod.default)
      .catch((error) => {
        katexLoadPromise = null;
        throw error;
      });
  }
  return katexLoadPromise;
}

/** 按需懒加载 KaTeX 渲染行内或块级 LaTeX 数学公式，流式输出期间保留纯文本占位。 */
export function MathExpression({
  expr,
  display,
  streaming = false
}: {
  expr: string;
  display: "block" | "inline";
  streaming?: boolean;
}) {
  const [rendered, setRendered] = useState<{ key: string; html: string } | null>(null);
  const renderKey = `${display}\0${expr}`;

  useEffect(() => {
    if (streaming || !expr) return;
    let cancelled = false;
    void loadKatex().then((katex) => {
      if (cancelled) return;
      const html = katex.renderToString(expr, {
        displayMode: display === "block",
        throwOnError: false,
        strict: "ignore"
      });
      setRendered({ key: renderKey, html });
    }).catch(() => {
      // 保留原始公式文本兜底
    });
    return () => { cancelled = true; };
  }, [expr, display, renderKey, streaming]);

  const className = display === "block" ? "md-math md-math-block" : "md-math md-math-inline";
  if (streaming || !rendered || rendered.key !== renderKey) {
    return <span className={`${className} is-raw`}>{expr}</span>;
  }
  return <span className={className} dangerouslySetInnerHTML={{ __html: rendered.html }} />;
}

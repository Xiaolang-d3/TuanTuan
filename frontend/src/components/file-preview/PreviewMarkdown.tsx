import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/** Local attachment Markdown is read-only: no remote image requests or HTML. */
export default function PreviewMarkdown({ text }: { text: string }) {
  return <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} components={{
    img: ({ alt }) => <span className="unified-reader-note">{alt ? `[图片：${alt}]` : "[图片]"}</span>,
    a: ({ children }) => <span>{children}</span>,
    table: ({ children }) => <div className="unified-reader-table"><table>{children}</table></div>,
  }}>{text}</ReactMarkdown>;
}

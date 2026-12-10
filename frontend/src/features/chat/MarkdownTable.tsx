import { Check, Copy, Download } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ComponentPropsWithoutRef } from "react";
import { downloadText } from "./result-files";

function normalizeCellText(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

/** 从已渲染的 HTML 表格提取二维单元格文本。 */
export function extractTableRows(table: HTMLTableElement): string[][] {
  return Array.from(table.querySelectorAll("tr")).map((row) =>
    Array.from(row.querySelectorAll<HTMLTableCellElement>("th, td")).map((cell) =>
      normalizeCellText(cell.textContent ?? "")
    )
  ).filter((row) => row.length > 0);
}

/** 将二维表格数据格式化为制表符分隔文本（适合直接粘贴到 Excel / 飞书 / Notion）。 */
export function tableRowsToTsv(rows: string[][]): string {
  return rows.map((row) => row.join("\t")).join("\n");
}

function escapeCsvCell(value: string): string {
  if (!/[",\r\n]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

/** 将二维表格数据格式化为带 UTF-8 BOM 的 RFC-4180 CSV 字符串。 */
export function tableRowsToCsv(rows: string[][]): string {
  const body = rows.map((row) => row.map(escapeCsvCell).join(",")).join("\r\n");
  return `\uFEFF${body}`;
}

/**
 * 渲染支持悬停复制表格、导出 CSV 与左右横向滚动阴影提示的 Markdown 表格。
 */
export function MarkdownTable({
  children,
  streaming = false,
  ...props
}: ComponentPropsWithoutRef<"table"> & { streaming?: boolean }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [scrollEdges, setScrollEdges] = useState({ left: false, right: false });
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">("idle");

  const updateScrollEdges = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nextLeft = el.scrollLeft > 2;
    const nextRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setScrollEdges((prev) => (prev.left === nextLeft && prev.right === nextRight ? prev : { left: nextLeft, right: nextRight }));
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    updateScrollEdges();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateScrollEdges);
    observer.observe(el);
    if (tableRef.current) observer.observe(tableRef.current);
    return () => observer.disconnect();
  }, [updateScrollEdges, children]);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  async function handleCopyTsv() {
    if (!tableRef.current) return;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const tsv = tableRowsToTsv(extractTableRows(tableRef.current));
    try {
      await navigator.clipboard.writeText(tsv);
      setCopyState("copied");
      timerRef.current = setTimeout(() => setCopyState("idle"), 2500);
    } catch {
      setCopyState("error");
    }
  }

  function handleExportCsv() {
    if (!tableRef.current) return;
    const csv = tableRowsToCsv(extractTableRows(tableRef.current));
    downloadText(csv, "表格数据.csv", "text/csv;charset=utf-8");
  }

  return (
    <div className="chat-table-wrap">
      {!streaming ? (
        <div className="chat-table-toolbar">
          <button type="button" onClick={() => void handleCopyTsv()}>
            {copyState === "copied" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            <span>{copyState === "copied" ? "已复制" : copyState === "error" ? "复制失败" : "复制表格"}</span>
          </button>
          <button type="button" onClick={handleExportCsv}>
            <Download size={13} aria-hidden="true" />
            <span>导出 CSV</span>
          </button>
        </div>
      ) : null}
      <div
        className={`chat-table-scroll-shell${scrollEdges.left ? " has-scroll-left" : ""}${scrollEdges.right ? " has-scroll-right" : ""}`}
      >
        <div
          ref={scrollRef}
          className="chat-table-scroll"
          role="region"
          aria-label="表格，支持横向滚动"
          tabIndex={0}
          onScroll={updateScrollEdges}
        >
          <table ref={tableRef} {...props}>{children}</table>
        </div>
      </div>
    </div>
  );
}

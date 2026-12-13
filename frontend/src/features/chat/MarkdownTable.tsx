import { WorkbenchContext, fingerprint } from "./workbench";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "../../components/ui/Dialog";
import { Check, Copy, Download, Maximize2, X, PanelRightOpen } from "lucide-react";
import { Children, cloneElement, isValidElement, type ReactNode, useCallback, useContext, useEffect, useRef, useState, type ComponentPropsWithoutRef } from "react";
import { downloadText } from "./result-files";

function normalizeCellText(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

/** 从已渲染的 HTML 表格提取二维单元格文本。 */
export function extractTableRows(table: HTMLTableElement): string[][] {
  return Array.from(table.querySelectorAll("tr")).map((row) =>
    Array.from(row.querySelectorAll<HTMLTableCellElement>("th, td")).map((cell) =>
      normalizeCellText(Array.from(cell.childNodes).filter(node => !(node instanceof Element && node.matches(".table-sort"))).map(node => node.textContent).join(""))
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

function elements(children: ReactNode) {
  return Children.toArray(children).filter(node => isValidElement<{ children?: ReactNode; "aria-label"?: string; "aria-sort"?: "ascending" | "descending" | "none" }>(node));
}

function cellText(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(cellText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return cellText(node.props.children);
  return String(node ?? "");
}

// 只把带分组符的数字和相同单位的数值按大小比较，其他单元格按自然顺序。
function compareText(a: string, b: string) {
  const number = /^([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*([^\d]*)$/;
  const left = a.trim().match(number);
  const right = b.trim().match(number);
  if (left && right && left[2] === right[2]) {
    return Number(left[1].replaceAll(",", "")) - Number(right[1].replaceAll(",", ""));
  }
  return a.localeCompare(b, "zh-CN", { numeric: true });
}

/**
 * 渲染支持按列排序、全屏查看、悬停复制表格、导出 CSV 与左右横向滚动阴影提示的 Markdown 表格。
 */
export function MarkdownTable({
  children,
  streaming = false,
  ...props
}: ComponentPropsWithoutRef<"table"> & { streaming?: boolean }) {
  const openDesk = useContext(WorkbenchContext);
  const [sort, setSort] = useState<{ column: number; direction: 1 | -1 }>();
  const [fullscreen, setFullscreen] = useState(false);
  const previousLeft = useRef<number | undefined>(undefined);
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
    if (!fullscreen && previousLeft.current !== undefined) {
      el.scrollLeft = previousLeft.current;
      el.closest(".chat-table-wrap")?.querySelector<HTMLButtonElement>(".table-expand")?.focus({ preventScroll: true });
      previousLeft.current = undefined;
    }
    updateScrollEdges();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateScrollEdges);
    observer.observe(el);
    if (tableRef.current) observer.observe(tableRef.current);
    return () => observer.disconnect();
  }, [updateScrollEdges, children, fullscreen]);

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

  // 排序只调整行的展示次序，保留链接、公式及代码等原有 React 节点。
  const contents = streaming ? children : elements(children).map(section => {
    const rows = elements(section.props.children);
    if (section.type === "thead") return cloneElement(section, {}, rows.map(row =>
      cloneElement(row, {}, elements(row.props.children).map((cell, column) => {
        const active = sort?.column === column;
        const direction = active && sort.direction === 1 ? "ascending" : active ? "descending" : "none";
        return cloneElement(cell, { "aria-sort": direction, "aria-label": cellText(cell.props.children) },
          <>{cell.props.children}<button type="button" className="table-sort" aria-label={"排序：" + cellText(cell.props.children)}
            onClick={() => setSort(active && sort.direction === -1 ? undefined : { column, direction: active ? -1 : 1 })}>
            {active ? sort.direction === 1 ? "↑" : "↓" : "↕"}
          </button></>);
      }))
    ));
    if (!sort || section.type !== "tbody") return section;
    const keyed = rows.map(row => ({ row, text: cellText(elements(row.props.children)[sort.column]) }));
    keyed.sort((a, b) => compareText(a.text, b.text) * sort.direction);
    return cloneElement(section, {}, keyed.map(item => item.row));
  });

  const table = (
    <div className="chat-table-wrap">
      {!streaming ? (
        <div className="chat-table-toolbar">
          {!fullscreen && <button type="button" className="table-expand" onClick={() => {
            previousLeft.current = scrollRef.current?.scrollLeft;
            setFullscreen(true);
          }}><Maximize2 size={13} />全屏查看</button>}
          <button type="button" onClick={() => void handleCopyTsv()}>
            {copyState === "copied" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
            <span>{copyState === "copied" ? "已复制" : copyState === "error" ? "复制失败" : "复制表格"}</span>
          </button>
          {openDesk && !fullscreen && <button type="button" aria-label="编辑表格" onClick={e => {
            const rows = extractTableRows(tableRef.current!);
            const text = tableRowsToTsv(rows);
            openDesk({ id: "table-" + e.currentTarget.closest(".message")?.getAttribute("data-message-id") + fingerprint(text),
              title: rows[0].join(" · "), kind: "table", text });
          }}><PanelRightOpen size={14} />编辑</button>}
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
          <table ref={tableRef} {...props}>{contents}</table>
        </div>
      </div>
    </div>
  );
  if (!fullscreen) return table;
  return <Dialog open onOpenChange={setFullscreen}>
    <DialogContent className="table-fullscreen message-markdown" backdropClassName="chat-reading-backdrop">
      <header><DialogTitle>表格预览</DialogTitle><DialogClose aria-label="退出全屏"><X size={18} /></DialogClose></header>
      {table}
    </DialogContent>
  </Dialog>;
}

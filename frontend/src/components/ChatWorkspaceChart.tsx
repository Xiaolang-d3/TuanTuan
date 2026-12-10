import { useEffect, useRef, useState } from "react";
import type { EChartsCoreOption, EChartsType } from "echarts/core";
import { downloadText } from "../features/chat/result-files";
import "./ChatWorkspaceChart.css";

export type ChartKind = "bar" | "stacked-bar" | "horizontal-bar" | "line" | "pie" | "radar";

export type ChartSeriesSpec = {
  name: string;
  data: number[];
};

export type ChartItemSpec = {
  name: string;
  value: number;
};

export type ChartSpec = {
  type: ChartKind;
  title?: string;
  subtitle?: string;
  unit?: string;
  categories: string[];
  series: ChartSeriesSpec[];
  items?: ChartItemSpec[];
};

type EChartsModule = typeof import("echarts/core");

let echartsLoadPromise: Promise<EChartsModule> | null = null;

function loadECharts(): Promise<EChartsModule> {
  if (!echartsLoadPromise) {
    echartsLoadPromise = Promise.all([
      import("echarts/core"),
      import("echarts/charts"),
      import("echarts/components"),
      import("echarts/renderers")
    ])
      .then(([core, charts, components, renderers]) => {
        core.use([
          charts.BarChart,
          charts.LineChart,
          charts.PieChart,
          charts.RadarChart,
          components.GridComponent,
          components.LegendComponent,
          components.TooltipComponent,
          renderers.SVGRenderer
        ]);
        return core;
      })
      .catch((error) => {
        echartsLoadPromise = null;
        throw error;
      });
  }
  return echartsLoadPromise;
}

function stripTrailingJsonCommas(raw: string): string {
  return raw.replace(/,\s*([}\]])/g, "$1");
}

function extractJsonObject(raw: string): string {
  const trimmed = raw.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  const slice = start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed;
  return stripTrailingJsonCommas(slice);
}

function asTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseNumericWithUnit(value: unknown): { number: number; unit: string } | null {
  if (typeof value === "number") return Number.isFinite(value) ? { number: value, unit: "" } : null;
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  const match = text.match(/^(?:约|大约|近|超过)?\s*([¥￥$€])?\s*([-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*([^\d\s,，。;；]{1,12})?$/);
  if (!match) return null;
  const num = Number(match[2].replace(/,/g, ""));
  if (!Number.isFinite(num)) return null;
  const prefix = match[1] ?? "";
  const suffix = (match[3] ?? "").trim();
  const unit = suffix || (prefix ? prefix : "");
  return { number: num, unit };
}

function commonUnit(units: string[]): string {
  const nonEmpty = units.filter(Boolean);
  if (!nonEmpty.length) return "";
  const first = nonEmpty[0];
  return nonEmpty.every((unit) => unit === first) ? first : "";
}

function normalizeChartKind(value: unknown, stacked?: unknown): ChartKind {
  const raw = asTrimmedString(value).toLowerCase();
  if (raw === "stacked-bar" || raw === "stacked" || raw === "bar-stacked" || (stacked === true && (!raw || raw === "bar"))) {
    return "stacked-bar";
  }
  if (raw === "horizontal" || raw === "horizontal-bar" || raw === "hbar") return "horizontal-bar";
  if (raw === "line" || raw === "area") return "line";
  if (raw === "pie" || raw === "donut" || raw === "ring") return "pie";
  if (raw === "radar") return "radar";
  return "bar";
}

/**
 * 解析并校验回答中的 chart/echarts JSON 数据块。
 */
export function parseChartSpec(raw: string): ChartSpec | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonObject(trimmed));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const type = normalizeChartKind(record.type ?? record.chartType, record.stacked);
  const title = asTrimmedString(record.title);
  const subtitle = asTrimmedString(record.subtitle);
  const explicitUnit = asTrimmedString(record.unit);

  const rawItems = Array.isArray(record.items) ? record.items : Array.isArray(record.data) ? record.data : null;
  if (rawItems) {
    const parsedItems = rawItems.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const item = entry as Record<string, unknown>;
      const name = asTrimmedString(item.name ?? item.label ?? item.title);
      const parsedVal = parseNumericWithUnit(item.value ?? item.count ?? item.score);
      return name && parsedVal ? [{ name, value: parsedVal.number, unit: parsedVal.unit }] : [];
    });
    if (parsedItems.length) {
      const unit = explicitUnit || commonUnit(parsedItems.map((item) => item.unit));
      const items = parsedItems.map(({ name, value }) => ({ name, value }));
      return {
        type,
        ...(title ? { title } : {}),
        ...(subtitle ? { subtitle } : {}),
        ...(unit ? { unit } : {}),
        categories: items.map((item) => item.name),
        series: [{ name: title || "数值", data: items.map((item) => item.value) }],
        items
      };
    }
  }

  const rawCategories = Array.isArray(record.categories) ? record.categories : Array.isArray(record.labels) ? record.labels : [];
  const categories = rawCategories.map((item) => (typeof item === "number" ? String(item) : asTrimmedString(item))).filter(Boolean);
  const rawSeries = Array.isArray(record.series) ? record.series : [];
  const detectedUnits: string[] = [];
  const series = rawSeries.flatMap((entry, index): ChartSeriesSpec[] => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    const rawData = Array.isArray(item.data) ? item.data : [];
    const parsedValues = rawData.map(parseNumericWithUnit);
    if (!parsedValues.length || parsedValues.some((value) => value === null)) return [];
    const numbers = (parsedValues as Array<{ number: number; unit: string }>).map((value) => {
      detectedUnits.push(value.unit);
      return value.number;
    });
    if (categories.length && numbers.length !== categories.length) return [];
    const name = asTrimmedString(item.name) || `系列 ${index + 1}`;
    return [{ name, data: numbers }];
  });
  if (!categories.length || !series.length) return null;
  const unit = explicitUnit || commonUnit(detectedUnits);

  return {
    type,
    ...(title ? { title } : {}),
    ...(subtitle ? { subtitle } : {}),
    ...(unit ? { unit } : {}),
    categories,
    series,
    ...(series.length === 1 ? { items: categories.map((name, index) => ({ name, value: series[0].data[index] })) } : {})
  };
}

const CHART_PALETTE_LIGHT = ["#2563eb", "#0d9488", "#d97706", "#7c3aed", "#db2777", "#4f46e5"];
const CHART_PALETTE_DARK = ["#60a5fa", "#2dd4bf", "#fbbf24", "#a78bfa", "#f472b6", "#818cf8"];

function readChartTheme(element: HTMLElement) {
  const style = getComputedStyle(element);
  const token = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  const dark = document.documentElement.dataset.theme === "dark";
  return {
    dark,
    palette: dark ? CHART_PALETTE_DARK : CHART_PALETTE_LIGHT,
    text: token("--color-text", dark ? "#f5f5f5" : "#171717"),
    secondary: token("--color-text-secondary", dark ? "#d4d4d4" : "#525252"),
    muted: token("--color-text-muted", dark ? "#a3a3a3" : "#737373"),
    border: token("--color-border", dark ? "#383838" : "#e5e5e5"),
    surface: token("--color-surface", dark ? "#191919" : "#ffffff"),
    subtle: token("--color-surface-subtle", dark ? "#242424" : "#f4f4f4")
  };
}

function buildChartOption(spec: ChartSpec, theme: ReturnType<typeof readChartTheme>): EChartsCoreOption {
  const unitSuffix = spec.unit ? ` ${spec.unit}` : "";
  const tooltipBase = {
    confine: true,
    backgroundColor: theme.surface,
    borderColor: theme.border,
    textStyle: { color: theme.text, fontSize: 12 }
  };

  if (spec.type === "pie") {
    const pieData = spec.items ?? spec.categories.map((name, index) => ({ name, value: spec.series[0]?.data[index] ?? 0 }));
    return {
      animation: false,
      color: theme.palette,
      tooltip: {
        ...tooltipBase,
        trigger: "item",
        formatter: `{b}：{c}${unitSuffix} ({d}%)`
      },
      legend: {
        bottom: 0,
        itemWidth: 10,
        itemHeight: 10,
        textStyle: { color: theme.secondary, fontSize: 11 }
      },
      series: [{
        type: "pie",
        radius: ["42%", "70%"],
        center: ["50%", "44%"],
        avoidLabelOverlap: true,
        label: { color: theme.secondary, fontSize: 11, formatter: `{b}: {c}${unitSuffix}` },
        data: pieData
      }]
    };
  }

  if (spec.type === "radar") {
    const allValues = spec.series.flatMap((item) => item.data);
    const maxValue = Math.max(10, ...allValues);
    const ceiling = maxValue <= 5 ? 5 : maxValue <= 10 ? 10 : maxValue <= 100 ? 100 : Math.ceil(maxValue * 1.15);
    return {
      animation: false,
      color: theme.palette,
      tooltip: { ...tooltipBase, trigger: "item" },
      legend: spec.series.length > 1 ? {
        bottom: 0,
        itemWidth: 10,
        itemHeight: 10,
        textStyle: { color: theme.secondary, fontSize: 11 }
      } : undefined,
      radar: {
        center: ["50%", spec.series.length > 1 ? "46%" : "50%"],
        radius: "64%",
        indicator: spec.categories.map((name) => ({ name, max: ceiling })),
        axisName: { color: theme.secondary, fontSize: 11 },
        splitArea: { areaStyle: { color: [theme.surface, theme.subtle] } },
        splitLine: { lineStyle: { color: theme.border } },
        axisLine: { lineStyle: { color: theme.border } }
      },
      series: [{
        type: "radar",
        data: spec.series.map((item) => ({
          name: item.name,
          value: item.data,
          areaStyle: { opacity: 0.16 }
        }))
      }]
    };
  }

  const horizontal = spec.type === "horizontal-bar";
  const stacked = spec.type === "stacked-bar";
  const showLegend = spec.series.length > 1;
  const axisLabel = { color: theme.muted, fontSize: 11 };
  const categoryAxis = {
    type: "category" as const,
    data: spec.categories,
    inverse: horizontal,
    axisLine: { lineStyle: { color: theme.border } },
    axisTick: { show: false },
    axisLabel: { ...axisLabel, interval: 0, width: horizontal ? 92 : 76, overflow: "truncate" as const }
  };
  const valueAxis = {
    type: "value" as const,
    axisLabel: {
      ...axisLabel,
      formatter: spec.unit ? `{value}${spec.unit}` : "{value}"
    },
    splitLine: { lineStyle: { color: theme.border, type: "dashed" as const } }
  };

  return {
    animation: false,
    color: theme.palette,
    tooltip: {
      ...tooltipBase,
      trigger: "axis",
      axisPointer: { type: spec.type === "line" ? "line" : "shadow" }
    },
    legend: showLegend ? {
      top: 0,
      left: 0,
      itemWidth: 10,
      itemHeight: 10,
      textStyle: { color: theme.secondary, fontSize: 11 }
    } : undefined,
    grid: {
      left: 16,
      right: 20,
      top: showLegend ? 40 : 18,
      bottom: 16,
      containLabel: true
    },
    xAxis: horizontal ? valueAxis : categoryAxis,
    yAxis: horizontal ? categoryAxis : valueAxis,
    series: spec.series.map((item, index) => spec.type === "line"
      ? {
          name: item.name,
          type: "line" as const,
          smooth: true,
          symbolSize: 6,
          data: item.data,
          areaStyle: spec.series.length === 1 ? { opacity: 0.12 } : undefined
        }
      : {
          name: item.name,
          type: "bar" as const,
          ...(stacked ? { stack: "total" } : {}),
          barMaxWidth: 28,
          itemStyle: {
            borderRadius: stacked
              ? (index === spec.series.length - 1 ? [4, 4, 0, 0] : [0, 0, 0, 0])
              : horizontal
                ? [0, 4, 4, 0]
                : [4, 4, 0, 0]
          },
          label: spec.series.length === 1 ? {
            show: true,
            position: horizontal ? ("right" as const) : ("top" as const),
            color: theme.secondary,
            fontSize: 11,
            formatter: spec.unit ? `{c}${spec.unit}` : "{c}"
          } : undefined,
          data: item.data
        })
  };
}

/** 渲染回答内嵌的 ECharts SVG 数据图表。 */
export function ChatWorkspaceChart({
  source,
  streaming = false
}: {
  source: string;
  streaming?: boolean;
}) {
  const trimmed = source.endsWith("\n") ? source.slice(0, -1) : source;
  const spec = streaming ? null : parseChartSpec(trimmed);
  const hostRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<EChartsType | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [themeRevision, setThemeRevision] = useState(0);
  const [copied, setCopied] = useState(false);
  const [viewMode, setViewMode] = useState<"chart" | "table">("chart");

  useEffect(() => {
    setViewMode("chart");
  }, [trimmed]);

  useEffect(() => {
    if (viewMode === "chart" && status === "ready") {
      const id = window.requestAnimationFrame(() => chartRef.current?.resize());
      return () => window.cancelAnimationFrame(id);
    }
  }, [viewMode, status]);

  useEffect(() => {
    const observer = new MutationObserver(() => setThemeRevision((tick) => tick + 1));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setCopied(false);
    if (streaming || !spec || !hostRef.current) {
      setStatus(streaming ? "idle" : "error");
      return;
    }

    const element = hostRef.current;
    let cancelled = false;
    let instance: EChartsType | null = null;
    let resizeObserver: ResizeObserver | null = null;

    setStatus("loading");
    void loadECharts()
      .then((echarts) => {
        if (cancelled || !hostRef.current) return;
        instance = echarts.init(element, undefined, { renderer: "svg" });
        chartRef.current = instance;
        instance.setOption(buildChartOption(spec, readChartTheme(element)));
        if (typeof ResizeObserver !== "undefined") {
          resizeObserver = new ResizeObserver(() => instance?.resize());
          resizeObserver.observe(element);
        }
        setStatus("ready");
      })
      .catch(() => {
        if (!cancelled) setStatus("error");
      });

    return () => {
      cancelled = true;
      resizeObserver?.disconnect();
      instance?.dispose();
      if (chartRef.current === instance) chartRef.current = null;
    };
  }, [trimmed, streaming, themeRevision]);

  if (streaming) {
    return (
      <div className="chat-chart is-pending" data-testid="chat-chart">
        <div className="chat-chart-pending" role="status">图表生成中，完成后显示…</div>
      </div>
    );
  }

  if (!spec || status === "error") {
    return (
      <div className="chat-chart is-error" data-testid="chat-chart">
        <div className="chat-chart-fallback" role="alert">
          <div className="chat-chart-fallback-header">
            <span>
              <strong>暂时无法显示这张图表</strong>
              <small>图表数据格式不完整或暂不支持。</small>
            </span>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(trimmed).then(() => setCopied(true)).catch(() => setCopied(false));
              }}
            >
              {copied ? "已复制" : "复制数据"}
            </button>
          </div>
          <pre><code>{trimmed}</code></pre>
        </div>
      </div>
    );
  }

  return (
    <section className={`chat-chart is-${status}`} data-testid="chat-chart" aria-label={spec.title || "数据图表"}>
      <div className="chat-chart-toolbar">
        <div className="chat-chart-heading">
          <strong>{spec.title || "数据视图"}</strong>
          {spec.subtitle ? <small>{spec.subtitle}</small> : null}
        </div>
        <div className="chat-chart-actions">
          <div className="chat-chart-export-actions">
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(trimmed).then(() => setCopied(true)).catch(() => setCopied(false));
              }}
            >
              {copied ? "已复制" : "复制数据"}
            </button>
            <button
              type="button"
              disabled={status !== "ready" || viewMode !== "chart"}
              onClick={() => {
                const svg = hostRef.current?.querySelector("svg");
                if (svg) downloadText(new XMLSerializer().serializeToString(svg), `${spec.title || "图表"}.svg`, "image/svg+xml");
              }}
            >
              下载 SVG
            </button>
          </div>
          <div className="chat-chart-view-switch" role="group" aria-label="切换视图">
            <button
              type="button"
              aria-pressed={viewMode === "chart"}
              onClick={() => setViewMode("chart")}
            >
              图表
            </button>
            <button
              type="button"
              aria-pressed={viewMode === "table"}
              onClick={() => setViewMode("table")}
            >
              表格
            </button>
          </div>
        </div>
      </div>
      <div className="chat-chart-canvas-wrap" hidden={viewMode !== "chart"}>
        <div
          ref={hostRef}
          className={`chat-chart-canvas is-${spec.type}`}
          role="img"
          aria-label={spec.title || "数据图表"}
        />
        {status === "loading" ? <div className="chat-chart-pending" role="status">正在绘制图表…</div> : null}
      </div>
      {viewMode === "table" ? (
        <div className="chat-chart-table-wrap" role="region" aria-label={`${spec.title || "数据视图"} 数据表`} tabIndex={0}>
          <table className="chat-chart-table">
            <thead>
              <tr>
                <th scope="col">类目</th>
                {spec.series.map((series, index) => (
                  <th key={`${series.name}-${index}`} scope="col">
                    {series.name}{spec.unit ? `（${spec.unit}）` : ""}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {spec.categories.map((category, rowIndex) => (
                <tr key={`${category}-${rowIndex}`}>
                  <td>{category}</td>
                  {spec.series.map((series, colIndex) => (
                    <td key={`${colIndex}-${rowIndex}`}>{series.data[rowIndex]}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

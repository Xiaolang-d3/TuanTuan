import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ChatWorkspaceChart, parseChartSpec } from "./ChatWorkspaceChart";

const mocks = vi.hoisted(() => ({
  use: vi.fn(),
  init: vi.fn(),
  setOption: vi.fn(),
  resize: vi.fn(),
  dispose: vi.fn(),
  downloadText: vi.fn()
}));

vi.mock("echarts/core", () => ({
  use: mocks.use,
  init: (element: HTMLElement) => {
    mocks.init(element);
    element.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40"><rect width="10" height="10" /></svg>';
    return {
      setOption: mocks.setOption,
      resize: mocks.resize,
      dispose: mocks.dispose
    };
  }
}));
vi.mock("echarts/charts", () => ({ BarChart: {}, LineChart: {}, PieChart: {}, RadarChart: {} }));
vi.mock("echarts/components", () => ({ GridComponent: {}, LegendComponent: {}, TooltipComponent: {} }));
vi.mock("echarts/renderers", () => ({ SVGRenderer: {} }));
vi.mock("../features/chat/result-files", () => ({ downloadText: mocks.downloadText }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("parses bar, line, pie, and radar chart specs and rejects invalid numbers", () => {
  const bar = parseChartSpec(JSON.stringify({
    type: "bar",
    title: "门票对比",
    unit: "元",
    categories: ["常规日", "高峰日"],
    series: [{ name: "成人票", data: [475, 719] }]
  }));
  expect(bar?.type).toBe("bar");
  expect(bar?.series[0].data).toEqual([475, 719]);

  const pie = parseChartSpec(JSON.stringify({
    type: "pie",
    items: [{ name: "交通", value: 300 }, { name: "门票", value: 475 }]
  }));
  expect(pie?.type).toBe("pie");
  expect(pie?.categories).toEqual(["交通", "门票"]);

  const radar = parseChartSpec(JSON.stringify({
    type: "radar",
    categories: ["刺激度", "亲子度", "排队时长"],
    series: [{ name: "热力追踪", data: [4, 5, 5] }]
  }));
  expect(radar?.type).toBe("radar");

  expect(parseChartSpec('{"type":"line","categories":["A"],"series":[{"name":"S","data":[null]}]}')).toBeNull();
  expect(parseChartSpec("not json")).toBeNull();

  const dirty = parseChartSpec(`说明前缀 {"type":"bar","title":"费用","categories":["门票","餐饮"],"series":[{"name":"预算","data":["¥475","1,200元",]},],}`);
  expect(dirty?.series[0].data).toEqual([475, 1200]);

  const inferredUnit = parseChartSpec(JSON.stringify({
    type: "bar",
    categories: ["A", "B"],
    series: [{ name: "耗时", data: ["65分钟", "约 40 分钟"] }]
  }));
  expect(inferredUnit?.unit).toBe("分钟");
  expect(inferredUnit?.series[0].data).toEqual([65, 40]);

  const stacked = parseChartSpec(JSON.stringify({
    type: "stacked-bar",
    categories: ["门票", "餐饮"],
    series: [{ name: "成人", data: [475, 180] }, { name: "儿童", data: [355, 120] }]
  }));
  expect(stacked?.type).toBe("stacked-bar");
});

it("renders stacked-bar option and toggles between chart and table views", async () => {
  const source = JSON.stringify({
    type: "stacked-bar",
    title: "费用构成",
    unit: "元",
    categories: ["常规日", "高峰日"],
    series: [
      { name: "门票", data: [475, 719] },
      { name: "餐饮", data: [180, 220] }
    ]
  });
  render(<ChatWorkspaceChart source={source} />);
  await waitFor(() => expect(mocks.setOption).toHaveBeenCalledTimes(1));
  const option = mocks.setOption.mock.calls[0][0];
  expect(option.series[0].stack).toBe("total");
  expect(option.series[1].stack).toBe("total");

  const tableButton = screen.getByRole("button", { name: "表格" });
  const chartButton = screen.getByRole("button", { name: "图表" });
  expect(chartButton).toHaveAttribute("aria-pressed", "true");

  fireEvent.click(tableButton);
  expect(tableButton).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("table")).toBeVisible();
  expect(screen.getByRole("columnheader", { name: "门票（元）" })).toBeVisible();
  expect(screen.getByRole("cell", { name: "719" })).toBeVisible();
  expect(screen.getByRole("button", { name: "下载 SVG" })).toBeDisabled();

  fireEvent.click(chartButton);
  expect(chartButton).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByRole("table")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "下载 SVG" })).toBeEnabled();
});

it("shows streaming placeholder without initializing ECharts, then renders SVG and supports export", async () => {
  const source = JSON.stringify({
    type: "line",
    title: "客流趋势",
    categories: ["9:00", "12:00"],
    series: [{ name: "排队分钟", data: [35, 95] }]
  });
  const { rerender } = render(<ChatWorkspaceChart source={source} streaming />);
  expect(screen.getByRole("status")).toHaveTextContent("图表生成中");
  expect(mocks.init).not.toHaveBeenCalled();

  rerender(<ChatWorkspaceChart source={source} />);
  await waitFor(() => expect(mocks.setOption).toHaveBeenCalledTimes(1));
  expect(mocks.setOption.mock.calls[0][0].grid).toMatchObject({ containLabel: true });
  const svgBtn = screen.getByRole("button", { name: "下载 SVG" });
  expect(svgBtn).toBeEnabled();
  fireEvent.click(svgBtn);
  expect(mocks.downloadText).toHaveBeenCalledWith(expect.stringContaining("<svg"), "客流趋势.svg", "image/svg+xml");
});

it("shows fallback alert when chart JSON is invalid", () => {
  render(<ChatWorkspaceChart source="{broken" />);
  expect(screen.getByRole("alert")).toHaveTextContent("暂时无法显示这张图表");
});

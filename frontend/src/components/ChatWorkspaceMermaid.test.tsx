import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ChatWorkspaceMermaid } from "./ChatWorkspaceMermaid";

const mocks = vi.hoisted(() => ({ initialize: vi.fn(), render: vi.fn(), downloadText: vi.fn() }));
vi.mock("mermaid", () => ({ default: { initialize: mocks.initialize, render: mocks.render } }));
vi.mock("../features/chat/result-files", () => ({ downloadText: mocks.downloadText }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });
const source = "flowchart LR\nA-->B\n";

it("downloads source even before rendering, then exports the rendered SVG", async () => {
  mocks.render.mockResolvedValue({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><text>A</text></svg>' });
  render(<ChatWorkspaceMermaid source={source} />);
  fireEvent.click(screen.getByRole("button", { name: "下载源码" }));
  expect(mocks.downloadText).toHaveBeenCalledWith(source.trimEnd(), "图表.mmd");
  const svg = screen.getByRole("button", { name: "下载 SVG" });
  await waitFor(() => expect(svg).toBeEnabled());
  fireEvent.click(svg);
  expect(mocks.downloadText).toHaveBeenLastCalledWith(expect.stringContaining('xmlns="http://www.w3.org/2000/svg"'), "图表.svg", "image/svg+xml");
});

it("retains source download when rendering fails and disables SVG export", async () => {
  mocks.render.mockRejectedValue(new Error("bad syntax"));
  render(<ChatWorkspaceMermaid source="not a diagram" />);
  expect(await screen.findByRole("alert")).toHaveTextContent("暂时无法显示");
  expect(screen.getByRole("button", { name: "下载 SVG" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "下载源码" }));
  expect(mocks.downloadText).toHaveBeenCalledWith("not a diagram", "图表.mmd");
});

it("does not offer final downloads during generation", () => {
  const { container } = render(<ChatWorkspaceMermaid source={source} streaming />);
  expect(container.querySelector(".chat-mermaid.is-pending")).toBeInTheDocument();
  expect(container.querySelector('[data-skeleton="mermaid"]')).toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent("图表生成中");
  expect(screen.queryByRole("button", { name: "下载 SVG" })).not.toBeInTheDocument();
  expect(mocks.render).not.toHaveBeenCalled();
});

it("supports zoom, reset, and fullscreen controls after rendering", async () => {
  mocks.render.mockResolvedValue({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><text>A</text></svg>' });
  const { container } = render(<ChatWorkspaceMermaid source={source} />);
  const zoomIn = screen.getByRole("button", { name: "放大" });
  await waitFor(() => expect(zoomIn).toBeEnabled());

  expect(screen.getByText("100%")).toBeVisible();
  fireEvent.click(zoomIn);
  expect(screen.getByText("120%")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "缩小" }));
  expect(screen.getByText("100%")).toBeVisible();

  fireEvent.click(zoomIn);
  fireEvent.click(screen.getByRole("button", { name: "复位视图" }));
  expect(screen.getByText("100%")).toBeVisible();

  fireEvent.click(screen.getByRole("button", { name: "全屏展示" }));
  expect(container.querySelector(".chat-mermaid.is-fullscreen")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "退出全屏" }));
  expect(container.querySelector(".chat-mermaid.is-fullscreen")).not.toBeInTheDocument();
});

it("defaults long horizontal flowcharts to vertical TD layout and allows toggling direction", async () => {
  const longLr = "flowchart LR\nA-->B-->C-->D-->E-->F";
  mocks.render.mockResolvedValue({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 80"><text>A</text></svg>' });
  render(<ChatWorkspaceMermaid source={longLr} />);
  await waitFor(() => expect(mocks.render).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("flowchart TD")));

  fireEvent.click(screen.getByRole("button", { name: "切换为横向流程图" }));
  await waitFor(() => expect(mocks.render).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("flowchart LR")));

  fireEvent.click(screen.getByRole("button", { name: "下载源码" }));
  expect(mocks.downloadText).toHaveBeenCalledWith(longLr, "图表.mmd");
});

it("displays diagram type badge and enhances rendered SVG nodes without overwriting custom fills", async () => {
  mocks.render.mockResolvedValue({
    svg: [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120">',
      '<g class="cluster"><rect width="180" height="100" /></g>',
      '<g class="node"><rect width="40" height="20" /></g>',
      '<g class="node"><polygon points="0,10 10,0 20,10 10,20" /></g>',
      '<g class="node"><rect width="40" height="20" style="fill: rgb(255, 0, 0);" /></g>',
      '<g class="node"><rect width="40" height="20" /></g>',
      '<g class="edgeLabel"><rect width="20" height="10" /></g>',
      '<g class="edgePath"><path class="path" d="M0,0 L10,10" /></g>',
      "</svg>"
    ].join("")
  });
  const { container } = render(<ChatWorkspaceMermaid source={source} />);
  expect(screen.getByText("流程图")).toBeVisible();
  await waitFor(() => expect(container.querySelector(".chat-mermaid.is-ready")).toBeInTheDocument());

  const nodeRects = container.querySelectorAll<SVGRectElement>(".node rect");
  expect(nodeRects[0]).toHaveAttribute("rx", "10");
  expect(nodeRects[0]?.style.fill).toBe("#eef2ff");
  expect(nodeRects[1]?.style.fill).toBe("rgb(255, 0, 0)");
  expect(nodeRects[2]?.style.fill).toBe("#ecfdf5");
  expect(container.querySelector<SVGPolygonElement>(".node polygon")?.style.fill).toBe("#fffbeb");
  expect(container.querySelector(".cluster rect")).toHaveAttribute("rx", "14");
  expect(container.querySelector(".edgeLabel rect")).toHaveAttribute("rx", "6");
  expect(container.querySelector(".edgePath path")).toHaveAttribute("stroke-linecap", "round");
});

it("resets zoom scale when double-clicking the viewport", async () => {
  mocks.render.mockResolvedValue({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><text>A</text></svg>' });
  const { container } = render(<ChatWorkspaceMermaid source={"sequenceDiagram\nA->>B: hi"} />);
  expect(screen.getByText("时序图")).toBeVisible();
  const zoomIn = screen.getByRole("button", { name: "放大" });
  await waitFor(() => expect(zoomIn).toBeEnabled());

  fireEvent.click(zoomIn);
  expect(screen.getByText("120%")).toBeVisible();
  fireEvent.doubleClick(container.querySelector(".chat-mermaid-viewport")!);
  expect(screen.getByText("100%")).toBeVisible();
});

it("highlights visual start and end nodes by transform coordinates instead of subgraph DOM order", async () => {
  mocks.render.mockResolvedValue({
    svg: [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 300">',
      '<g class="node" id="mid" transform="translate(80, 140)"><rect class="label-container" width="60" height="30" /></g>',
      '<g class="node" id="start" transform="translate(80, 24)"><path class="label-container" d="M0,0 H60 V30 H0 Z" /></g>',
      '<g class="node" id="end" transform="translate(80, 260)"><rect class="label-container" width="60" height="30" /></g>',
      "</svg>"
    ].join("")
  });
  const { container } = render(<ChatWorkspaceMermaid source={"flowchart TD\nA-->B\n"} />);
  await waitFor(() => expect(container.querySelector(".chat-mermaid.is-ready")).toBeInTheDocument());

  expect(container.querySelector<SVGRectElement>("#mid .label-container")?.style.fill).toBe("");
  expect(container.querySelector<SVGPathElement>("#start .label-container")?.style.fill).toBe("#eef2ff");
  expect(container.querySelector<SVGRectElement>("#end .label-container")?.style.fill).toBe("#ecfdf5");
});

it("fits card width tightly to rendered viewBox dimensions and clears inline SVG max-width", async () => {
  mocks.render.mockResolvedValue({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 500"><text>A</text></svg>' });
  const { container, rerender } = render(<ChatWorkspaceMermaid source={"flowchart TD\nA-->B\n"} />);
  await waitFor(() => expect(container.querySelector(".chat-mermaid.is-ready")).toBeInTheDocument());
  expect(container.querySelector<HTMLElement>(".chat-mermaid")?.style.getPropertyValue("--chat-mermaid-fit-width")).toBe("387px");

  mocks.render.mockResolvedValue({ svg: '<svg xmlns="http://www.w3.org/2000/svg" style="max-width: 920px;" viewBox="0 0 920 260"><text>A</text></svg>' });
  rerender(<ChatWorkspaceMermaid source={"flowchart LR\nA-->B\n"} />);
  await waitFor(() => expect(container.querySelector(".chat-mermaid.is-ready")).toBeInTheDocument());
  expect(container.querySelector<HTMLElement>(".chat-mermaid")?.style.getPropertyValue("--chat-mermaid-fit-width")).toBe("954px");
  expect(container.querySelector<SVGSVGElement>(".chat-mermaid-canvas svg")?.style.maxWidth).toBe("");
});

it("keeps touch controls open on touch tap and closes when tapping outside", async () => {
  mocks.render.mockResolvedValue({ svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 500"><text>A</text></svg>' });
  const { container } = render(<ChatWorkspaceMermaid source={"flowchart TD\nA-->B\n"} />);
  await waitFor(() => expect(container.querySelector(".chat-mermaid.is-ready")).toBeInTheDocument());

  const card = container.querySelector(".chat-mermaid");
  expect(card).not.toHaveClass("is-controls-open");

  fireEvent.pointerDown(container.querySelector(".chat-mermaid-viewport")!, { pointerType: "touch" });
  expect(card).toHaveClass("is-controls-open");

  fireEvent.pointerDown(document.body);
  expect(card).not.toHaveClass("is-controls-open");
});

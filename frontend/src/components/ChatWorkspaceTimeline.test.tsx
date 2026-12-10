import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ChatWorkspaceTimeline, parseTimelineSpec } from "./ChatWorkspaceTimeline";

afterEach(() => cleanup());

it("parses timeline JSON with optional metadata and points", () => {
  const spec = parseTimelineSpec(JSON.stringify({
    title: "一日高效动线",
    subtitle: "开园到闭园",
    items: [
      { time: "07:30", title: "入园直冲疯狂动物城", badge: "早享卡", description: "先刷热力追踪", points: ["排队约 20 分钟"] },
      { title: "" }
    ]
  }));
  expect(spec?.title).toBe("一日高效动线");
  expect(spec?.items).toHaveLength(1);
  expect(spec?.items[0].time).toBe("07:30");
  expect(spec?.items[0].points).toEqual(["排队约 20 分钟"]);
});

it("renders streaming placeholder, vertical timeline, and invalid fallback", () => {
  const source = JSON.stringify({
    title: "推荐动线",
    items: [{ time: "08:00", title: "热力追踪", badge: "必玩", description: "建议早间体验" }]
  });
  const { container, rerender } = render(<ChatWorkspaceTimeline source={source} streaming />);
  expect(screen.getByRole("status")).toHaveTextContent("行程/步骤整理中");
  expect(container.querySelector('[data-skeleton="timeline"]')).toBeInTheDocument();

  rerender(<ChatWorkspaceTimeline source={source} />);
  expect(container.querySelector(".chat-timeline.is-ready")).toBeInTheDocument();
  expect(screen.getByText("推荐动线")).toBeVisible();
  expect(screen.getByText("08:00")).toBeVisible();
  expect(screen.getByText("热力追踪")).toBeVisible();
  expect(screen.getByText("必玩")).toBeVisible();

  rerender(<ChatWorkspaceTimeline source="{broken" />);
  expect(screen.getByRole("alert")).toHaveTextContent("暂时无法显示时间轴");
});

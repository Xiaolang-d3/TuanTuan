import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ChatWorkspaceCards, parseInfoCardsSpec } from "./ChatWorkspaceCards";

afterEach(() => cleanup());

it("parses structured info cards and ignores empty items", () => {
  const spec = parseInfoCardsSpec(JSON.stringify({
    title: "热门项目速览",
    items: [
      { title: "疯狂动物城：热力追踪", badge: "必玩", value: "排队 60-90 分", summary: "室内无轨乘骑", points: ["开园直冲", "可购尊享卡"] },
      { title: "" }
    ]
  }));
  expect(spec?.title).toBe("热门项目速览");
  expect(spec?.items).toHaveLength(1);
  expect(spec?.items[0].points).toEqual(["开园直冲", "可购尊享卡"]);
});

it("renders streaming placeholder, ready cards, and malformed fallback", () => {
  const source = JSON.stringify({
    title: "推荐方案",
    items: [{ title: "高效一日游", badge: "推荐", value: "¥475 起", points: ["早享卡入园"] }]
  });
  const { container, rerender } = render(<ChatWorkspaceCards source={source} streaming />);
  expect(screen.getByRole("status")).toHaveTextContent("卡片内容整理中");
  expect(container.querySelector('[data-skeleton="cards"]')).toBeInTheDocument();

  rerender(<ChatWorkspaceCards source={source} />);
  expect(container.querySelector(".chat-cards.is-ready")).toBeInTheDocument();
  expect(screen.getByText("推荐方案")).toBeVisible();
  expect(screen.getByText("高效一日游")).toBeVisible();
  expect(screen.getByText("¥475 起")).toBeVisible();
  expect(screen.getByText("早享卡入园")).toBeVisible();

  rerender(<ChatWorkspaceCards source="{invalid" />);
  expect(screen.getByRole("alert")).toHaveTextContent("暂时无法显示结构化卡片");
});

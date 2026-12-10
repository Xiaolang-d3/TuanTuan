import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ChatWorkspaceChoices, QuickReplyContext, formatSelectedChoicesPrompt, parseChoicesSpec } from "./ChatWorkspaceChoices";

afterEach(() => cleanup());

it("parses choices with default send fallback to label", () => {
  const spec = parseChoicesSpec(JSON.stringify({
    title: "接下来想看哪部分？",
    items: [
      { label: "亲子路线", description: "少排队、多演出", badge: "省力" },
      { label: "刺激项目路线", send: "帮我规划上海迪士尼刺激项目路线" }
    ]
  }));
  expect(spec?.items[0].send).toBe("亲子路线");
  expect(spec?.items[1].send).toBe("帮我规划上海迪士尼刺激项目路线");
});

it("sends selected choice via QuickReplyContext and disables when busy or read-only", () => {
  const send = vi.fn();
  const source = JSON.stringify({
    title: "选择方向",
    items: [
      { label: "亲子路线", send: "按亲子路线安排" },
      { label: "餐饮攻略", description: "园区餐厅与省钱贴士" }
    ]
  });

  const { rerender } = render(
    <QuickReplyContext.Provider value={{ send, busy: false }}>
      <ChatWorkspaceChoices source={source} />
    </QuickReplyContext.Provider>
  );

  fireEvent.click(screen.getByRole("button", { name: /亲子路线/ }));
  expect(send).toHaveBeenCalledWith("按亲子路线安排");

  rerender(
    <QuickReplyContext.Provider value={{ send, busy: true }}>
      <ChatWorkspaceChoices source={source} />
    </QuickReplyContext.Provider>
  );
  expect(screen.getByRole("button", { name: /亲子路线/ })).toBeDisabled();

  rerender(<ChatWorkspaceChoices source={source} />);
  expect(screen.getByRole("button", { name: /餐饮攻略/ })).toBeDisabled();

  rerender(<ChatWorkspaceChoices source={source} streaming />);
  expect(screen.getByRole("status")).toHaveTextContent("选项整理中");
  expect(document.querySelector('[data-skeleton="choices"]')).toBeInTheDocument();
});

it("parses grouped multi-dimensional choices and formats combined prompt", () => {
  const spec = parseChoicesSpec(JSON.stringify({
    title: "定制游玩方案",
    submitLabel: "按所选生成",
    groups: [
      { label: "出行人群", multiple: false, options: ["亲子", { label: "情侣", value: "情侣双人" }] },
      { label: "关注重点", multiple: true, options: ["少排队", "看烟花", "室内项目"] }
    ]
  }));
  expect(spec?.groups).toHaveLength(2);
  expect(spec?.groups?.[0].options[1]).toEqual({ label: "情侣", value: "情侣双人" });
  expect(spec?.groups?.[1].multiple).toBe(true);
  expect(formatSelectedChoicesPrompt(spec!, { 0: ["情侣双人"], 1: ["少排队", "看烟花"] })).toBe(
    "按以下偏好继续（定制游玩方案）：出行人群：情侣双人；关注重点：少排队、看烟花"
  );
  expect(formatSelectedChoicesPrompt(spec!, {})).toBe("");
});

it("supports single-select, multi-select, reset, and combined submit in grouped mode", () => {
  const send = vi.fn();
  const source = JSON.stringify({
    title: "筛选偏好",
    groups: [
      { label: "出行人群", multiple: false, options: ["亲子", "朋友结伴"] },
      { label: "关注", multiple: true, options: ["少排队", "看烟花"] }
    ]
  });

  const { rerender } = render(
    <QuickReplyContext.Provider value={{ send, busy: false }}>
      <ChatWorkspaceChoices source={source} />
    </QuickReplyContext.Provider>
  );

  const submit = screen.getByRole("button", { name: "按所选生成" });
  expect(submit).toBeDisabled();

  fireEvent.click(screen.getByRole("button", { name: "亲子" }));
  fireEvent.click(screen.getByRole("button", { name: "朋友结伴" }));
  expect(screen.getByRole("button", { name: "亲子" })).toHaveAttribute("aria-pressed", "false");
  expect(screen.getByRole("button", { name: "朋友结伴" })).toHaveAttribute("aria-pressed", "true");

  fireEvent.click(screen.getByRole("button", { name: "看烟花" }));
  fireEvent.click(screen.getByRole("button", { name: "少排队" }));
  expect(screen.getByText("已选 3 项")).toBeVisible();
  expect(submit).toBeEnabled();

  fireEvent.click(submit);
  expect(send).toHaveBeenCalledWith("按以下偏好继续（筛选偏好）：出行人群：朋友结伴；关注：少排队、看烟花");

  fireEvent.click(screen.getByRole("button", { name: "清空" }));
  expect(submit).toBeDisabled();

  fireEvent.click(screen.getByRole("button", { name: "亲子" }));
  rerender(
    <QuickReplyContext.Provider value={{ send, busy: true }}>
      <ChatWorkspaceChoices source={source} />
    </QuickReplyContext.Provider>
  );
  expect(screen.getByRole("button", { name: "亲子" })).toBeDisabled();
  expect(screen.getByRole("button", { name: /按所选生成|已发送/ })).toBeDisabled();

  rerender(<ChatWorkspaceChoices source={source} />);
  expect(screen.getByRole("button", { name: "亲子" })).toBeDisabled();
});

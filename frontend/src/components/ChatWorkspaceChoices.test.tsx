import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ChatWorkspaceChoices, QuickReplyContext, parseChoicesSpec } from "./ChatWorkspaceChoices";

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
});

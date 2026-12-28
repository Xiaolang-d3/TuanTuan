import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { answerDiff } from "./answerDiff";
import { AnswerVersions } from "./AnswerVersions";
import type { ChatMessage } from "./types";

afterEach(cleanup);

it("大段改写时按行对齐，超长行集仍可完整还原两版", () => {
  const common = "\t保留整行\n".repeat(300);
  expect(answerDiff(`甲\n${common}乙`, `丙\n${common}丁`)).toContainEqual({ kind: "equal", text: common });
  const before = "甲\n".repeat(5000);
  const after = "乙\n".repeat(5000);
  const parts = answerDiff(before, after);
  expect(parts.filter(p => p.kind !== "insert").map(p => p.text).join("")).toBe(before);
  expect(parts.filter(p => p.kind !== "delete").map(p => p.text).join("")).toBe(after);
});

async function openVersions(...answers: (string | null)[]) {
  function messages(content: string | null): ChatMessage[] {
    if (content === null) return [];
    return [
      { id: 1, role: "user", content: "提问", created_at: "" },
      { id: 2, role: "assistant", content, created_at: "" },
    ];
  }
  const select = vi.fn();
  const load = vi.fn(async (id: number) => messages(answers[id - 1]));
  render(<AnswerVersions answer={2} actions={{
    current: 1, messages: messages(answers[0]), load, select, branch: vi.fn(), save: vi.fn(),
    groups: [answers.map((_, i) => ({ conversation: i + 1, question: i ? null : 1 }))],
  }} />);
  fireEvent.click(screen.getByRole("button", { name: "对比" }));
  const dialog = await screen.findByRole("dialog", { name: "回答版本" });
  const toggle = screen.getByRole("button", { name: "显示差异", pressed: false });
  return { dialog, toggle, select, load };
}

it("保留 Markdown 原文，标出相邻版本的中文改动并可切回继续", async () => {
  const { dialog, toggle, select, load } = await openVersions("# 今天晴天", "# 今天阴天\n~~~choices\n隐藏", "# 今天阴天！");
  expect(screen.getByRole("heading", { name: "今天晴天" })).toBeVisible();
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-pressed", "true");
  expect(dialog).toHaveTextContent("版本 1 → 版本 2");
  expect(dialog).toHaveTextContent("版本 2 → 版本 3");
  expect(dialog).not.toHaveTextContent("隐藏");
  expect([...dialog.querySelectorAll("del")].map(node => node.textContent)).toEqual(["晴"]);
  expect([...dialog.querySelectorAll("ins")].map(node => node.textContent)).toEqual(["阴", "！"]);
  fireEvent.click(toggle);
  expect(screen.getByRole("heading", { name: "今天阴天" })).toBeVisible();
  expect(load).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getAllByRole("button", { name: "在此版本继续" })[1]);
  expect(select).toHaveBeenCalledWith(2);
});

it("保留代码缩进、换行及两处改动间的上下文", async () => {
  const code = "```js\n  x = 1;\n  keep();\n  y = 2;\n```";
  const { dialog, toggle } = await openVersions(code, code.replace("1", "3").replace("2", "4"));
  fireEvent.click(toggle);
  expect(dialog.querySelector("pre")?.textContent).toContain(";\n  keep();\n  y = ");
  expect([...dialog.querySelectorAll("ins")].map(node => node.textContent)).toEqual(["3", "4"]);
});

it("在长回答中保留公共前后文，不拆开 Unicode 码点", async () => {
  const text = "相同".repeat(10000);
  const { dialog, toggle } = await openVersions(`${text}😀${text}`, `${text}😁${text}`);
  fireEvent.click(toggle);
  expect(dialog.querySelector("del")?.textContent).toBe("😀");
  expect(dialog.querySelector("ins")?.textContent).toBe("😁");
  expect(dialog.querySelector("pre")?.textContent).toContain(text);
});

it("区分相同回答和缺失回答，不将提示当作正文", async () => {
  const { dialog, toggle } = await openVersions("相同", "相同", null);
  fireEvent.click(toggle);
  expect(dialog).toHaveTextContent("两个版本内容相同");
  expect(dialog).toHaveTextContent("版本 3 暂无回答");
  expect(dialog.querySelector("ins, del")).toBeNull();
});

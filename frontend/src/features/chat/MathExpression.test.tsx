import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { MarkdownContent } from "./ChatMarkdown";

afterEach(() => cleanup());

it("keeps currency values like $100 and $50-$80 as ordinary text", () => {
  const { container } = render(
    <MarkdownContent>{"门票价格约 $100，旺季在 $50 到 $80 或 $100-$200 之间，总价 $100$。"}</MarkdownContent>
  );
  expect(container.querySelector(".md-math")).toBeNull();
  expect(container.querySelector(".katex")).toBeNull();
  expect(screen.getByText(/门票价格约 \$100/)).toBeVisible();
});

it("lazily renders inline and block LaTeX expressions with KaTeX after streaming", async () => {
  const source = "质能方程 $E = mc^2$。\n\n$$\\sum_{i=1}^n i$$";
  const { container, rerender } = render(<MarkdownContent streaming>{source}</MarkdownContent>);
  expect(container.querySelector(".katex")).toBeNull();
  expect(container.querySelector(".md-math.is-raw")).toBeInTheDocument();

  rerender(<MarkdownContent>{source}</MarkdownContent>);
  await waitFor(() => expect(container.querySelectorAll(".katex")).toHaveLength(2));
  expect(container.querySelector(".md-math-inline .katex")).toBeInTheDocument();
  expect(container.querySelector(".md-math-block .katex")).toBeInTheDocument();
});

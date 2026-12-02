import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ImageGenerationProgress } from "../chat/ImageGenerationProgress";
import { IMAGE_PROGRESS_STYLE_KEY } from "../personalization/imageProgressStyle";
import { PersonalizationSettingsPage } from "./PersonalizationSettingsPage";

describe("PersonalizationSettingsPage", () => {
  beforeEach(() => localStorage.removeItem(IMAGE_PROGRESS_STYLE_KEY));
  afterEach(cleanup);

  it("defaults to ridge + glow and previews every style without status announcements", () => {
    const { container } = render(<PersonalizationSettingsPage />);
    expect(screen.getAllByRole("radio")).toHaveLength(5);
    expect(screen.getByRole("radio", { name: /山脊 \+ 柔光/ })).toBeChecked();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(container.querySelectorAll(".image-generation-progress")).toHaveLength(5);
  });

  it("saves the choice on this device and the chat animation follows it immediately", () => {
    render(<><PersonalizationSettingsPage /><ImageGenerationProgress /></>);
    expect(screen.getByRole("status", { name: "正在生成图片" })).toHaveClass("is-ridge-glow");
    fireEvent.click(screen.getByRole("radio", { name: /扫描网格/ }));
    expect(localStorage.getItem(IMAGE_PROGRESS_STYLE_KEY)).toBe("scan");
    const live = screen.getByRole("status", { name: "正在生成图片" });
    expect(live).toHaveClass("is-scan");
    expect(live.querySelector(".image-generation-scan")).not.toBeNull();
    expect(live.querySelector(".image-generation-glow")).toBeNull();
  });

  it("falls back to the default when the stored value is unknown", () => {
    localStorage.setItem(IMAGE_PROGRESS_STYLE_KEY, "unknown");
    render(<ImageGenerationProgress />);
    expect(screen.getByRole("status", { name: "正在生成图片" })).toHaveClass("is-ridge-glow");
  });
});

// @vitest-environment node
import { describe, expect, it } from "vitest";
import { placeModelMenu, modelMenuWidth } from "./model-menu-position";

const viewport = { left: 0, top: 0, width: 390, height: 844, layoutHeight: 844 };

describe("model menu placement", () => {
  it("aligns to the trigger and opens down when there is space", () => {
    expect(placeModelMenu({ left: 230, right: 300, top: 160, bottom: 204 }, viewport))
      .toEqual({ left: 52, width: 248, top: 210, maxHeight: 280 });
  });

  it("flips above a bottom anchor and never exceeds the available height", () => {
    expect(placeModelMenu({ left: 240, right: 350, top: 776, bottom: 820 }, viewport))
      .toEqual({ left: 102, width: 248, bottom: 74, maxHeight: 280 });
  });

  it("respects the actual narrow, offset visual viewport when the keyboard opens", () => {
    const compact = { left: 12, top: 220, width: 320, height: 260, layoutHeight: 844 };
    const menu = placeModelMenu({ left: 250, right: 302, top: 330, bottom: 374 }, compact);
    expect(menu.left).toBeGreaterThanOrEqual(compact.left + 8);
    expect(menu.left + menu.width).toBeLessThanOrEqual(compact.left + compact.width - 8);
    expect(menu.width).toBe(248);
    const top = menu.top ?? compact.layoutHeight - (menu.bottom ?? 0) - menu.maxHeight;
    expect(top).toBeGreaterThanOrEqual(compact.top + 8);
    expect(top + menu.maxHeight).toBeLessThanOrEqual(compact.top + compact.height - 8);
  });

  it("keeps desktop widths and permits a narrower menu when zoom reduces the visual viewport", () => {
    const anchor = { left: 500, right: 600, top: 160, bottom: 196 };
    expect(placeModelMenu(anchor, { ...viewport, width: 1000 }, 320))
      .toEqual({ left: 280, width: 320, top: 202, maxHeight: 360 });
    const narrow = placeModelMenu({ left: 90, right: 180, top: 90, bottom: 134 }, { ...viewport, width: 192 }, 224);
    expect(narrow.width).toBe(176);
    expect(narrow.left).toBe(8);
  });

  it("uses a compact width for short names and caps long names", () => {
    expect(modelMenuWidth(["gpt-5.5", "claude-x"])).toBe(224);
    expect(modelMenuWidth(["a".repeat(100)])).toBe(320);
    expect(modelMenuWidth(["模型".repeat(30)])).toBe(320);
    expect(modelMenuWidth(["a".repeat(28)])).toBeGreaterThan(224);
    expect(placeModelMenu({ left: 230, right: 300, top: 160, bottom: 204 }, viewport, 224))
      .toEqual({ left: 84, width: 216, top: 210, maxHeight: 280 });
  });
});

it("keeps the nano menu narrow and aligned without changing full-directory sizing", () => {
  const anchor = { left: 230, right: 300, top: 160, bottom: 204 };
  expect(placeModelMenu(anchor, viewport, 204, true)).toEqual({ left: 96, width: 204, top: 210, maxHeight: 280 });
  expect(placeModelMenu(anchor, { ...viewport, width: 180 }, 204, true).width).toBe(164);
});

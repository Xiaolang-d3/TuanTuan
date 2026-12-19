// @vitest-environment node
// @ts-expect-error Node types are intentionally not part of the production frontend.
import { readFileSync } from "node:fs";
// @ts-expect-error Node types are intentionally not part of the production frontend.
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const workingDirectory = (globalThis as typeof globalThis & { process: { cwd(): string } }).process.cwd();
const styles = readFileSync(resolve(workingDirectory, "src/features/home/CreationEntry.css"), "utf8");
const foundations = readFileSync(resolve(workingDirectory, "src/styles/foundations.css"), "utf8");
const scope = ':root[data-theme="light"] .home-page--creation';
const portal = ':root[data-theme="light"] body:has(.home-page--creation .creation-entry-model .model-pill.is-open) > .model-menu';

function declarations(selector: string) {
  const start = styles.indexOf(selector + " {");
  expect(start).toBeGreaterThanOrEqual(0);
  return styles.slice(start + selector.length + 2, styles.indexOf("}", start));
}

function color(stylesheet: string, property: string) {
  const value = stylesheet.match(new RegExp(property + ":\\s*#([0-9a-f]{6})\\b", "i"))?.[1];
  expect(value).toBeDefined();
  return [0, 2, 4].map(index => parseInt(value!.slice(index, index + 2), 16));
}

function mix(foreground: number[], background: number[], opacity: number) {
  return foreground.map((channel, index) => channel * opacity + background[index] * (1 - opacity));
}

function luminance(rgb: number[]) {
  return rgb.map(channel => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }).reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
}

function contrast(foreground: number[], background: number[]) {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe("home light-mode contrast styles", () => {
  it("keeps muted text readable on home and model-menu surfaces", () => {
    const home = declarations(scope);
    const muted = color(home, "--color-text-muted");
    const bg = color(foundations, "--color-bg");
    const surface = color(foundations, "--color-surface");
    const mixed = mix(color(foundations, "--color-text"), bg, 0.03);
    const selected = mix(color(foundations, "--color-brand"), surface, 0.09);
    const menuMuted = color(declarations(portal), "--color-text-muted");

    expect(home).toContain("--home-text-3: var(--color-text-muted)");
    for (const background of [bg, surface, mixed, color(foundations, "--color-surface-subtle"), color(foundations, "--color-surface-emphasis")]) {
      expect(contrast(muted, background)).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(menuMuted, selected)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(color(home, "--home-warn-text"), color(foundations, "--color-warning-soft"))).toBeGreaterThanOrEqual(4.5);
    expect(contrast([255, 255, 255], color(declarations(scope + " .creation-entry-model .model-pill-badge"), "background"))).toBeGreaterThanOrEqual(4.5);
  });

  it("preserves enabled icon contrast and focuses the original glow", () => {
    expect(declarations(scope + " .creation-inspiration-card:not(.is-visual) .creation-inspiration-delete:not(:disabled)")).toContain("opacity: 1");
    expect(declarations(scope + " .creation-entry-model .model-pill:not(:disabled) .model-pill-caret")).toContain("opacity: 1");
    expect(declarations(scope + " .creation-entry-form:focus-within")).toContain("outline: none");
    expect(declarations(scope + " .creation-entry-form:focus-within::before")).toContain("opacity: .85");
    expect(styles).toContain("@media (forced-colors: active)");
    expect(styles).toContain("outline: 2px solid Highlight");
    expect(styles).toContain(".home-draft-file-remove { width: 44px; height: 44px;");
    expect(declarations(scope + " .home-sync-dot:not(.stale)")).toContain("background: var(--color-success)");
  });
});

describe("home inspiration cards", () => {
  it("keeps the filter strip scrollable with edge fades and a transparent desktop track", () => {
    const strip = declarations(".creation-inspiration-filters");
    expect(strip).toContain("overflow-x: auto");
    expect(strip).toContain("mask-image: linear-gradient");
    expect(strip).toContain("scroll-padding-inline: 18px");
    expect(strip).toMatch(/scrollbar-color: [^;]+ transparent;/);
    expect(declarations(".creation-inspiration-filters::-webkit-scrollbar-track")).toContain("background: transparent");
  });

  it("hides only the scrollbar on small screens and touch devices", () => {
    const mobile = styles.match(/@media \(max-width: 759px\), \(any-pointer: coarse\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(mobile).toMatch(/\.creation-inspiration-filters\s*\{[^}]*scrollbar-width: none/);
    expect(mobile).toMatch(/\.creation-inspiration-filters::-webkit-scrollbar\s*\{[^}]*display: none/);
    expect(mobile).not.toMatch(/overflow(-x)?: hidden/);
  });

  it("fits recommendations to the workspace without a horizontal carousel", () => {
    expect(declarations(".creation-inspiration")).toContain("container-type: inline-size");
    expect(declarations(".creation-inspiration-grid.has-covers")).toContain("repeat(3, minmax(0, 1fr))");
    expect(styles).toMatch(/@container \(max-width: 479px\)\s*\{\s*\.creation-inspiration-grid.has-covers\s*\{\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
    expect(styles).not.toMatch(/\.creation-inspiration-grid\.has-covers\s*\{[^}]*overflow-x/);
  });

  it("uses proportional covers and switches to square covers on phones", () => {
    expect(declarations(".creation-inspiration-card.is-visual")).toContain("aspect-ratio: 4 / 3");
    const phone = styles.slice(styles.indexOf("@container (max-width: 479px)"), styles.indexOf("\n.creation-inspiration-icon {"));
    expect(phone).toContain("aspect-ratio: 1");
    expect(styles).toContain("grid-auto-rows: 24cqw");
    expect(styles).toContain(".is-visual:not(:hover, :focus-within)");
  });

  it("lets badges move below the title before it shrinks", () => {
    expect(declarations(".creation-inspiration-card:not(.is-visual) .creation-inspiration-top")).toContain("flex-wrap: wrap");
    expect(declarations("\n.creation-inspiration-top strong")).not.toContain("white-space: nowrap");
  });
});

describe("home composer single-row toolbar", () => {
  it("reserves icon hit areas and lets the model label shrink instead of wrapping tools", () => {
    const toolbar = styles.slice(styles.indexOf("/* Composer toolbar:"));
    expect(toolbar).toMatch(/\.creation-entry-footer\s*\{\s*flex-wrap: nowrap/);
    expect(toolbar).toMatch(/\.creation-entry-tools\s*\{\s*flex: 0 0 auto;\s*flex-wrap: nowrap/);
    expect(toolbar).toMatch(/\.creation-entry-actions\s*\{\s*flex: 1 1 0;\s*min-width: 0;\s*flex-wrap: nowrap/);
    expect(toolbar).toMatch(/\.creation-entry-model\s*\{\s*flex: 0 1 auto;\s*min-width: 0/);
    expect(toolbar).toContain("text-overflow: ellipsis");
    expect(toolbar).toContain("min-width: 44px");
    expect(toolbar).toContain("min-height: 44px");
  });

  it("scrolls only the tool group when search settings leave too little room for send", () => {
    const narrow = styles.slice(styles.indexOf("@container prompt (max-width: 300px)"));
    expect(narrow).toMatch(/\.creation-entry-tools\s*\{[^}]*flex: 0 1 auto;[^}]*overflow-x: auto/);
    expect(narrow).toMatch(/\.creation-entry-actions\s*\{[^}]*flex: none/);
  });

  it("keeps full utility targets even on narrow phones", () => {
    const compact = styles.slice(styles.indexOf("@media (max-width: 430px)"));
    expect(compact).toContain("@media (max-width: 430px)");
    expect(compact).toContain(".creation-entry-tools .creation-file-button");
    expect(compact).toContain(".creation-entry-actions .creation-voice-button");
    expect(compact).toContain("width: var(--touch-target, 44px);");
    expect(compact).toContain("min-width: var(--touch-target, 44px);");
    expect(compact).toContain("min-height: var(--touch-target, 44px);");
    expect(compact).not.toContain(".creation-submit");
    expect(compact).toContain("max-width: 164px;");
  });
});

// @vitest-environment node
// The application tsconfig is browser-only, while Vitest provides these Node APIs at runtime.
// @ts-expect-error Node types are intentionally not part of the production frontend.
import { readFileSync } from "node:fs";
// @ts-expect-error Node types are intentionally not part of the production frontend.
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const workingDirectory = (globalThis as typeof globalThis & { process: { cwd(): string } }).process.cwd();
const tuantuanStyles = ["src/styles/tuantuan.css", "src/features/chat/styles-theme.css"]
  .map((path) => readFileSync(resolve(workingDirectory, path), "utf8")).join("\n");
const settingsStyles = readFileSync(
  resolve(workingDirectory, "src/features/settings/settings-workspace.css"),
  "utf8"
);
const fileLibraryStyles = readFileSync(
  resolve(workingDirectory, "src/features/library/file-library.css"),
  "utf8"
);
const assistantSurfaceStyles = readFileSync(
  resolve(workingDirectory, "src/components/AssistantSurface.css"),
  "utf8"
);

function mediaBlocks(styles: string, query: string): string[] {
  const blocks: string[] = [];
  let cursor = 0;

  while (cursor < styles.length) {
    const start = styles.indexOf(`@media ${query}`, cursor);
    if (start === -1) break;

    const openingBrace = styles.indexOf("{", start);
    let depth = 1;
    let end = openingBrace + 1;
    while (depth > 0 && end < styles.length) {
      if (styles[end] === "{") depth += 1;
      if (styles[end] === "}") depth -= 1;
      end += 1;
    }

    blocks.push(styles.slice(openingBrace + 1, end - 1));
    cursor = end;
  }

  return blocks;
}

describe("responsive application shell styles", () => {
  it("keeps the desktop application top bar unchanged", () => {
    const desktopTopbar = tuantuanStyles.match(/\.app-topbar\s*\{([^}]*)\}/)?.[1];

    expect(desktopTopbar).toContain("position: sticky");
    expect(desktopTopbar).toContain("display: flex");
    expect(desktopTopbar).toContain("height: var(--app-topbar-height)");
  });

  it("keeps titleless application top bars visible on mobile when they expose actions", () => {
    const mobileStyles = mediaBlocks(tuantuanStyles, "(max-width: 820px)").join("\n");
    const mobileTopbarRules = [...mobileStyles.matchAll(/\.app-topbar[^{]*\{([^}]*)\}/g)]
      .map((match) => match[1].trim().replace(/\s+/g, " "));

    expect(mobileTopbarRules.some((rule) => rule.includes("display: none"))).toBe(true);
    expect(mobileStyles).toMatch(/\.app-topbar\.is-titleless:not\(:has\(\.app-topbar-actions\)\)\s*\{\s*display:\s*none/);
    expect(mobileStyles).not.toMatch(/^\s*\.app-topbar\s*\{[^}]*display:\s*none/m);
  });

  it("reserves a top navigation safe area and uses the visual viewport for chat", () => {
    const tabletStyles = mediaBlocks(tuantuanStyles, "(max-width: 820px)").join("\n");
    const phoneStyles = mediaBlocks(tuantuanStyles, "(max-width: 600px)").join("\n");

    expect(tabletStyles).toContain("--mobile-nav-height: 62px");
    expect(phoneStyles).toContain("--mobile-nav-height: 58px");
    expect(tabletStyles).toContain("scroll-padding-top: var(--mobile-nav-height)");
    expect(tabletStyles).toContain("inset: 0 0 auto");
    expect(tabletStyles).toContain("margin-top: 62px");
    expect(phoneStyles).toContain("margin-top: 58px");
    expect(tabletStyles).toContain("calc(var(--chat-visible-height, 100dvh) - 62px)");
    expect(phoneStyles).toContain("calc(var(--chat-visible-height, 100dvh) - 58px)");
    expect(tabletStyles).toContain(":root[data-keyboard-open]");
    expect(tabletStyles).toContain("--chat-visible-height: var(--keyboard-viewport, 100dvh)");
    const assistantTablet = mediaBlocks(assistantSurfaceStyles, "(max-width: 820px), (any-pointer: coarse)").join("\n");
    expect(assistantTablet).toContain(":root[data-keyboard-open] .app-shell.chat-focused .chat-dock.assistant-page { top: var(--keyboard-top, 0px); bottom: auto; height: var(--keyboard-viewport, 100dvh); }");
    expect(assistantTablet).toContain(":root[data-keyboard-open] .assistant-page .chat-workspace .chat-composer { padding-bottom: 12px; }");
  });

  it("uses shared desktop spacing for settings and drops it with the mobile top bar", () => {
    const settingsWorkspace = settingsStyles.match(/\.settings-workspace\s*\{([^}]*)\}/)?.[1];
    const mobileSettings = mediaBlocks(settingsStyles, "(max-width: 820px)").join("\n");

    expect(settingsWorkspace).toContain("padding: var(--space-5) 0 var(--space-10)");
    expect(mobileSettings).toContain(".settings-workspace { padding-top: 0; }");
  });

  it("aligns the file preview with the phone navigation height", () => {
    const phonePreview = mediaBlocks(fileLibraryStyles, "(max-width: 600px)").join("\n");

    expect(phonePreview).toContain("inset: 58px 0 0 auto");
    expect(phonePreview).toContain("height: calc(100dvh - 58px - env(safe-area-inset-bottom))");
  });

  it("aligns the assistant popup with the phone navigation height", () => {
    const phoneAssistant = mediaBlocks(assistantSurfaceStyles, "(max-width: 600px)").join("\n");

    expect(phoneAssistant).toContain("inset: 58px 8px calc(8px + env(safe-area-inset-bottom)) 8px");
  });
});

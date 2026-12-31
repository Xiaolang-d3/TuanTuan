// @vitest-environment node
// @ts-expect-error Node types are intentionally not part of the production frontend.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = (path: string): string => readFileSync(`src/${path}.css`, "utf8");
const chat = css("components/chat-workspace/chat-v4");
const composer = css("components/PromptComposer");
const workspace = css("components/ChatWorkspace");
const creationEntry = css("features/home/CreationEntry");

function rule(sheet: string, selector: string) {
  const start = sheet.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  return sheet.slice(start + selector.length, sheet.indexOf("}", start));
}

describe("mobile composer", () => {
  it("reserves space below multiline input for the controls on both surfaces", () => {
    expect(rule(composer, ".creation-entry-form")).toContain("grid-template-columns: minmax(0, 1fr)");
    expect(rule(composer, ".creation-entry-form textarea")).toContain("var(--composer-viewport-height, 100dvh)");
    expect(rule(composer, ".creation-entry-form textarea")).toContain("min-height: 36px");
    expect(rule(composer, ".creation-entry-form textarea")).toContain("max-height: clamp(36px, calc(var(--composer-viewport-height, 100dvh) * .26), 200px)");
    expect(creationEntry).not.toContain(".creation-entry-form textarea");
    expect(rule(composer, ".creation-prompt-surface .creation-entry-footer button:focus-visible")).toContain("outline: 2px solid");
  });

  it("bounds attachments and expanded editing independently on a short viewport", () => {
    expect(chat).not.toContain(".chat-workspace.is-page:focus-within");
    expect(rule(chat, ":root[data-keyboard-open] .assistant-page .chat-workspace.is-empty :is(.chat-welcome, .chat-welcome-support)")).toContain("display: none");
    expect(rule(chat, ":root[data-keyboard-open] .assistant-page .chat-workspace.is-empty .chat-main > .chat-composer")).toContain("align-self: end");
    expect(rule(workspace, ".assistant-page .chat-workspace.is-empty .chat-welcome-support")).toContain("display: none");
    const attachments = rule(chat, ".chat-workspace .chat-composer .composer-attachments");
    expect(attachments).toContain("var(--composer-viewport-height, 100dvh)");
    expect(attachments).toContain("overflow-y: auto");
    const expanded = rule(chat, '.chat-workspace .chat-composer[data-expanded="true"] .creation-entry-form textarea');
    expect(expanded).toContain("var(--composer-viewport-height, 100dvh)");
    expect(expanded).toContain("min-height: var(--expanded-height)");
    expect(expanded).toContain("max-height: var(--expanded-height)");
  });

  it("keeps send reachable when notices and attachments exceed the available height", () => {
    const panel = rule(chat, ".chat-workspace.is-page.has-history .chat-main > .chat-composer:not(:has(.composer-slash-menu))");
    expect(panel).toContain("max-height: calc(var(--composer-viewport-height, 100dvh) - 56px)");
    expect(panel).toContain("overflow-y: auto");
    const emptyPanel = rule(css("components/ChatWorkspace"), ".assistant-page .chat-workspace.is-empty .chat-main > .chat-composer:not(:has(.composer-slash-menu))");
    expect(emptyPanel).toContain("overflow-y: auto");
    const footer = rule(chat, ".chat-workspace.is-page .creation-entry-footer");
    expect(footer).toContain("position: sticky");
    expect(footer).toContain("bottom: 0");
    expect(footer).toContain("background-color: inherit");
  });

  it("allows controls to wrap without shrinking send in a narrow chat", () => {
    const narrow = chat.slice(chat.indexOf("@container prompt (max-width: 460px)"));
    expect(rule(narrow, ".chat-workspace .creation-entry-footer")).toContain("flex-wrap: wrap");
    expect(rule(narrow, ".chat-workspace .creation-entry-actions")).toContain("max-width: 100%");
    expect(rule(composer, ".creation-prompt-surface :is(.creation-voice-button, .creation-submit)")).toContain("flex: none");
  });
});

describe("conversation reading layout", () => {
  it("aligns the 800px reading column and preserves default paragraph spacing", () => {
    expect(rule(chat, ".assistant-page .chat-workspace.is-page.has-history")).toContain("--chat-column: 800px");
    expect(rule(chat, ".chat-workspace.is-page .chat-thread-content")).toContain("max-width: var(--chat-column)");
    expect(chat).not.toContain(".chat-workspace.is-page .message-markdown > p + p");
  });

  it("keeps suggestions quiet until interaction and preserves touch targets", () => {
    expect(rule(chat, ".chat-workspace .chat-followups .followup-action")).toContain("background: transparent");
    expect(rule(chat, ".chat-workspace .chat-followups .followup-action:is(:hover,:focus-visible,:active)")).toContain("var(--reading-soft");
    expect(chat).toContain(".chat-workspace .chat-followups .followup-action { min-height: 44px; }");
  });

  it("animates outgoing messages without replaying history or changing the scroll area", () => {
    const motion = chat.slice(chat.indexOf("@media (prefers-reduced-motion: no-preference)"));
    expect(rule(motion, '.chat-workspace .chat-thread .message.user[data-message-id^="-"]')).toContain("animation: message-arrival");
    expect(chat).not.toContain(".message.is-latest { animation: message-arrival");
    expect(rule(chat, ".chat-workspace.is-page.has-history .chat-thread-surface::after")).toContain("pointer-events: none");
  });

  it("contains wide content in the existing code and table scroll areas", () => {
    expect(rule(chat, ".chat-workspace.is-page .chat-thread-content")).toContain("grid-template-columns: minmax(0, 1fr)");
    expect(rule(chat, ".chat-workspace .message-markdown :is(.chat-code-scroll, .chat-table-scroll)")).toContain("overscroll-behavior-x: contain");
    expect(rule(css("features/chat/markdown-reader"), "pre.chat-code-scroll")).toContain("overflow: auto");
    expect(rule(css("features/chat/chat-tables"), ".message-markdown .chat-table-scroll")).toContain("overflow-x: auto");
  });

  it("keeps collapsed actions keyboard accessible and exposes them to touch without hover", () => {
    const touch = workspace.slice(workspace.indexOf("@media (max-width: 820px), (hover: none), (any-pointer: coarse)"));
    const actions = rule(touch, ".chat-workspace .chat-thread .message .message-actions");
    expect(actions).toContain("opacity: 1");
    expect(actions).toContain("pointer-events: auto");
    expect(rule(workspace, ".message:is(.is-latest, :hover, :focus-within) .message-actions")).toContain("opacity: 1");
    expect(rule(workspace, ".chat-workspace .message-footer")).toContain("flex-wrap: wrap");
    expect(rule(chat, ".chat-workspace.is-page .chat-thread .message-icon-action:focus-visible")).toContain("outline: 2px solid");
  });
});

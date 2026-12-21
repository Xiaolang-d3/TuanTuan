// @vitest-environment node
import { describe, expect, it } from "vitest";
import { compactModelLabel } from "./model-display";

describe("model display aliases", () => {
  it("makes recognized names compact without dropping variant suffixes", () => {
    expect(compactModelLabel("anthropic/claude-sonnet-4.6")).toBe("Sonnet 4.6");
    expect(compactModelLabel("anthropic/claude-sonnet-4.6-thinking")).toBe("Sonnet 4.6 thinking");
    expect(compactModelLabel("openai/gpt-5.5-mini")).toBe("GPT-5.5 mini");
    expect(compactModelLabel("google/gemini-3.1-pro-preview")).toBe("Gemini 3.1 Pro preview");
    expect(compactModelLabel("deepseek/deepseek-v3.2")).toBe("DeepSeek V3.2");
  });
  it("does not invent aliases for unrecognized versions or drop unknown suffixes", () => {
    expect(compactModelLabel("custom/long-model-name")).toBe("long-model-name");
    expect(compactModelLabel("claude-sonnet-4.6-20260101")).toBe("claude-sonnet-4.6-20260101");
    expect(compactModelLabel("vendor/")).toBe("vendor/");
  });
});

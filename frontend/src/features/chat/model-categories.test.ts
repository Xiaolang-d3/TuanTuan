// @vitest-environment node
import { describe, expect, it } from "vitest";
import { inferredOutputTypes, modelCategories } from "./model-categories";

describe("model output categories", () => {
  it.each(["gen4.5", "gen4_turbo", "klingO3_pro", "ray-2", "ray-flash-2", "MiniMax-H3", "minimax/h3", "MiniMax-Hailuo-2.3", "runway-gen4-turbo", "pika-2.2", "luma-ray-2", "vidu2.0", "pixverse-v5", "fal-ai/kling-video/v2/master/image-to-video"])("recognizes %s without guessing chat", name => {
    expect(inferredOutputTypes(name)).toEqual(["video"]);
    expect(inferredOutputTypes(name, "auto", { video_generation: "unsupported" })).toEqual([]);
  });

  it("keeps unknown aliases unconfirmed and respects multi-output overrides", () => {
    expect(inferredOutputTypes("minimax-private")).toEqual([]);
    expect(inferredOutputTypes("MiniMax-M2")).toEqual(["chat"]);
    expect(inferredOutputTypes("custom", "auto", { chat: "supported", video_generation: "supported" })).toEqual(["chat", "video"]);
  });
  it.each(["gpt-5.5", "qwen3-vl", "gemini-3-pro", "custom-video-understanding"])("keeps %s in conversation even when it can see images or videos", name => {
    expect(modelCategories(name, "auto", { vision: "supported" })).toEqual(["chat"]);
  });

  it.each(["gpt-image-1", "openai/gpt-image-2", "gemini-3.1-flash-image-preview", "grok-imagine-image", "flux.1-dev"])("recognizes image output for %s", name => {
    expect(modelCategories(name, "openai")).toEqual(["image"]);
  });

  it("uses configured output capabilities for custom model aliases", () => {
    expect(modelCategories("private-generator", "auto", { image_generation: "supported" })).toEqual(["image"]);
    expect(modelCategories("private-generator", "images")).toEqual(["image"]);
    expect(modelCategories("private-movie", "auto", { video_generation: "supported" })).toEqual(["video"]);
  });

  it.each(["sora-2", "google/veo-3.1-generate-preview", "grok-imagine-video-1.5", "wan2.2-t2v"])("keeps %s out of both conversation and Images API routing", name => {
    expect(modelCategories(name, "images")).toEqual(["video"]);
  });

  it("retains both uses of a known conversational image generator", () => {
    expect(modelCategories("grok-4.7", "responses")).toEqual(["chat", "image"]);
    expect(modelCategories("grok-4.7", "responses", { image_generation: "unsupported" })).toEqual(["chat"]);
  });
});

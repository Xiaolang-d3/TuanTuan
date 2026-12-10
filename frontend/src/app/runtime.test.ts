import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveApiBase, resolveApiBaseSync } from "./runtime";

describe("runtime apiBase resolution", () => {
  afterEach(() => {
    delete window.__TAURI__;
    vi.restoreAllMocks();
  });

  it("resolves synchronously in web environments", async () => {
    const expected = import.meta.env.DEV ? "/api" : window.location.origin;
    expect(resolveApiBaseSync()).toEqual({ apiBase: expected });
    await expect(resolveApiBase()).resolves.toEqual({ apiBase: expected });
  });

  it("defers to async IPC when Tauri invoke is available and returns desktop config", async () => {
    const invoke = vi.fn().mockResolvedValue({ apiBase: "http://127.0.0.1:48000" });
    window.__TAURI__ = { core: { invoke } };

    expect(resolveApiBaseSync()).toBeNull();
    await expect(resolveApiBase()).resolves.toEqual({ apiBase: "http://127.0.0.1:48000" });
    expect(invoke).toHaveBeenCalledWith("desktop_runtime_config");
  });

  it("returns readable startupError when Tauri invoke rejects", async () => {
    const invoke = vi.fn().mockRejectedValue(new Error("sidecar crashed"));
    window.__TAURI__ = { core: { invoke } };

    await expect(resolveApiBase()).resolves.toEqual({ startupError: "桌面运行时读取失败：sidecar crashed" });
  });
});

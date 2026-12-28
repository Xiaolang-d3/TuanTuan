import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearStudioBlobCache,
  peekCachedStudioBlob,
  putAndRetainStudioBlob,
  releaseStudioBlob,
  retainStudioBlob,
} from "./studioBlobCache";

afterEach(() => {
  clearStudioBlobCache();
  vi.unstubAllGlobals();
});

describe("studioBlobCache", () => {
  it("keeps retained entries alive above 120 items and revokes them once released", () => {
    let seq = 0;
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => `blob:item-${++seq}`),
      revokeObjectURL,
    });

    const scope = "/api:user@example.test";
    const pinned = putAndRetainStudioBlob(scope, "pinned-thumb", new Blob(["0"]));
    expect(retainStudioBlob(scope, "pinned-thumb")?.url).toBe(pinned.url);

    // Keep 121 additional entries retained so pinned stays oldest while cache exceeds 120.
    for (let idx = 1; idx <= 121; idx++) {
      putAndRetainStudioBlob(scope, `thumb-${idx}`, new Blob([String(idx)]));
    }

    expect(peekCachedStudioBlob(scope, "pinned-thumb")?.url).toBe(pinned.url);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    // Releasing first ref leaves refs=1 -> still retained.
    releaseStudioBlob(scope, "pinned-thumb");
    expect(revokeObjectURL).not.toHaveBeenCalled();

    // Releasing final ref drops refs=0 -> oldest idle entry above 120 is revoked immediately.
    releaseStudioBlob(scope, "pinned-thumb");
    expect(revokeObjectURL).toHaveBeenCalledWith(pinned.url);
  });
});

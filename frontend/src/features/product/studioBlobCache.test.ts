import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearStudioBlobCache,
  loadSharedStudioBlob,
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
  it("shares an in-flight download until its last viewer closes", async () => {
    const load = vi.fn((_path: string, _signal?: AbortSignal) => new Promise<Blob>(() => {}));
    const first = new AbortController();
    const second = new AbortController();
    loadSharedStudioBlob("user", "slide", load, first.signal);
    loadSharedStudioBlob("user", "slide", load, second.signal);
    expect(load).toHaveBeenCalledTimes(1);
    first.abort();
    await Promise.resolve();
    expect(load.mock.calls[0][1]?.aborted).toBe(false);
    second.abort();
    await Promise.resolve();
    expect(load.mock.calls[0][1]?.aborted).toBe(true);
  });

  it("reserves capacity for viewing, promotes queued previews and drops cancelled work", async () => {
    const finish = new Map<string, () => void>();
    const load = vi.fn((id: string) => new Promise<Blob>(resolve => finish.set(id, () => resolve(new Blob()))));
    const paths = () => load.mock.calls.map(([id]) => id);
    const thumbs = Array.from({ length: 5 }, (_, i) => loadSharedStudioBlob("s", String(i), load, undefined, "thumbnail"));
    expect(paths()).toEqual(["0", "1", "2", "3"]);
    const cancel = new AbortController();
    const discarded = loadSharedStudioBlob("s", "discard", load, cancel.signal, "thumbnail").catch(error => error.name);
    const waiting = loadSharedStudioBlob("s", "preview", load, undefined, "prefetch");
    expect(loadSharedStudioBlob("s", "preview", load)).toBe(waiting);
    const active = loadSharedStudioBlob("s", "active", load);
    expect(paths()).toEqual(["0", "1", "2", "3", "preview", "active"]);
    cancel.abort();
    expect(await discarded).toBe("AbortError");
    for (const id of ["preview", "active", "0"]) finish.get(id)!();
    await Promise.all([waiting, active, thumbs[0]]);
    expect(paths().slice(6)).toEqual(["4"]);
    for (const id of ["1", "2", "3", "4"]) finish.get(id)!();
    await Promise.all(thumbs);
  });

  it("evicts idle large blobs before reaching the entry limit", () => {
    vi.stubGlobal("URL", { createObjectURL: () => "blob:big", revokeObjectURL: vi.fn() });
    const file = new Blob();
    Object.defineProperty(file, "size", { value: 40 * 1024 * 1024 });
    putAndRetainStudioBlob("scope", "big1", file);
    releaseStudioBlob("scope", "big1");
    putAndRetainStudioBlob("scope", "big2", file);
    expect(peekCachedStudioBlob("scope", "big1")).toBeNull();
    expect(peekCachedStudioBlob("scope", "big2")).not.toBeNull();
  });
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

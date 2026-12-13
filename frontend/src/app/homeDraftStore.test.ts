import { afterEach, describe, expect, it, vi } from "vitest";
import { createHomeDraftStore, type CreationForm } from "./homeDraftStore";

const initial: CreationForm = { scope: "a", draft: "", webSearch: false, modelProfileId: null, skillId: null };
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("isolated home draft store", () => {
  it("publishes each edit immediately but debounces persistence and keeps the preference snapshot stable", () => {
    vi.useFakeTimers();
    const persist = vi.fn((_form: CreationForm) => true);
    const store = createHomeDraftStore(initial, persist);
    const preferences = store.getPreferences();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    for (let i = 1; i <= 100; i++) {
      store.setDraft("字".repeat(i));
      expect(store.getDraft()).toHaveLength(i);
      vi.advanceTimersByTime(10);
    }
    expect(store.getPreferences()).toBe(preferences);
    expect(listener).toHaveBeenCalledTimes(100);
    expect(persist).not.toHaveBeenCalled();
    vi.advanceTimersByTime(250);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenLastCalledWith({ ...initial, draft: "字".repeat(100) });
    unsubscribe();
    store.flush();
  });

  it("bounds continuous editing by a maximum save interval", () => {
    vi.useFakeTimers();
    const persist = vi.fn((_form: CreationForm) => true);
    const store = createHomeDraftStore(initial, persist);
    for (let i = 1; i <= 20; i++) {
      store.setDraft(String(i));
      vi.advanceTimersByTime(100);
    }
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist.mock.calls[0][0]).toMatchObject({ draft: "15" });
    vi.advanceTimersByTime(250);
    expect(persist).toHaveBeenCalledTimes(2);
    expect(store.getDraft()).toBe("20");
  });

  it("flushes the latest draft with preference changes and clears sent drafts immediately", () => {
    vi.useFakeTimers();
    const persist = vi.fn((_form: CreationForm) => true);
    const store = createHomeDraftStore(initial, persist);
    const preferences = store.getPreferences();
    store.setDraft("最新草稿");
    store.update(form => ({ ...form, modelProfileId: "model-2" }));
    expect(store.getPreferences()).not.toBe(preferences);
    expect(persist).toHaveBeenLastCalledWith({ ...initial, draft: "最新草稿", modelProfileId: "model-2" });
    store.setDraft("");
    expect(persist).toHaveBeenLastCalledWith({ ...initial, modelProfileId: "model-2" });
    vi.runAllTimers();
    expect(persist).toHaveBeenCalledTimes(2);
  });

  it("flushes on pagehide, hidden visibility and detach, without cross-account writes", () => {
    vi.useFakeTimers();
    const persist = vi.fn((_form: CreationForm) => true);
    const a = createHomeDraftStore(initial, persist);
    const b = createHomeDraftStore({ ...initial, scope: "b" }, persist);
    const detach = a.attach();
    a.setDraft("A1");
    window.dispatchEvent(new Event("pagehide"));
    expect(persist).toHaveBeenLastCalledWith({ ...initial, draft: "A1" });
    a.setDraft("A2");
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(persist).toHaveBeenLastCalledWith({ ...initial, draft: "A2" });
    a.setDraft("A3");
    detach();
    expect(persist).toHaveBeenLastCalledWith({ ...initial, draft: "A3" });
    expect(b.getDraft()).toBe("");
    b.setDraft("B");
    b.flush();
    expect(persist).toHaveBeenLastCalledWith({ ...initial, scope: "b", draft: "B" });
    expect(a.getDraft()).toBe("A3");
  });

  it("keeps in-memory edits when storage fails and retries at the next flush", () => {
    vi.useFakeTimers();
    const persist = vi.fn((_form: CreationForm) => true).mockReturnValueOnce(false);
    const store = createHomeDraftStore(initial, persist);
    store.setDraft("保留内容");
    store.flush();
    expect(store.getDraft()).toBe("保留内容");
    store.flush();
    expect(persist).toHaveBeenCalledTimes(2);
    expect(persist).toHaveBeenLastCalledWith({ ...initial, draft: "保留内容" });
  });
});

import type { WebSearchOptions } from "../features/chat/types";

export type CreationForm = {
  scope: string;
  draft: string;
  webSearch: boolean;
  webSearchOptions?: WebSearchOptions;
  modelProfileId: string | null;
  skillId: string | null;
};

type Preferences = Omit<CreationForm, "draft">;
const SAVE_DELAY = 250;
const SAVE_MAX_WAIT = 1500;

function preferencesOf({ scope, webSearch, webSearchOptions, modelProfileId, skillId }: CreationForm): Preferences {
  return { scope, webSearch, webSearchOptions, modelProfileId, skillId };
}

/** Per-account in-memory draft; only preferences invalidate the app shell. */
export function createHomeDraftStore(initial: CreationForm, persist: (form: CreationForm) => boolean) {
  let form = { ...initial };
  let preferences = preferencesOf(form);
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();

  function flush() {
    clearTimeout(timer);
    clearTimeout(deadline);
    timer = deadline = undefined;
    if (dirty) dirty = !persist(form);
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(flush, SAVE_DELAY);
    // Long typing bursts cannot postpone persistence indefinitely.
    deadline ??= setTimeout(flush, SAVE_MAX_WAIT);
  }

  function update(reducer: (current: CreationForm) => CreationForm) {
    const next = reducer(form);
    if (next.scope !== initial.scope) return;
    const preferencesChanged = next.webSearch !== form.webSearch || next.webSearchOptions !== form.webSearchOptions || next.modelProfileId !== form.modelProfileId || next.skillId !== form.skillId;
    if (!preferencesChanged && next.draft === form.draft) return;
    form = { ...next };
    if (preferencesChanged) preferences = preferencesOf(form);
    dirty = true;
    // Preference changes and successful-send clears are durable immediately.
    if (preferencesChanged || !form.draft) flush();
    else schedule();
    for (const listener of [...listeners]) listener();
  }

  function attach() {
    const onVisibility = () => { if (document.visibilityState === "hidden") flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
      flush();
    };
  }

  return {
    getSnapshot: () => form,
    getDraft: () => form.draft,
    getPreferences: () => preferences,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update,
    setDraft: (draft: string) => update(current => ({ ...current, draft })),
    flush,
    attach,
  };
}

export type HomeDraftStore = ReturnType<typeof createHomeDraftStore>;

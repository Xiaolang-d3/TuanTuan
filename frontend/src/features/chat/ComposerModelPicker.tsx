import { Check, ChevronLeft, ChevronRight, ChevronUp, RefreshCw, Search, Settings2, TriangleAlert, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { ChatWorkspaceProps, ServiceModelCatalog } from "./types";
import { ComposerModelParameters, type ComposerModelSettings } from "./ComposerModelParameters";
import { modelCategories, type ModelCategory } from "./model-categories";
import { placeModelMenu, modelMenuWidth } from "./model-menu-position";
import { quickModelKeys, recentModelKey, type RecentModel } from "./recent-models";
import { compactModelLabel } from "./model-display";

type ModelProfileOption = { id: string; model_name: string; connection_name: string; connection_id?: string; capabilities?: Record<string, unknown> | null };
type ModelOption = { id?: string; model_name: string; categories: ModelCategory[]; savedOnly: boolean };

type Props = {
  configured: boolean;
  currentModelName?: string;
  defaultModelName?: string;
  profiles: ModelProfileOption[];
  serviceModels?: ChatWorkspaceProps["serviceModels"];
  additionalServiceModels?: ChatWorkspaceProps["additionalServiceModels"];
  onDiscover?: (refresh?: boolean, connectionId?: string) => Promise<void>;
  onServiceChange?: ChatWorkspaceProps["onServiceModelChange"];
  selectedProfileId: string | null;
  profileDisabled: boolean;
  serviceUnavailable: boolean;
  busy: boolean;
  canSelect: boolean;
  onChange: (profileId: string | null) => void | Promise<void>;
  onOpenSettings?: () => void;
  modelSettings?: ComposerModelSettings;
  recentModels?: readonly RecentModel[];
};

const SEARCH_THRESHOLD = 8;
const PAGE_SIZE = 60;

/** 输入框工具栏里的模型切换：按可视视口定位的浮层。 */
export function ComposerModelPicker(props: Props) {
  const currentProfile = props.profiles.find(profile => profile.id === props.selectedProfileId);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(PAGE_SIZE);
  const restoreSelectionFocus = useRef(false);
  const keyboardOpened = useRef(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsPanelId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({});
  const discoverRef = useRef(props.onDiscover);
  discoverRef.current = props.onDiscover;
  const services = useMemo(() => props.serviceModels ? [props.serviceModels, ...(props.additionalServiceModels ?? []).filter(service => service.connection_id !== props.serviceModels?.connection_id)] : props.additionalServiceModels ?? [], [props.serviceModels, props.additionalServiceModels]);
  const serviceSignature = JSON.stringify(services.map(service => [service.connection_id, service.revision]));

  const groups = useMemo(() => {
    // Cache the directory across menu open/close; search changes do not rebuild it.
    // Index per connection; the same model ID on two providers is not interchangeable.
    const profilesByConnection = new Map<string, Map<string, ModelProfileOption>>();
    for (const profile of props.profiles) {
      if (!profile.connection_id) continue;
      let byName = profilesByConnection.get(profile.connection_id);
      if (!byName) profilesByConnection.set(profile.connection_id, byName = new Map());
      if (!byName.has(profile.model_name) || profile.id === props.selectedProfileId) byName.set(profile.model_name, profile);
    }
    return services.map(service => {
      const returned = new Set(service.models);
      const entries = new Map((service.entries ?? []).map(entry => [entry.id, entry]));
      const models = Array.from(new Set([...returned, ...(service.savedOnly ?? [])])).map((name): ModelOption => {
        const profile = profilesByConnection.get(service.connection_id)?.get(name);
        const entry = entries.get(name);
        const overridden = ["chat", "image_generation", "video_generation"].some(key => ["supported", "unsupported"].includes(String(profile?.capabilities?.[key])));
        return { id: profile?.id, model_name: name, savedOnly: !returned.has(name), categories: entry?.output_types.length && !overridden ? entry.output_types : modelCategories(name, service.model_protocol, profile?.capabilities) };
      }).filter(model => model.categories.includes("chat"));
      return { service, models };
    }).filter(group => group.models.length || group.service.busy || group.service.error || group.service.source === "cache" || (!group.service.source && !group.service.models.length && group.service.savedOnly !== undefined));
  }, [services, props.profiles, props.selectedProfileId]);
  // Keep width independent of the search filter and the expanded settings state.
  const fullPreferredWidth = useMemo(() => modelMenuWidth(groups.flatMap(({ service, models }) => [service.connection_name, ...models.map(model => model.model_name)])), [groups]);
  const modelCount = groups.reduce((count, group) => count + group.models.length, 0);
  const rows = useMemo(() => groups.flatMap(({ service, models }, groupIndex) => models.map((model, modelIndex) => ({
    model, service, groupIndex, modelIndex,
    key: recentModelKey({ connectionId: service.connection_id, modelName: model.model_name }),
  }))), [groups]);
  const selectedRow = useMemo(() => rows.find(({ model, service }) => Boolean(model.id && props.selectedProfileId === model.id) || (!props.selectedProfileId && props.currentModelName === model.model_name && props.serviceModels?.connection_id === service.connection_id)), [rows, props.selectedProfileId, props.currentModelName, props.serviceModels?.connection_id]);
  const rowByKey = useMemo(() => new Map(rows.map(row => [row.key, row])), [rows]);
  const quickRows = useMemo(() => {
    if (modelCount <= 3 || props.profileDisabled || props.serviceUnavailable || groups.some(group => group.service.error)) return [];
    const current = selectedRow ? { connectionId: selectedRow.service.connection_id, modelName: selectedRow.model.model_name } : undefined;
    return quickModelKeys(current, props.recentModels ?? [], new Set(rowByKey.keys())).filter(key => key !== selectedRow?.key).map(key => rowByKey.get(key)!);
  }, [modelCount, props.profileDisabled, props.serviceUnavailable, groups, selectedRow, props.recentModels, rowByKey]);
  const quick = quickRows.length > 0 && !showAll;
  const quickEffort = quick && settingsOpen && Boolean(props.modelSettings);
  const compactCatalog = !quick && modelCount > 0 && modelCount <= 3 && !props.profileDisabled && !props.serviceUnavailable && !groups.some(group => group.service.error);
  const nano = quick || compactCatalog;
  const preferredWidth = nano ? 204 : fullPreferredWidth;
  const showSearch = !quick && (modelCount >= SEARCH_THRESHOLD || quickRows.length > 0 || query.length > 0);
  // Identical display aliases must still be distinguishable across services and variants.
  const aliases = useMemo(() => {
    const names = new Map<string, Set<string>>();
    const count = new Map<string, number>();
    for (const { model, service } of rows) {
      const label = compactModelLabel(model.model_name);
      const key = JSON.stringify([service.connection_id, label]);
      let set = names.get(key);
      if (!set) names.set(key, set = new Set());
      set.add(model.model_name);
      count.set(label, (count.get(label) ?? 0) + 1);
    }
    return { names, count };
  }, [rows]);
  const terms = useMemo(() => query.trim().toLowerCase().split(/\s+/).filter(Boolean), [query]);
  const matchingGroups = useMemo(() => terms.length ? groups.map(group => ({ ...group, models: group.models.filter(model => terms.every(term => `${model.model_name} ${compactModelLabel(model.model_name)} ${group.service.connection_name}`.toLowerCase().includes(term))) })).filter(group => group.models.length || group.service.busy || group.service.error) : groups, [groups, terms]);
  const matchCount = matchingGroups.reduce((count, group) => count + group.models.length, 0);
  // Search covers the entire directory; only DOM rendering is incrementally bounded.
  const visibleGroups = useMemo(() => {
    let left = visibleLimit;
    return matchingGroups.map(group => {
      const models = group.models.slice(0, Math.max(0, left));
      left -= models.length;
      // Keep a distant current option reachable even in the first rendering batch.
      if (selectedRow?.service.connection_id === group.service.connection_id && group.models.includes(selectedRow.model) && !models.includes(selectedRow.model)) models.push(selectedRow.model);
      return { ...group, models };
    }).filter(group => group.models.length || group.service.busy || group.service.error);
  }, [matchingGroups, visibleLimit, selectedRow]);
  const hasMatches = matchCount > 0;

  useEffect(() => {
    if (props.busy || !restoreSelectionFocus.current) return;
    restoreSelectionFocus.current = false;
    // Do not steal focus if the user continued editing while the request was pending.
    if (document.activeElement === document.body) rootRef.current?.querySelector<HTMLElement>(".model-pill")?.focus({ preventScroll: true });
  }, [props.busy]);

  useEffect(() => {
    if (!open) return;
    void discoverRef.current?.();
  }, [open, serviceSignature]);

  useLayoutEffect(() => {
    if (!open) return;
    let frame = 0;
    const viewport = window.visualViewport;
    const place = () => {
      const rect = rootRef.current?.getBoundingClientRect();
      if (!rect) return;
      const next = placeModelMenu(rect, {
        left: viewport?.offsetLeft ?? 0, top: viewport?.offsetTop ?? 0,
        width: viewport?.width ?? window.innerWidth, height: viewport?.height ?? window.innerHeight,
        layoutHeight: window.innerHeight,
      }, preferredWidth, nano);
      setMenuStyle(previous => previous.left === next.left && previous.width === next.width && previous.top === next.top && previous.bottom === next.bottom && previous.maxHeight === next.maxHeight ? previous : next);
    };
    const schedule = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => { frame = 0; place(); });
    };
    const onScroll = (event: Event) => {
      // Scrolling the model list does not move its anchor.
      if (event.target instanceof Node && listRef.current?.contains(event.target)) return;
      schedule();
    };
    place();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
    if (rootRef.current) observer?.observe(rootRef.current);
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", onScroll, true);
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    return () => {
      window.cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", onScroll, true);
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
    };
  }, [open, preferredWidth, nano]);

  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => { const target = event.target as Node; if (!rootRef.current?.contains(target) && !listRef.current?.contains(target)) setOpen(false); };
    const escapeFromTrigger = (event: globalThis.KeyboardEvent) => {
      // Saving settings may disable the focused control and return focus to body.
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      const target = event.target as Node | null;
      if (target !== document.body && target !== document.documentElement && !rootRef.current?.contains(target)) return;
      event.preventDefault();
      setOpen(false);
      rootRef.current?.querySelector<HTMLElement>(".model-pill")?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", escapeFromTrigger);
    const target = listRef.current?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]:not(:disabled):not([aria-disabled="true"])') ?? listRef.current?.querySelector<HTMLElement>('[role="option"]:not(:disabled):not([aria-disabled="true"])') ?? listRef.current?.querySelector<HTMLElement>("button:not(:disabled)") ?? listRef.current;
    // Pointer opening keeps the focus indicator off the first option. Keyboard opening enters the list.
    if (keyboardOpened.current) target?.focus({ preventScroll: true });
    // Reveal a distant selected option without scrolling the page or moving the anchor.
    const scroll = listRef.current?.querySelector<HTMLElement>(".model-menu-scroll");
    if (keyboardOpened.current && scroll && target && scroll.contains(target)) {
      const viewport = scroll.getBoundingClientRect();
      const item = target.getBoundingClientRect();
      if (item.top < viewport.top) scroll.scrollTop += item.top - viewport.top;
      else if (item.bottom > viewport.bottom) scroll.scrollTop += item.bottom - viewport.bottom;
    }
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", escapeFromTrigger);
    };
  }, [open]);

  if (!props.configured) {
    return (
      <button type="button" className="model-pill model-pill--setup" onClick={props.onOpenSettings} title="还没有可用的模型，先去设置添加模型连接">
        <Settings2 size={15} />
        <span className="model-pill-name">未配置模型，去设置</span>
      </button>
    );
  }

  const label = props.currentModelName || props.defaultModelName || "默认模型";
  const compactLabel = compactModelLabel(label);
  const currentServiceName = currentProfile?.connection_name || (!props.selectedProfileId ? props.serviceModels?.connection_name : undefined);
  const warning = props.profileDisabled ? "已停用" : props.serviceUnavailable ? "服务不可用" : "";
  const disabled = props.busy || !props.canSelect;

  const refreshButton = props.onDiscover ? <button type="button" className="model-menu-refresh" aria-label="刷新模型列表" title="刷新模型列表" disabled={disabled || services.some(service => service.busy)} onClick={() => void props.onDiscover?.(true)}><RefreshCw size={13} aria-hidden="true" /></button> : null;
  const choose = (profileId: string) => {
    setOpen(false);
    rootRef.current?.querySelector<HTMLElement>(".model-pill")?.focus({ preventScroll: true });
    if (profileId !== props.selectedProfileId) { restoreSelectionFocus.current = true; void props.onChange(profileId); }
  };
  const chooseService = (modelName: string, connectionId: string) => {
    setOpen(false);
    rootRef.current?.querySelector<HTMLElement>(".model-pill")?.focus({ preventScroll: true });
    restoreSelectionFocus.current = true;
    void props.onServiceChange?.(modelName, connectionId);
  };
  const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setOpen(false); rootRef.current?.querySelector<HTMLElement>(".model-pill")?.focus({ preventScroll: true }); return; }
    const target = event.target as HTMLElement;
    const fromSearch = target.matches(".model-menu-search input");
    if (!fromSearch && !target.matches('[role="option"]')) return;
    const items = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[role="option"]:not(:disabled):not([aria-disabled="true"])') ?? []);
    if (!items.length) return;
    if (fromSearch && event.key === "Enter" && items.length === 1) { event.preventDefault(); event.stopPropagation(); items[0].click(); return; }
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown") { event.preventDefault(); items[fromSearch ? 0 : (index + 1) % items.length]?.focus(); }
    else if (event.key === "ArrowUp") { event.preventDefault(); items[fromSearch ? items.length - 1 : (index - 1 + items.length) % items.length]?.focus(); }
    else if (!fromSearch && event.key === "Home") { event.preventDefault(); items[0]?.focus(); }
    else if (!fromSearch && event.key === "End") { event.preventDefault(); items.at(-1)?.focus(); }
  };
  const option = (model: ModelOption, service: ServiceModelCatalog, groupIndex: number, modelIndex: number, compact = false) => {
    const { id, model_name: name, savedOnly } = model;
    const noteId = `${listId}-note-${groupIndex}-${modelIndex}`;
    const selected = Boolean(id && props.selectedProfileId === id) || (!props.selectedProfileId && props.currentModelName === name && props.serviceModels?.connection_id === service.connection_id);
    const missingCurrent = selected && savedOnly && Boolean(service.source || service.models.length);
    const shortName = compact || compactCatalog ? compactModelLabel(name) : name;
    const sameServiceAliases = aliases.names.get(JSON.stringify([service.connection_id, shortName]));
    const displayName = (compact || compactCatalog) && (sameServiceAliases?.size ?? 0) <= 1 ? shortName : name;
    const provider = compact && (aliases.count.get(shortName) ?? 0) > 1 ? service.connection_name : "";
    const notes = [provider, savedOnly ? "已保存" : "", missingCurrent ? "当前选择服务未返回" : ""].filter(Boolean).join(" · ");
    return (
      <button key={recentModelKey({ connectionId: service.connection_id, modelName: name })} type="button" role="option" aria-label={compact && groups.length > 1 ? `${name}，${service.connection_name}` : name} aria-describedby={notes ? noteId : undefined} aria-selected={selected} disabled={disabled} className={`model-option${selected ? " is-selected" : ""}`} onClick={() => id === undefined ? chooseService(name, service.connection_id) : choose(id)} title={name}>
        <span className="model-option-copy">
          <span className="model-option-name">{displayName}</span>
          {notes ? <small className="model-option-note" id={noteId}>{notes}</small> : null}
        </span>
        {selected ? <Check size={15} className="model-option-check" aria-hidden="true" /> : null}
      </button>
    );
  };

  const effortLabels = { low: "轻度", medium: "标准", high: "深度" } as const;
  const effort = props.modelSettings?.profile.reasoning_effort;
  const effortLabel = effort === "low" || effort === "medium" || effort === "high" ? effortLabels[effort] : "自动";

  const focusAfterView = (selector: string) => {
    requestAnimationFrame(() => {
      const panel = listRef.current;
      if (!panel) return;
      (panel.querySelector<HTMLElement>(selector) ?? panel).focus({ preventScroll: true });
    });
  };
  const returnQuick = () => {
    setShowAll(false); setSettingsOpen(false); setQuery(""); setVisibleLimit(PAGE_SIZE);
    focusAfterView('[role="option"]');
  };
  const openAll = () => {
    setShowAll(true); setSettingsOpen(false); setQuery(""); setVisibleLimit(PAGE_SIZE);
    focusAfterView('[role="option"][aria-selected="true"]');
  };
  const settingsPanel = settingsOpen && props.modelSettings ? <div id={settingsPanelId} className="model-menu-settings-content">
    <ComposerModelParameters key={props.modelSettings.profile.id} settings={props.modelSettings} disabled={disabled} inlineChoices onSaved={() => {
      const panel = listRef.current;
      if (!panel) return;
      const active = document.activeElement;
      const restore = active === document.body || panel.querySelector(".model-menu-settings-content")?.contains(active);
      setSettingsOpen(false);
      if (restore) focusAfterView(".model-menu-settings-toggle");
    }} />
  </div> : null;

  return (
    <div className="model-picker" ref={rootRef}>
      {open ? createPortal(
        <div className={`model-menu${nano ? " model-menu--nano" : ""}${quickEffort ? " model-menu--effort" : ""}`} id={listId} role="dialog" aria-label="模型与参数" tabIndex={-1} ref={listRef} onKeyDown={onListKey} style={menuStyle}>
          {quickEffort ? <>
            <button type="button" className="model-menu-nano-back" aria-label="返回常用模型" onClick={returnQuick}><ChevronLeft size={14} aria-hidden="true" />思考程度</button>
            {settingsPanel}
          </> : <>
          {showSearch ? <div className="model-menu-search-row">{quickRows.length ? <button type="button" className="model-menu-refresh" aria-label="返回常用模型" title="返回常用模型" onClick={returnQuick}><ChevronLeft size={16} aria-hidden="true" /></button> : null}<div className="model-menu-search">
            <Search size={16} aria-hidden="true" />
            <input aria-label="搜索模型" placeholder="搜索模型" value={query} onChange={event => { setQuery(event.target.value); setVisibleLimit(PAGE_SIZE); }} autoComplete="off" />
            {query ? <button type="button" aria-label="清除搜索" title="清除搜索" onClick={() => { setQuery(""); setVisibleLimit(PAGE_SIZE); listRef.current?.querySelector<HTMLInputElement>(".model-menu-search input")?.focus({ preventScroll: true }); }}><X size={14} aria-hidden="true" /></button> : null}
          </div>{refreshButton}</div> : null}
          <div className="model-menu-results">
          <div className="model-menu-scroll" role="listbox" aria-label="选择模型">
            {warning ? (
              <p className="model-menu-alert">
                <TriangleAlert size={14} aria-hidden="true" />
                {props.profileDisabled ? "当前模型已停用，请换一个模型" : "当前模型服务不可用，可以换一个模型或检查设置"}
              </p>
            ) : null}
            {quick ? quickRows.map(({ model, service, groupIndex, modelIndex }) => option(model, service, groupIndex, modelIndex, true)) : visibleGroups.map(({ service, models }, groupIndex) => <div key={service.connection_id} className="model-menu-group" role="group" aria-label={service.connection_name}>
              {groups.length > 1 ? <p className="model-menu-group-title">{service.connection_name}</p> : null}
              {service.busy ? <p className={service.models.length || service.savedOnly?.length ? "sr-only" : "model-menu-status"} role="status">{service.models.length || service.savedOnly?.length ? "正在更新模型列表…" : "正在读取服务模型…"}</p> : null}
              {service.error ? <p className="model-menu-status model-menu-error" role="alert">{service.models.length ? "更新失败，显示上次读取的模型。" : service.savedOnly?.length ? "读取失败，显示已保存模型。" : "读取失败。"} {service.error} {props.onDiscover ? <button type="button" disabled={service.busy || disabled} onClick={() => void props.onDiscover?.(true, service.connection_id)}>重试</button> : null}</p> : null}
              {models.map((model, modelIndex) => option(model, service, groupIndex, modelIndex))}
            </div>)}
            {terms.length && !hasMatches ? <p className="model-menu-empty">没有匹配的模型</p> : !terms.length && groups.every(({ service, models }) => !models.length && !service.busy && !service.error) ? <p className="model-menu-status">服务尚未返回可选模型，可刷新列表</p> : null}
          </div>
          {!quick && matchCount > visibleLimit ? <button type="button" className="model-menu-more" onClick={() => { setVisibleLimit(limit => limit + PAGE_SIZE); requestAnimationFrame(() => { if (!listRef.current?.querySelector(".model-menu-more:not(.model-menu-all)") && document.activeElement === document.body) listRef.current?.querySelectorAll<HTMLElement>('[role="option"]').item(visibleLimit - 1)?.focus(); }); }}>显示更多模型 <span>{Math.min(visibleLimit, matchCount)} / {matchCount}</span></button> : null}
          </div>
          {quick && services.some(service => service.busy) ? <span role="status" className="sr-only">正在更新模型列表…</span> : null}
          {quick ? <div className="model-menu-nano-footer">
            <button type="button" className="model-menu-more model-menu-all" onClick={openAll}><span>全部模型</span><ChevronRight size={13} aria-hidden="true" /></button>
            {props.modelSettings ? <button type="button" className="model-menu-settings-toggle" aria-label="思考设置" aria-expanded={false} onClick={() => { setSettingsOpen(true); focusAfterView(".model-menu-nano-back"); }}><Settings2 size={14} aria-hidden="true" /><span>{effortLabel === "自动" ? "思考" : effortLabel}</span></button> : null}
          </div> : props.modelSettings || (!showSearch && refreshButton) ? <div className="model-menu-settings">
            <div className="model-menu-footer-row">
            {props.modelSettings ? <button type="button" className="model-menu-settings-toggle" aria-label="思考设置" aria-expanded={settingsOpen} aria-controls={settingsOpen ? settingsPanelId : undefined} onClick={() => setSettingsOpen(value => !value)}>
              <Settings2 size={16} aria-hidden="true" />
              <span>思考程度</span>
              <span className="model-menu-settings-value">{effortLabel}</span>
              <ChevronUp size={14} className="model-menu-settings-caret" aria-hidden="true" />
            </button> : null}
            {!showSearch ? refreshButton : null}
            </div>
            {settingsPanel}
          </div> : null}
          </>}

        </div>,
        document.body
      ) : null}
      <button
        type="button"
        className={`model-pill${warning ? " model-pill--warning" : ""}${open ? " is-open" : ""}`}
        aria-label={`切换模型，当前 ${label}${currentServiceName ? `，服务 ${currentServiceName}` : ""}${warning ? `（${warning}）` : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        disabled={disabled}
        title={`当前模型：${label}${currentServiceName ? `；当前服务：${currentServiceName}` : ""}${warning ? `；${warning}` : ""}${!props.canSelect ? "；开始对话后可切换模型" : ""}`}
        onKeyDown={event => { if (open && (event.key === "ArrowDown" || event.key === "ArrowUp")) { event.preventDefault(); const options = listRef.current?.querySelectorAll<HTMLElement>('[role="option"]:not(:disabled)'); (event.key === "ArrowUp" ? options?.item(options.length - 1) : options?.item(0))?.focus({ preventScroll: true }); } }}
        onClick={event => { if (!open) { keyboardOpened.current = event.detail === 0; setQuery(""); setShowAll(false); setVisibleLimit(PAGE_SIZE); setSettingsOpen(false); restoreSelectionFocus.current = false; } setOpen(!open); }}
      >
        <span className="model-pill-name">{compactLabel === label ? label : <>
          <span className="model-pill-name-full">{label}</span>
          <span className="model-pill-name-compact" aria-hidden="true">{compactLabel}</span>
        </>}</span>
        {warning ? <span className="model-pill-badge" role="status">{warning}</span> : null}
        {props.busy ? <small className="model-pill-busy" role="status">保存中…</small> : <ChevronUp size={14} aria-hidden="true" className="model-pill-caret" />}
      </button>
    </div>
  );
}

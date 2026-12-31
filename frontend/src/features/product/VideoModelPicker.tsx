import { useRef, useState, type RefObject } from "react";
import { Check, ChevronDown, Layers, Settings2 } from "lucide-react";
import { Popover, PopoverContent } from "../../components/ui/Popover";
import { modelOptionLabel, type VideoModelOption } from "./videoStudioApi";
import "./VideoModelPicker.css";

type Props = {
  models: VideoModelOption[];
  value: string;
  portal: RefObject<HTMLDivElement | null>;
  onSelect: (id: string) => void;
  onSettings?: () => void;
};

function modelRows(models: VideoModelOption[]) {
  const groups = new Map<string, string[]>();
  const key = (model: VideoModelOption) => model.name.trim().toLowerCase();
  for (const model of models) {
    const name = key(model);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(model.id);
  }
  // 按档案 ID 排序编号，搜索时不重排，也不向用户暴露内部标识。
  for (const ids of groups.values()) ids.sort();
  return models.map(model => {
    const ids = groups.get(key(model))!;
    const suffix = ids.length > 1 ? `配置 ${ids.indexOf(model.id) + 1}` : "";
    const shortName = modelOptionLabel(model);
    const label = [shortName, suffix].filter(Boolean).join(" · ");
    const durations = model.durations;
    const continuous = durations.length > 5 && durations.every((sec, i) => sec === durations[0] + i);
    const specs = [
      model.resolutions.join("/"),
      continuous ? `${durations[0]}–${durations.at(-1)}s` : durations.length ? `${durations.join("/")}s` : "",
      model.nativeAudio ? "自带声音" : model.supportsAudio ? "可选声音" : "无声",
      model.supportsReferenceVideo && "参考视频",
      model.supportsEndFrame && "首尾帧",
      model.supportsOmni && "混合参考",
    ].filter(Boolean).join(" · ");
    const detail = model.unavailableReason || specs || model.summary;
    // 按钮和列表都用展示名；有展示名时在说明里保留接口型号名，便于核对实际调用的模型。
    const apiName = shortName === model.name ? "" : model.name;
    return { model, label, shortName, suffix, detail, apiName, search: `${label} ${model.name} ${model.serviceName} ${detail}`.toLowerCase() };
  });
}

/** 在当前视频模式的可用档案中单选，确认时通过 onSelect 返回原始档案 ID。 */
export function VideoModelPicker({ models, value, portal, onSelect, onSettings }: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState("");
  const initial = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const rows = modelRows(models);
  const selected = rows.find(row => row.model.id === value);
  const current = selected?.label ?? "选择模型";
  const searchable = rows.length > 6;
  const term = searchable ? query.trim().toLowerCase() : "";
  const visible = rows.filter(row => row.search.includes(term));
  const enabled = visible.filter(row => !row.model.unavailableReason);
  const target = enabled.find(row => row.model.id === active) ?? enabled.find(row => row.model.id === value) ?? enabled[0];
  const service = rows[0]?.model.serviceName;
  const shared = rows.every(row => row.model.serviceName === service);
  function toggle(next: boolean) {
    setOpen(next);
    setActive("");
    setQuery("");
  }
  function move(index: number) {
    const buttons = list.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
    if (buttons?.length) buttons[Math.max(0, Math.min(index, buttons.length - 1))].focus();
  }
  return (
    <Popover.Root open={open} onOpenChange={toggle} onOpenChangeComplete={shown => {
      if (shown) initial.current?.scrollIntoView?.({ block: "nearest" });
    }}>
      <Popover.Trigger data-pick="model" data-label="视频模型" title={current} aria-label={`视频模型 ${current}`}
        className="pick" disabled={!rows.length && !onSettings} onKeyDown={event => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            toggle(true);
          }
        }}>
        {!selected?.suffix && <Layers />}
        <span>{selected?.shortName ?? current}</span>
        {selected?.suffix && <b className="model-number">{selected.suffix}</b>}
        <ChevronDown />
      </Popover.Trigger>
      <PopoverContent container={portal} className="video-model-picker" data-searchable={searchable} aria-label="选择视频模型" sideOffset={7}
        initialFocus={target ? initial : true}>
        <div className="model-heading">视频模型{shared && service && <span>{service}</span>}</div>
        {searchable && <input type="search" aria-label="搜索视频模型" placeholder="搜索模型、服务或规格" value={query}
          onChange={event => { setQuery(event.target.value); setActive(""); }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              move(event.key === "ArrowDown" ? 0 : enabled.length - 1);
            }
          }} />}
        <div ref={list} role="listbox" aria-label="视频模型" onKeyDown={event => {
          const index = enabled.indexOf(target);
          const next = new Map([["ArrowUp", index - 1], ["ArrowDown", index + 1], ["Home", 0], ["End", enabled.length - 1]]).get(event.key);
          if (next !== undefined) { event.preventDefault(); move(next); }
        }}>
          {visible.map(row => (
            <button key={row.model.id} type="button" role="option" aria-selected={row.model.id === value}
              disabled={!!row.model.unavailableReason} ref={row === target ? initial : undefined}
              tabIndex={row === target ? 0 : -1} onFocus={() => setActive(row.model.id)}
              onClick={() => { toggle(false); onSelect(row.model.id); }}>
              <span>{row.label}<small>{!shared && `${row.model.serviceName} · `}{row.apiName && `${row.apiName} · `}{row.detail}</small></span>
              {row.model.id === value && <Check aria-hidden="true" />}
            </button>
          ))}
        </div>
        {!visible.length && <div role="status">{term ? "没有匹配的模型" : "当前模式暂无可用模型"}</div>}
        {onSettings && <button type="button" className="model-settings" onClick={() => { toggle(false); onSettings(); }}>
          <Settings2 />管理模型
        </button>}
      </PopoverContent>
    </Popover.Root>
  );
}

import { useState } from "react";
import { ChevronRight, Globe } from "lucide-react";
import type { WebSearchOptions, WebSearchSettings } from "../features/chat/types";
import { defaultWebSearchOptions } from "../features/chat/webSearchOptions";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "./ui/Dialog";
import "./WebSearchSettingsDialog.css";

const modes = [["off", "关闭"], ["auto", "智能"], ["required", "强制"]] as const;
const ranges = [[null, "不限"], ["day", "近一天"], ["week", "近一周"], ["month", "近一月"], ["year", "近一年"]] as const;

/** 编辑首页或对话的联网条件，只有应用后才通知调用方。 */
export function WebSearchSettingsDialog({ settings }: { settings: WebSearchSettings }) {
  const { options = defaultWebSearchOptions(), capabilities, conversation } = settings;
  const disabled = !capabilities?.enabled;
  const [current, setCurrent] = useState(false);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<WebSearchOptions>(options);
  const [domains, setDomains] = useState("");
  function selectScope(useConversation: boolean) {
    const next = useConversation && conversation ? conversation.options : { ...options, enabled: settings.enabled };
    setCurrent(useConversation);
    setDraft(next);
    setDomains(next.include_domains?.join(", ") ?? "");
  }

  const mode = draft.enabled ? draft.strategy ?? "auto" : "off";
  const time = capabilities?.supports_time_range;
  const sites = capabilities?.supports_include_domains;
  const technical = capabilities?.supports_technical_preference;
  const restricted = !time && draft.time_range || !sites && domains.trim() || !technical && draft.source_preference === "technical";
  const selected = [...new Set(domains.toLowerCase().split(/[\s,，;；]+/).filter(Boolean))];
  const invalid = selected.some(domain => !domain.includes(".") || /[/:?#@*]/.test(domain));
  return <Dialog open={open} onOpenChange={next => {
    if (next) selectScope(false);
    setOpen(next);
  }}>
    <DialogTrigger className="settings-entry-card" aria-label="联网设置">
      <span className="settings-entry-icon"><Globe size={20} aria-hidden="true" /></span>
      <span className="settings-entry-copy">
        <span className="settings-entry-title"><strong>联网设置</strong></span>
        <span className="settings-entry-primary">{disabled ? "联网搜索服务未启用" : "搜索模式与来源筛选"}</span>
      </span>
      <ChevronRight size={17} aria-hidden="true" />
    </DialogTrigger>
    <DialogContent className="web-search-settings" backdropClassName="web-search-backdrop">
      <DialogTitle>联网设置</DialogTitle>
      <DialogDescription>{disabled ? "联网搜索服务未启用，目前只能查看设置。" : "智能模式按需检索，强制模式要求每轮实际检索。"}</DialogDescription>
      {conversation && <fieldset><legend>应用范围</legend>
        <label><input type="radio" name="search-scope" checked={!current} onChange={() => selectScope(false)} />首页与新对话</label>
        <label><input type="radio" name="search-scope" checked={current} onChange={() => selectScope(true)} />当前对话</label>
      </fieldset>}
      <fieldset disabled={disabled}><legend>联网模式</legend>
        {modes.map(([value, label]) => <label key={value}>
          <input type="radio" name="search-mode" checked={mode === value} onChange={() => setDraft({ ...draft,
            enabled: value !== "off", strategy: value === "required" ? "required" : "auto" })} />{label}
        </label>)}
      </fieldset>
      <fieldset disabled={disabled || !draft.enabled}><legend>时间范围</legend>
        {ranges.map(([value, label]) => <label key={label}>
          <input type="radio" name="search-range" checked={(draft.time_range ?? null) === value}
            disabled={!time && value !== null} onChange={() => setDraft({ ...draft, time_range: value })} />{label}
        </label>)}
      </fieldset>
      {!disabled && !time && <p>当前服务不支持时间范围。</p>}
      <label><input type="checkbox" checked={draft.source_preference === "technical"}
        disabled={disabled || !draft.enabled || !technical && draft.source_preference !== "technical"}
        onChange={event => setDraft({ ...draft, source_preference: event.target.checked ? "technical" : "none" })} />优先技术资料</label>
      {!disabled && <p>{technical ? "仅调整来源偏好，不限制网站。" : "当前服务不支持技术资料偏好。"}</p>}
      <label>指定网站<input type="text" placeholder="example.org, docs.example.net" value={domains}
        disabled={disabled || !draft.enabled || !sites} onChange={event => setDomains(event.target.value)} aria-invalid={invalid} /></label>
      {!disabled && <p>{sites ? "只搜索填写的网站，多个域名用空格或逗号分隔。留空不限。" : "当前服务不支持指定网站。"}</p>}
      {invalid && <p role="alert">请输入域名，不含协议、路径或通配符。</p>}
      {!disabled && restricted && <button type="button" onClick={() => {
        if (!sites) setDomains("");
        setDraft({ ...draft, time_range: time ? draft.time_range : null, source_preference: technical ? draft.source_preference : "none" });
      }}>清除不支持的条件</button>}
      <footer>
        <DialogClose>取消</DialogClose>
        <button type="button" disabled={disabled || (current && !conversation) || invalid || Boolean(draft.enabled && restricted)} onClick={() => {
          const target = current ? conversation : settings;
          target?.onChange({ ...draft, strategy: draft.strategy ?? "auto", time_range: draft.time_range ?? null, include_domains: selected });
          setOpen(false);
        }}>应用</button>
      </footer>
    </DialogContent>
  </Dialog>;
}

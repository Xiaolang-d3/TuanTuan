import { useEffect, useMemo, useState } from "react";
import { ArrowRight, History, Image, MessageCircle, Presentation, Search, Video, X } from "lucide-react";
import { ActionButton } from "../../components/ui/ActionButton";
import { Popover, PopoverContent } from "../../components/ui/Popover";
import { creationKinds, readCreationRecords, type CreationKind, type CreationRecord, type FetchCreationJson } from "./creationRecordsApi";
import { createImageStudioApi, type ImageStudioApi } from "./imageStudioApi";
import { getVideoThumbnail } from "./videoApi";
import { StudioThumb } from "./StudioMedia";
import "./CreationRecords.css";

const icons = { chat: MessageCircle, image: Image, video: Video, presentation: Presentation };
const statuses: Record<string, string> = {
  active: "进行中", archived: "已归档", queued: "排队中", running: "进行中", done: "已完成",
  succeeded: "已完成", completed: "已完成", failed: "失败", uncertain: "结果待确认", outcome_unknown: "结果待核实",
  waiting_user: "待确认", interrupted: "已中断", cancelled: "已取消",
};
const formatter = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const PAGE_SIZE = 24;

type Props = {
  fetchJson: FetchCreationJson;
  onOpen: (record: CreationRecord) => void;
};

export function CreationRecordsPopover({ apiBase, accessToken, fetchJson, onOpen, defaultOpen }: Props & {
  apiBase: string;
  accessToken: string;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const thumbnail = useMemo(() => ({
    image: createImageStudioApi(apiBase, accessToken, fetchJson).thumbnail,
    video: (id: string, signal?: AbortSignal) => getVideoThumbnail(apiBase, accessToken, id, signal),
  }), [apiBase, accessToken, fetchJson]);
  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger render={<ActionButton variant="ghost" size="sm" icon={<History size={16} aria-hidden="true" />} />}>
      记录
    </Popover.Trigger>
    <PopoverContent className="creation-records-popover" positionMethod="fixed" align="end" sideOffset={6}>
      <header className="creation-records-heading">
        <Popover.Title>创作记录</Popover.Title>
        <Popover.Close render={<ActionButton variant="ghost" size="sm" aria-label="关闭创作记录" icon={<X size={16} aria-hidden="true" />} />} />
      </header>
      <CreationRecords fetchJson={fetchJson} thumbnail={thumbnail} onOpen={record => { setOpen(false); onOpen(record); }} />
    </PopoverContent>
  </Popover.Root>;
}

function CreationRecords({ fetchJson, thumbnail, onOpen }: Props & { thumbnail: Record<"image" | "video", ImageStudioApi["thumbnail"]> }) {
  const [kind, setKind] = useState<CreationKind>("chat");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [items, setItems] = useState<CreationRecord[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setPending(true);
    setError(false);
    readCreationRecords(fetchJson, { kind, limit: PAGE_SIZE, offset, signal: controller.signal }).then(page => {
      if (controller.signal.aborted) return;
      setItems(previous => {
        if (!offset) return page.items;
        return [...new Map([...previous, ...page.items].map(record => [`${record.kind}:${record.id}`, record])).values()];
      });
      setHasMore(page.has_more);
    }).catch(() => {
      if (!controller.signal.aborted) setError(true);
    }).finally(() => {
      if (!controller.signal.aborted) setPending(false);
    });
    return () => controller.abort();
  }, [attempt, fetchJson, kind, offset]);

  function filter(value: CreationKind) {
    if (value === kind) return;
    setQuery("");
    setItems([]);
    setError(false);
    setHasMore(false);
    setPending(true);
    setOffset(0);
    setKind(value);
  }

  const needle = query.trim().toLowerCase();
  const visibleItems = needle ? items.filter(record => record.title.toLowerCase().includes(needle)) : items;

  return <div className="creation-records">
    <div className="creation-records-filters" role="group" aria-label="创作类型">
      {(Object.keys(creationKinds) as CreationKind[]).map(value =>
        <ActionButton size="sm" key={value} onClick={() => filter(value)} aria-pressed={kind === value}>{creationKinds[value]}</ActionButton>)}
    </div>
    <label className="creation-records-search">
      <Search size={14} aria-hidden="true" />
      <input
        type="search"
        aria-label="筛选创作记录"
        placeholder={`搜索${creationKinds[kind]}标题`}
        maxLength={60}
        value={query}
        onChange={event => setQuery(event.target.value)}
      />
      {query && <button type="button" aria-label="清空筛选" onClick={() => setQuery("")}><X size={13} aria-hidden="true" /></button>}
    </label>
    {visibleItems.length > 0 && <ul className="creation-records-list">{visibleItems.map(record => {
      const thumbnailId = record.kind === "video" && record.status === "succeeded" ? record.id : record.thumbnail_asset_id;
      const Icon = icons[record.kind];
      const date = new Date(record.updated_at);
      const status = record.status ? statuses[record.status] : null;
      return <li key={`${record.kind}:${record.id}`}>
        <button type="button" className="creation-records-row" onClick={() => onOpen(record)}>
          {record.kind === "image" || record.kind === "video" ? <span className="creation-records-media" aria-hidden="true">
            {thumbnailId ? <StudioThumb id={thumbnailId} load={thumbnail[record.kind]} showPlaceholderText={false} /> : <Icon size={20} />}
          </span> : <Icon size={17} aria-hidden="true" />}
          <span className="creation-records-copy"><strong title={record.title}>{record.title}</strong>
            {(record.kind !== "chat" || !Number.isNaN(date.getTime())) && <span>
              {record.kind !== "chat" ? `${creationKinds[record.kind]}${status ? ` · ${status}` : ""}` : ""}
              {!Number.isNaN(date.getTime()) && <>{record.kind !== "chat" ? " · " : ""}<time dateTime={record.updated_at}>{formatter.format(date)}</time></>}
            </span>}
          </span>
          <ArrowRight size={16} aria-hidden="true"/>
        </button>
      </li>;
    })}</ul>}
    {error ? <div className="creation-records-state"><p role="alert">暂时无法读取创作记录。</p>
      <ActionButton size="sm" onClick={() => { setPending(true); setError(false); setAttempt(value => value + 1); }}>重新加载</ActionButton></div>
      : pending ? <p className="creation-records-state" role="status">正在读取创作记录…</p>
        : !items.length ? <p className="creation-records-state">还没有{creationKinds[kind]}记录。</p>
          : !visibleItems.length ? <p className="creation-records-state">没有匹配的{creationKinds[kind]}记录。</p> : null}
    {hasMore && !error && <ActionButton size="sm" disabled={pending} onClick={() => {
      setPending(true);
      setOffset(previous => previous + PAGE_SIZE);
    }}>加载更多记录</ActionButton>}
  </div>;
}

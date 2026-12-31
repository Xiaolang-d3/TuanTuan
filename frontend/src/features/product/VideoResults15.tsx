import { useRef, useState } from "react";
import { ArrowUpRight, Copy, Film, Layers, Maximize2, RotateCcw, SquarePen, Star, Trash2, X } from "lucide-react";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "../../components/ui/Dialog";
import { StudioThumb, useStudioBlob } from "./StudioMedia";
import { VIDEO_MODE_TEXT, VIDEO_MOTION_TEXT, VIDEO_STATUS_TEXT, failureHint, omniSummary, type VideoStudioApi, type VideoTask } from "./videoStudioApi";
import "./VideoResults15.css";

type Props = {
  accountKey: string;
  api: VideoStudioApi;
  tasks: readonly VideoTask[];
  versionIds: readonly string[];
  comparisonIds?: readonly string[];
  historyOpen: boolean;
  onCloseHistory: () => void;
  onOpenStudio: () => void;
  draft: { title: string; summary: string } | null;
  onEditDraft: () => void;
  onReuse: (task: VideoTask) => void;
  onContinue: (task: VideoTask) => void;
  onProfessional: (task: VideoTask) => void;
  onCancel: (task: VideoTask) => void;
  onRetry: (task: VideoTask) => void;
};

type Metadata = { name?: string; star?: boolean; hidden?: boolean };
type Library = {
  works: Record<string, Metadata>;
  selection?: { latest: string; active: string; pair: string[] };
};
type Popup = { kind: "rename" | "detail"; task: VideoTask } | { kind: "diff" };

function readLibrary(key: string): { library: Library; error: string } {
  try {
    const data: Library = JSON.parse(localStorage.getItem(key) ?? '{"works":{}}');
    const valid = Object.values(data.works).every(item =>
      (!item.name || typeof item.name === "string") && (!item.star || item.star === true) && (!item.hidden || item.hidden === true));
    if (!valid || (data.selection && !Array.isArray(data.selection.pair))) throw new Error();
    return { library: data, error: "" };
  } catch {
    return { library: { works: {} }, error: "无法读取本机作品设置" };
  }
}

function summary(task: VideoTask) {
  const media = task.omniMedia ? `${omniSummary(task.omniMedia)} · ` : "";
  return `${media}${task.modelName} · ${task.aspectRatio} · ${task.durationSec} 秒`;
}

function fields(task: VideoTask) {
  return {
    模式: task.omniMedia ? omniSummary(task.omniMedia) : VIDEO_MODE_TEXT[task.mode], 模型: task.modelName, 画幅: task.aspectRatio,
    时长: `${task.durationSec} 秒`, 运镜: task.motionLevel ? VIDEO_MOTION_TEXT[task.motionLevel] : "默认",
    清晰度: task.resolution, 声音: task.withAudio ? "有声" : "静音", 种子: task.seed || "随机",
    首帧: task.firstFrame?.label, 尾帧: task.lastFrame?.label, 反向描述: task.negativePrompt, 描述: task.prompt,
  };
}

function compareFields(a: VideoTask, b: VideoTask) {
  const left = fields(a), right = fields(b);
  return (Object.keys(left) as (keyof typeof left)[]).filter(key => left[key] || right[key]).map(key => {
    const changed = left[key] !== right[key]
      || (key === "首帧" && a.firstFrame?.id !== b.firstFrame?.id)
      || (key === "尾帧" && a.lastFrame?.id !== b.lastFrame?.id);
    return { key, changed, values: [left[key] || "无", right[key] || "无"] };
  });
}

// 只标记公共前后缀之间的文本，按 Unicode 码点切分以保留代理对。
function markedText(text: string, peer: string) {
  const a = Array.from(text), b = Array.from(peer);
  let start = 0, end = 0;
  while (start < a.length && a[start] === b[start]) start++;
  while (end < Math.min(a.length, b.length) - start && a.at(-end - 1) === b.at(-end - 1)) end++;
  return <>{a.slice(0, start).join("")}<mark>{a.slice(start, a.length - end).join("")}</mark>{a.slice(a.length - end).join("")}</>;
}

function Poster({ id, api, scope }: Pick<Props, "api"> & { id: string; scope: string }) {
  const image = useStudioBlob(id, api.thumbnail, scope);
  if (image.error) return <small>封面不可用，点击播放视频</small>;
  if (!image.file) return <small>正在读取封面…</small>;
  return <img src={image.file.url} alt="" onError={image.invalid} />;
}

function Playback({ task, api }: Pick<Props, "api"> & { task: VideoTask }) {
  const media = useStudioBlob(task.id, api.videoFile);
  const [invalid, setInvalid] = useState(false);
  if (media.error || invalid) return <div role="alert">视频无法播放 <button onClick={() => {
    setInvalid(false);
    media.retry();
  }}>重新加载</button></div>;
  if (!media.file) return <p role="status">正在加载视频…</p>;
  return <video controls playsInline src={media.file.url} aria-label={task.prompt} onError={() => setInvalid(true)} />;
}

/** 按账号隔离作品设置，使用父级提供的任务快照展示当前版本与历史作品。 */
export function VideoResults15(props: Props) {
  return <Results key={props.accountKey} {...props} />;
}

function Results(props: Props) {
  const { accountKey, tasks, api, versionIds, historyOpen, draft } = props;
  const storageKey = `tuantuan.video.a15.works.${accountKey}`;
  const [{ library, error }, setState] = useState(() => readLibrary(storageKey));
  const [popup, setPopup] = useState<Popup | null>(null);
  const [filter, setFilter] = useState("全部");
  const [query, setQuery] = useState("");
  const [deleted, setDeleted] = useState("");
  const portal = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const listPosition = useRef(0);
  const scope = `video15.poster.${accountKey}`;
  const records = tasks.filter(task => !library.works[task.id]?.hidden);
  const byId = new Map(records.map(task => [task.id, task]));
  const current = versionIds.map(id => byId.get(id)).filter((task): task is VideoTask => Boolean(task));
  const versions = current.filter(task => task.status === "done");
  const pending = current.filter(task => task.status === "queued" || task.status === "running");
  const latest = versions.at(-1)?.id ?? "";
  const selection = library.selection?.latest === latest ? library.selection : undefined;
  const active = versions.find(task => task.id === selection?.active)?.id ?? latest;
  // 使用任务 ID 关联两列，隐藏作品后只暂停受影响的对比，撤销时恢复原位置。
  const pair = selection?.pair ?? props.comparisonIds ?? [];
  const compare = pair.length === 2 && pair.includes(active) && pair.every(id => versions.some(task => task.id === id));
  const picks = compare ? pair.map(id => byId.get(id)!) : versions.filter(task => task.id === active);
  const rows = compare ? compareFields(picks[0], picks[1]) : [];
  const changes = rows.filter(row => row.changed);
  const detail = popup?.kind === "detail" ? byId.get(popup.task.id) : null;
  const rename = popup?.kind === "rename" ? popup.task : null;
  const drawer = historyOpen && !popup;
  const versionLabel = (task: VideoTask) => `V${versions.indexOf(task) + 1}`;

  function save(next: Library) {
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
      setState({ library: next, error: "" });
    } catch {
      setState({ library: next, error: "本机作品设置保存失败" });
    }
  }

  function update(id: string, change: Metadata) {
    save({ ...library, works: { ...library.works, [id]: { ...library.works[id], ...change } } });
  }

  function choose(id: string, side?: number) {
    const next = Array.from(pair);
    if (compare && side !== undefined) {
      // 选到另一列当前的版本时交换位置，避免同版自比。
      if (next[1 - side] === id) next.reverse();
      next[side] = id;
    }
    if (compare && !next.includes(id)) next[next.indexOf(active)] = id;
    save({ ...library, selection: { latest, active: id, pair: compare ? next : [] } });
  }

  function toggleCompare() {
    const index = Math.max(0, versions.findIndex(task => task.id === active) - 1);
    const ids = compare ? [] : versions.slice(index, index + 2).map(task => task.id);
    save({ ...library, selection: { latest, active, pair: ids } });
  }

  function closeHistory() {
    listPosition.current = 0;
    setQuery("");
    setFilter("全部");
    setDeleted("");
    props.onCloseHistory();
  }

  function act(action: () => void) {
    setPopup(null);
    if (historyOpen) closeHistory();
    action();
  }

  function star(task: VideoTask, label: string) {
    const starred = Boolean(library.works[task.id]?.star);
    const title = `${starred ? "取消收藏" : "收藏"} ${label}`;
    return <button className={`icon15${starred ? " pop15" : ""}`} aria-label={title} title={title} aria-pressed={starred}
      onClick={() => {
        update(task.id, { star: !starred });
        if (drawer && filter === "已收藏") search.current?.focus();
      }}><Star size={18} /></button>;
  }

  function status(task: VideoTask) {
    const busy = task.status === "queued" || task.status === "running";
    return <div key={task.id} className="row retry14">
      <small role="status">{VIDEO_STATUS_TEXT[task.status]} · {task.modelName} {busy ? `${task.progress}%` : task.error} {task.status === "failed" && failureHint(task.error)}</small>
      {busy && <><progress value={task.progress} max={100} aria-label="生成进度" />
        <button className="bare" onClick={() => act(() => props.onCancel(task))}><X />取消</button></>}
      {task.status === "uncertain" && task.canQuery !== false && <button onClick={() => act(() => props.onRetry(task))}>查询状态</button>}
      {task.status === "failed" && <button disabled={pending.length > 0} onClick={() => act(() => props.onRetry(task))}><RotateCcw />重试</button>}
    </div>;
  }

  const matches = (text: string) => text.toLowerCase().includes(query.trim().toLowerCase());
  const filtered = records.filter(task => (filter !== "已收藏" || library.works[task.id]?.star)
    && matches(`${library.works[task.id]?.name || ""} ${task.prompt}`));
  const isDraft = filter === "草稿";
  const empty = query.trim() ? "没有匹配的记录" : isDraft ? "还没有草稿，输入描述后会自动保存"
    : filter === "已收藏" ? "还没有收藏，点击作品上的星标即可收藏" : "还没有历史作品";
  const title = drawer ? "历史作品" : rename ? "重命名作品" : detail ? library.works[detail.id]?.name || "作品详情" : "版本对比";
  return <>
    <div ref={portal} className="resultsPortal15" />
    {error && !historyOpen && <small role="alert">{error}</small>}
    {!!current.length && <div id="output" className={`result arrived${versions.length > 1 ? " multi" : ""}${versions.length ? "" : " loading"}`}>
      <div className="spread">
        <h2>本次创作 {!!versions.length && <small role="status">{versions.length} 版</small>}</h2>
        {versions.length > 1 && <div className="row switches">
          {compare && <button className="bare" onClick={() => setPopup({ kind: "diff" })}>查看差异</button>}
          <button className={compare ? "selected" : ""} onClick={toggleCompare}><Layers />{compare ? "单版查看" : "并排对比"}</button>
        </div>}
      </div>
      {current.filter(task => task.status !== "done").map(status)}
      {!versions.length && !!pending.length && <div className={`pair${pending.length === 1 ? " one" : ""}`}>
        {pending.map(task => <section key={task.id}><div className="still waiting"><div className="ghost" style={{ aspectRatio: task.aspectRatio.replace(":", "/") }}><Film /></div></div><div className="waitLine" /></section>)}
      </div>}
      {!!versions.length && <div className="row versions">{versions.map(task => {
        const meta = library.works[task.id];
        const selected = task.id === active;
        const label = versionLabel(task);
        return <button key={task.id} aria-label={label} aria-pressed={selected} title={`${label} · ${meta?.name || summary(task)}`}
          className={`${selected ? "selected" : compare && pair.includes(task.id) ? "peer" : ""}${meta?.star ? " starred15" : ""}`}
          onClick={() => choose(task.id)}>
          <StudioThumb id={task.id} load={api.thumbnail} cacheScope={scope} showPlaceholderText={false} /><b>{label}</b>
        </button>;
      })}</div>}
      {!!picks.length && <div className={`pair${compare ? "" : " one"}`}>{picks.map((task, side) => {
        const name = library.works[task.id]?.name;
        const label = versionLabel(task);
        const info = changes.length ? changes.map(row => ["描述", "反向描述", "首帧", "尾帧"].includes(row.key) ? `${row.key}不同` : row.values[side]).join(" · ") : summary(task);
        return <section key={side} data-selected={task.id === active}>
          <div className="spread">
            {compare ? <label className="versionChoice"><select aria-label={`${side ? "右" : "左"}侧版本`} value={task.id} onChange={e => choose(e.target.value, side)}>
              {versions.map(item => <option key={item.id} value={item.id}>{versionLabel(item)}</option>)}
            </select></label> : <b>{label}</b>}
            {compare && task.id === active && <span className="now14">当前</span>}
            <small className={changes.length ? "diff" : ""} title={info}>{info}</small>
          </div>
          <div className="screen15">
            <button className="still" aria-label={`放大预览 ${label}`} onClick={() => setPopup({ kind: "detail", task })}>
              <Poster id={task.id} api={api} scope={scope} /><span>{task.aspectRatio} · {task.durationSec} 秒</span>
            </button>
            <div className="frameTools15">
              <button className={name ? "name15 named" : "name15"} title={name || "重命名"} aria-label={`重命名 ${label}`} onClick={() => setPopup({ kind: "rename", task })}><span>{name || "命名"}</span><SquarePen /></button>
              {star(task, label)}
            </div>
          </div>
          <div className="row">
            <button onClick={() => setPopup({ kind: "detail", task })}><Maximize2 />详情</button>
            <button onClick={() => props.onReuse(task)}><Copy />复用参数</button>
            <button onClick={() => props.onContinue(task)}><Film />续拍</button>
          </div>
        </section>;
      })}</div>}
    </div>}
    {(historyOpen || popup) && <Dialog open onOpenChange={open => {
      if (!open) popup ? setPopup(null) : closeHistory();
    }}>
      <DialogContent id="modal" container={portal} className={drawer ? "side" : ""} backdropClassName="resultShade15"
        onScroll={e => { if (drawer) listPosition.current = e.currentTarget.scrollTop; }}
        ref={node => {
          if (node) node.scrollTop = drawer ? listPosition.current : 0;
        }}>
        <div className="spread"><DialogTitle>{title}</DialogTitle><DialogClose className="bare" aria-label="关闭"><X /></DialogClose></div>
        {drawer && <>
          <div className="filters15">
            <input id="query15" type="search" ref={search} aria-label="搜索名称或描述" placeholder="搜索名称或描述" value={query} onChange={e => setQuery(e.target.value)} />
            <div className="row">{["全部", "已收藏", "草稿"].map(key => <button key={key} className="bare" aria-pressed={filter === key} onClick={() => setFilter(key)}>{key}</button>)}</div>
          </div>
          {error && <small role="alert">{error}</small>}
          <div id="undo15" role="status">{deleted && <>已从本机移除作品<button className="bare" autoFocus onClick={() => {
            update(deleted, { hidden: false });
            setDeleted("");
            search.current?.focus();
          }}><RotateCcw />撤销</button></>}</div>
          <div id="library15">
            {isDraft && draft && matches(draft.title) ? <button className="open15 draft15" onClick={() => act(props.onEditDraft)}>
              <strong>{draft.title}</strong><small>{draft.summary}</small><span>继续编辑 <ArrowUpRight /></span>
            </button> : !isDraft && filtered.length ? <>
              <h3>我的作品</h3>
              <div className="grid15">{filtered.map((task, i) => {
                const name = library.works[task.id]?.name || task.prompt;
                const currentVersion = versions.includes(task);
                const label = currentVersion ? versionLabel(task) : `作品 ${i + 1}`;
                return <article key={task.id}>
                  <button className="open15" aria-current={task.id === active} title={name} onClick={() => {
                    if (currentVersion) choose(task.id);
                    setPopup({ kind: "detail", task });
                  }}>
                    {task.status === "done" ? <StudioThumb id={task.id} load={api.thumbnail} cacheScope={scope} />
                      : <span className="state15">{VIDEO_STATUS_TEXT[task.status]}</span>}
                    {currentVersion && <b>{label}</b>}
                    <strong>{name}</strong><small>{summary(task)}</small>
                  </button>
                  {star(task, label)}
                  <div className="bar15">
                    <button aria-label={`复用描述和参数 ${label}`} title="复用描述和参数" onClick={() => act(() => props.onReuse(task))}><Copy /></button>
                    <button aria-label={`重命名 ${label}`} title="重命名" onClick={() => setPopup({ kind: "rename", task })}><SquarePen /></button>
                    <button aria-label={`删除 ${label}`} title="仅从本机隐藏" disabled={task.status === "queued" || task.status === "running"} onClick={() => {
                      update(task.id, { hidden: true });
                      setDeleted(task.id);
                    }}><Trash2 /></button>
                  </div>
                </article>;
              })}</div>
            </> : <p className="empty15" role="status">{empty}</p>}
          </div>
          <button className="studioEntry15" onClick={() => act(props.onOpenStudio)}>专业工作台<ArrowUpRight /></button>
          <p className="note15">名称、收藏和移除记录仅保存在当前浏览器</p>
        </>}
        {rename && <form id="rename15" onSubmit={e => {
          e.preventDefault();
          update(rename.id, { name: String(new FormData(e.currentTarget).get("name")).trim() });
          setPopup(null);
        }}>
          <label htmlFor="name15">作品名称</label>
          <input id="name15" name="name" maxLength={36} autoFocus autoComplete="off" defaultValue={library.works[rename.id]?.name} onFocus={e => e.target.select()} placeholder="留空恢复默认名称" />
          <div className="row"><button type="button" onClick={() => setPopup(null)}>取消</button><button className="primary" type="submit">保存</button></div>
        </form>}
        {detail && <div className="detail15">
          {detail.status === "done" ? <Playback task={detail} api={api} /> : status(detail)}
          <p>{detail.prompt}</p>
          <small>{Object.values(fields(detail)).slice(0, 7).join(" · ")}</small>
          <div className="row">
            <button onClick={() => act(() => props.onReuse(detail))}><Copy />复用参数</button>
            {detail.status === "done" && <button onClick={() => act(() => props.onContinue(detail))}><Film />续拍</button>}
            <button className="primary" onClick={() => act(() => props.onProfessional(detail))}>专业工作台<ArrowUpRight /></button>
          </div>
        </div>}
        {popup?.kind === "diff" && <div className="comparison14">
          <p>{changes.length ? `有 ${changes.length} 项不同，已标出差异` : "两版采用相同的描述、素材和参数"}</p>
          <table><thead><tr><th>项目</th>{picks.map(task => <th scope="col" key={task.id}>{versionLabel(task)}{task.id === active && " · 当前"}</th>)}</tr></thead>
            <tbody>{rows.map(({ key, changed, values }) => <tr key={key} className={`texts${changed ? " changed" : ""}`}>
              <th scope="row">{key}</th>
              {values.map((value, index) => <td key={index}>{changed && key.endsWith("描述") ? markedText(value, values[1 - index]) : value}</td>)}
            </tr>)}</tbody>
          </table>
        </div>}
      </DialogContent>
    </Dialog>}
  </>;
}

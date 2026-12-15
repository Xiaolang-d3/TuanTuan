import { useGalleryScroll, usePageState, PageMemory } from "../../app/pageMemory";
import { PageLoading } from "../../components/PageLoading";
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { RefreshCw, Archive, ArrowRight, Download, Presentation } from "lucide-react";
import { ActionButton } from "../../components/ui/ActionButton";
import { createImageStudioApi, type StudioWork } from "./imageStudioApi";
import { readCreationRecords, type CreationRecord } from "./creationRecordsApi";
import type { ChatAttachment } from "../chat/types";
import { createFinalWorksApi, type FinalWork } from "./finalWorksApi";
import { downloadBlob } from "../chat/result-files";
import { StudioDialog, StudioGallery, StudioOriginal, StudioThumb, useStudioBlob } from "./StudioMedia";
import { failureMessage, type StudioApi } from "./useImageWorkspace";
import type { StudioConnection } from "./ImageWorkspacePage";
import "./ImageWorkspace.css";
import { layoutImageHistory } from "./imageHistoryLayout";
import "./WorksPage.css";

const filters = { image: "图片", presentation: "演示文稿" } as const;
type WorkFilter = keyof typeof filters;
/** 作品来源：archived 为手动存档的定稿，generated 为生成图片，record 为对话中产出的演示文稿。 */
type GalleryWork = (FinalWork & { origin: "archived" })
  | { origin: "archived"; id: string; kind: "image"; filename: string; created_at: string; image: StudioWork }
  | { origin: "generated"; id: string; kind: "image"; filename: string; created_at: string; asset: ChatAttachment; prompt: string }
  | { origin: "record"; id: string; kind: "presentation"; filename: string; created_at: string; conversation_id: number | null };
type WorkSnapshot = {
  created: number;
  images: StudioWork[];
  files: FinalWork[];
  generated: GalleryWork[];
  presentations: GalleryWork[];
};
type WorkSource = "images" | "files" | "generated" | "presentations";
const sources: WorkSource[] = ["images", "files", "generated", "presentations"];
const sourcesByKind: Record<WorkFilter, WorkSource[]> = {
  image: ["images", "generated"],
  presentation: ["presentations", "files"],
};
const idle = () => Object.fromEntries(sources.map(key => [key, ""])) as Record<WorkSource, string>;
const busy = () => Object.fromEntries(sources.map(key => [key, true])) as Record<WorkSource, boolean>;

type ImageWork = Extract<GalleryWork, { kind: "image" }>;

function WorkDetail({ work, works, api, select, close }: {
  work: ImageWork; works: ImageWork[]; api: StudioApi; select: (work: ImageWork) => void; close: () => void;
}) {
  const image = useStudioBlob(work.id, work.origin === "generated" ? api.assetFile : api.workFile);
  const asset = work.origin === "generated" ? work.asset : work.image.asset;
  const size = asset.size_bytes ?? image.file?.blob.size;
  return <StudioGallery title="作品详情" label={work.origin === "generated" ? "生成图片" : "已存档"}
    image={<StudioOriginal image={image} name={work.filename} />}
    items={works.map(item => ({ id: item.id, load: item.origin === "generated" ? api.thumbnail : api.workThumbnail }))}
    index={works.findIndex(item => item.id === work.id && item.origin === work.origin)}
    onSelect={index => select(works[index])} onClose={close}
    actions={<button className="art-use" disabled={!image.file} onClick={() => { if (image.file) downloadBlob(image.file.blob, work.filename); }}>
      <Download size={17} />下载原图
    </button>}>
    <h3>{work.filename}</h3>
    {work.origin === "generated" && work.prompt && <><h4>画面描述</h4><p className="studio-prompt-text">{work.prompt}</p></>}
    <dl>
      {asset.width && asset.height ? <><dt>图片尺寸</dt><dd>{asset.width} × {asset.height} 像素</dd></> : null}
      {size != null && <><dt>文件大小</dt><dd>{new Intl.NumberFormat("zh-CN").format(size)} 字节</dd></>}
      <dt>{work.origin === "archived" ? "存档时间" : "生成时间"}</dt>
      <dd><time dateTime={work.created_at}>{new Date(work.created_at).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" })}</time></dd>
    </dl>
  </StudioGallery>;
}

function FileDetail({ work, api, close }: { work: FinalWork; api: ReturnType<typeof createFinalWorksApi>; close: () => void }) {
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => () => request.current?.abort(), []);

  async function download() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    try {
      const blob = await api.file(work.id, controller.signal);
      if (!controller.signal.aborted) downloadBlob(blob, work.filename);
    } catch (caught) {
      if (!controller.signal.aborted) setError(failureMessage(caught));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      request.current = null;
    }
  }

  return <StudioDialog title="作品详情" onClose={close}>
    <div className="studio-work-preview final-work-detail">
      <h3>{work.filename}</h3>
      <p>{filters[work.kind]} · {work.created_at.slice(0, 10)} · {new Intl.NumberFormat("zh-CN").format(work.size)} 字节</p>
      <p>此定稿独立保存；来源的后续编辑不会改变它。</p>
      {error && <p className="studio-error" role="alert">{error}</p>}
      <ActionButton variant="primary" disabled={busy} onClick={() => void download()}><Download size={15} aria-hidden="true"/>{busy ? "正在下载…" : "下载定稿"}</ActionButton>
    </div>
  </StudioDialog>;
}

/**
 * 我的作品：集中展示生成的图片、演示文稿与手动存档的定稿。
 * onOpenRecord 打开对话中产出的演示文稿来源。
 */
export function WorksPage({ apiBase, accessToken, fetchJson, ready, active = true, embedded = false, workspaceActions, onOpenImages, onOpenRecord, linkedWork, onCloseLinkedWork }: StudioConnection & {
  embedded?: boolean;
  workspaceActions?: ReactNode;
  onOpenImages: () => void; onOpenRecord?: (record: Pick<CreationRecord, "kind" | "id" | "conversation_id">) => void;
  linkedWork?: string; onCloseLinkedWork?: () => void;
}) {
  const api = useMemo(() => createImageStudioApi(apiBase, accessToken, fetchJson), [apiBase, accessToken, fetchJson]);
  const finalApi = useMemo(() => createFinalWorksApi(apiBase, accessToken, fetchJson), [apiBase, accessToken, fetchJson]);
  const memory = useContext(PageMemory);
  // 快照只存元数据，深链打开、主动刷新和部分失败均不复用过期结果。
  const [snapshot] = useState(() => ready && !linkedWork && !embedded
    ? memory?.get("works.snapshot") as WorkSnapshot | undefined : undefined);
  const [images, setImages] = useState<StudioWork[]>(snapshot?.images ?? []);
  const [files, setFiles] = useState<FinalWork[]>(snapshot?.files ?? []);
  const [generated, setGenerated] = useState<GalleryWork[]>(snapshot?.generated ?? []);
  const [presentations, setPresentations] = useState<GalleryWork[]>(snapshot?.presentations ?? []);
  const [loading, setLoading] = useState(busy);
  const [errors, setErrors] = useState(idle);
  const [selected, setSelected] = useState<GalleryWork | null>(null);
  const [retry, setRetry] = useState(0);
  const [filter, setFilter] = usePageState<WorkFilter>("works.filter", "image");
  const [counts, setCounts] = usePageState("works.counts", { image: 24, presentation: 24 });
  const count = counts[filter];
  const scroll = useGalleryScroll(filter);
  const initialSnapshot = useRef(snapshot);
  const gallery = useRef<HTMLDivElement>(null);
  const [gallerySize, setGallerySize] = useState({ width: 0, gap: 6 });

  useEffect(() => {
    const grid = gallery.current;
    if (!grid || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const width = Math.floor(entry.contentRect.width);
      const gap = Number.parseFloat(getComputedStyle(grid).columnGap);
      setGallerySize(old => old.width === width && old.gap === gap ? old : { width, gap });
    });
    observer.observe(grid);
    return () => observer.disconnect();
  }, [filter]);

  useEffect(() => {
    if (!active || !ready) return;
    if (initialSnapshot.current && !retry && !linkedWork && Date.now() - initialSnapshot.current.created < 15_000) {
      setLoading({ images: false, files: false, generated: false, presentations: false });
      return;
    }
    initialSnapshot.current = undefined;
    if (!embedded) memory?.delete("works.snapshot");
    const controller = new AbortController();
    setLoading(busy());
    setErrors(idle());
    function load<T>(key: WorkSource, read: () => Promise<T>, apply: (result: T) => void) {
      return Promise.resolve().then(read).then(result => {
        if (!controller.signal.aborted) apply(result);
        return result;
      }).catch(caught => {
        if (!controller.signal.aborted) setErrors(current => ({ ...current, [key]: failureMessage(caught) }));
      }).finally(() => {
        if (!controller.signal.aborted) setLoading(current => ({ ...current, [key]: false }));
      });
    }
    // 各来源独立渲染；仅在同一批请求全部成功后保存快照，避免混入上次的数据。
    void Promise.all([
      load("images", async () => (await api.works(controller.signal)).items, setImages),
      load("files", async () => (await finalApi.list(controller.signal)).items, setFiles),
      load("generated", async () => {
        const result = await api.history({ limit: 100, status: "done", signal: controller.signal });
        return result.items.flatMap(task => task.assets.filter(asset => asset.kind === "image")
          .map(asset => ({ origin: "generated" as const, id: asset.id, kind: "image" as const, filename: asset.original_filename, created_at: task.created_at, prompt: task.prompt, asset })));
      }, setGenerated),
      load("presentations", async () => {
        const result = await readCreationRecords(fetchJson, { kind: "presentation", limit: 50, signal: controller.signal });
        return result.items.filter(item => item.status === "succeeded").map(item => ({
          origin: "record" as const, id: item.id, kind: "presentation" as const, filename: item.title || "未命名演示文稿",
          created_at: item.updated_at, conversation_id: item.conversation_id
        }));
      }, setPresentations)
    ]).then(([images, files, generated, presentations]) => {
      if (embedded || controller.signal.aborted || !images || !files || !generated || !presentations) return;
      memory?.set("works.snapshot", { created: Date.now(), images, files, generated, presentations } satisfies WorkSnapshot);
    });
    return () => controller.abort();
  }, [active, ready, api, finalApi, fetchJson, retry, memory, embedded, linkedWork]);

  // 已存档的图片与其生成原图是同一张，只保留存档版本，避免重复。
  const items = useMemo<GalleryWork[]>(() => {
    const archivedAssets = new Set(images.map(image => image.asset.id));
    return [
      ...images.map(image => ({ origin: "archived" as const, id: image.id, kind: "image" as const, filename: image.asset.original_filename, created_at: image.created_at, image })),
      ...files.map(file => ({ ...file, origin: "archived" as const })),
      ...generated.filter(work => !archivedAssets.has(work.id)),
      ...presentations,
    ];
  }, [images, files, generated, presentations]);
  const linked = linkedWork && items.find(work => work.origin === "archived" && `${work.kind === "image" ? "image_work" : "final_work"}:${work.id}` === linkedWork);
  const opened = selected ?? (linked || null);
  function closeWork() {
    setSelected(null);
    if (linkedWork) onCloseLinkedWork?.();
  }
  function openWork(work: GalleryWork) {
    if (work.origin === "record") onOpenRecord?.({ kind: work.kind, id: work.id, conversation_id: work.conversation_id });
    else setSelected(work);
  }
  const visible = useMemo(() => items.filter(item => item.kind === filter).sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id)), [items, filter]);
  const cards = useMemo(() => visible.slice(0, count).map(work => ({
    work,
    asset: work.kind === "image" ? work.origin === "generated" ? work.asset : work.image.asset : null,
  })), [visible, count]);
  const layout = useMemo(() => filter === "image" && gallerySize.width >= 100
    ? layoutImageHistory(cards.map(({ asset }) => asset?.width && asset.height ? asset.width / asset.height : 0),
      gallerySize.width, { gap: gallerySize.gap, captionHeight: 0 })
    : null, [filter, gallerySize, cards]);
  const tiles = layout ? layout.tiles.map(tile => ({ ...cards[tile.index], tile }))
    : cards.map(card => ({ ...card, tile: null }));
  const relevant = sourcesByKind[filter];
  const pending = relevant.some(key => loading[key]);
  const failed = relevant.some(key => errors[key]);
  const settled = sources.every(key => !loading[key] && !errors[key]);

  return <section className="studio" aria-label="我的作品">
    <header className="studio-head works-page-head">
      <div className="works-page-heading"><p className="studio-kicker">创作空间</p>{embedded ? <h2>我的作品</h2> : <h1>我的作品</h1>}<p>生成的图片和演示文稿都在这里；存档的定稿独立于来源保存。</p></div>
      <div className="works-page-actions">{workspaceActions}<button onClick={onOpenImages}>去图片创作<ArrowRight size={15}/></button></div>
    </header>
    <div ref={scroll} className="studio-scroll" aria-busy={pending}>
      <div className="works-filter-bar">
        <div className="final-work-filters" role="group" aria-label="作品类型">
          {(Object.keys(filters) as WorkFilter[]).map(value => <ActionButton key={value} variant="secondary" aria-pressed={filter === value} onClick={() => setFilter(value)}>{filters[value]}</ActionButton>)}
        </div>
        <button type="button" className="works-refresh" aria-label="刷新作品" title="刷新作品" disabled={sources.some(key => loading[key])} onClick={() => setRetry(value => value + 1)}>
          <RefreshCw size={15} aria-hidden="true" />
        </button>
      </div>
      {linkedWork && !linked && settled && <p role="status">关联的作品已不存在。</p>}
      {failed && <p role="alert" className="studio-error">部分作品未能读取。 <button onClick={() => setRetry(value => value + 1)}>重新加载</button></p>}
      {pending && !visible.length ? <PageLoading label="正在读取作品…" layout="gallery" /> : !failed && !visible.length ? <div className="studio-empty"><Archive/><h2>还没有{filters[filter]}</h2><p>在工作台生成图片或 PPT 后，会自动出现在这里。</p></div> : null}
      <div ref={gallery} className={`studio-grid${filter === "image" ? " studio-image-gallery" : ""}${layout ? " studio-image-gallery-packed" : ""}`}
        style={layout ? { height: layout.height } : undefined}>
        {tiles.map(({ work, asset, tile }) => <article className="studio-card" key={`${work.origin}:${work.kind}:${work.id}`}
          style={tile ? { insetInlineStart: tile.x, top: tile.y, width: tile.width, height: tile.height } : undefined}>
          <button type="button" className="studio-gallery-open" onClick={() => openWork(work)} aria-label={`打开 ${work.filename}`}>
            <span className={`studio-card-cover${work.kind === "image" ? "" : " final-work-cover"}`}>
              {work.kind === "image" ? <StudioThumb id={work.id} load={work.origin === "generated" ? api.thumbnail : api.workThumbnail} width={asset?.width} height={asset?.height}/>
                : <><Presentation size={34} aria-hidden="true"/><span>{work.origin === "record" ? filters[work.kind] : "PPTX"}</span></>}
            </span>
            {work.kind !== "image" && <span className="studio-card-body studio-gallery-title"><strong>{work.filename}</strong></span>}
          </button>
          {work.kind !== "image" && <div className="studio-card-body studio-gallery-meta"><p>{filters[work.kind]} · {work.created_at.slice(0, 10)}{work.origin === "archived" ? " · 已存档" : ""}</p></div>}
        </article>)}
      </div>
      {visible.length > count && <button onClick={() => setCounts(old => ({ ...old, [filter]: old[filter] + 24 }))}>加载更多作品</button>}
    </div>
    {active && opened && (opened.kind === "image" ? <WorkDetail work={opened} api={api} close={closeWork}
      works={filter === "image" ? visible.filter(work => work.kind === "image") : [opened]} select={setSelected} />
      : opened.origin === "archived" ? <FileDetail key={`${opened.kind}:${opened.id}`} api={finalApi} work={opened} close={closeWork}/> : null)}
  </section>;
}

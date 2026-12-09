import { useCallback, useEffect, useRef, useState } from "react";
import { Download, FolderPlus, X } from "lucide-react";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "../../components/ui/Dialog";
import { MarkdownContent } from "./ChatMarkdown";
import { isLocalEvidence } from "./local-evidence";
import { downloadBlob, downloadText, markdownToText } from "./result-files";
import { PngExportButton } from "./PngExportButton";
import type { ArtifactManifest, ResultServices } from "./result-types";
import "./results.css";

export function ResultDialog({ messageId, selector = "answer", saving = false, services, onClose }: {
  messageId: number; selector?: string; saving?: boolean; services: ResultServices; onClose: () => void;
}) {
  const savingImage = saving && selector.startsWith("asset:");
  const [manifest, setManifest] = useState<ArtifactManifest | null>(null);
  const [selected, setSelected] = useState(selector);
  const [filename, setFilename] = useState("");
  const [folder, setFolder] = useState("");
  const [enabled, setEnabled] = useState(false);
  const [saveOpen, setSaveOpen] = useState(saving);
  const [saved, setSaved] = useState<{ id: number; reused: boolean } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const closeButton = useRef<HTMLButtonElement>(null);
  const controller = useRef<AbortController | null>(null);
  const savingRef = useRef(false);
  const serviceRef = useRef(services);
  serviceRef.current = services;

  const artifact = savingImage
    ? manifest?.artifacts.find(item => item.selector === selector && item.kind === "image")
    : manifest?.artifacts.find(item => item.selector === selected);
  const imageLoader = useCallback(async (src: string, signal: AbortSignal) => {
    const id = src.match(/^assets\/([a-f0-9]{32})\.(png|jpg|webp)$/)?.[1];
    const asset = artifact?.assets?.find(item => item.id === id) ?? artifact?.asset;
    if (!asset || !serviceRef.current.onLoadAttachment) throw new Error("图片读取暂不可用");
    return (await serviceRef.current.onLoadAttachment(asset, signal)).file;
  }, [artifact]);
  async function downloadImage() {
    if (!artifact?.asset || !services.onLoadAttachment || busy) return;
    const signal = controller.current?.signal;
    setBusy(true); setError("");
    try {
      const { file } = await services.onLoadAttachment(artifact.asset, signal);
      if (!signal?.aborted) downloadBlob(file, artifact.filename);
    } catch (reason) { if (!signal?.aborted) setError(reason instanceof Error ? reason.message : "图片下载失败"); }
    finally { if (!signal?.aborted) setBusy(false); }
  }

  useEffect(() => {
    const abort = new AbortController();
    controller.current = abort;
    setManifest(null);
    setError("");
    void (async () => {
      try {
        if (!serviceRef.current.onLoadResults) throw new Error("成果读取暂不可用");
        const data = await serviceRef.current.onLoadResults(messageId, abort.signal);
        if (abort.signal.aborted) return;
        setManifest(data);
        // 图片保存必须使用所选资源，清单缺少该图片时不能回退到其他成果。
        const first = data.artifacts.find(item => item.selector === selector && (!savingImage || item.kind === "image"))
          ?? (savingImage ? undefined : data.artifacts[0]);
        setSelected(first?.selector ?? "");
        setFilename(first?.filename ?? "");
      } catch (reason) {
        if (!abort.signal.aborted) setError(reason instanceof Error ? reason.message : "成果读取失败");
      }
    })();
    return () => abort.abort();
  }, [messageId, selector, savingImage, attempt]);

  async function save() {
    const signal = controller.current?.signal;
    if (!artifact || !manifest || !services.onSaveResult || savingRef.current || signal?.aborted) return;
    savingRef.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await services.onSaveResult(messageId, { selector: artifact.selector, snapshot: manifest.snapshot, filename: filename.trim(), folder_id: folder ? Number(folder) : null, enabled }, signal);
      if (!signal?.aborted) setSaved({ id: result.source.id, reused: result.reused });
    } catch (reason) {
      if (!signal?.aborted) setError(reason instanceof Error ? reason.message : "保存失败，请重试");
    } finally { savingRef.current = false; if (!signal?.aborted) setBusy(false); }
  }

  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="chat-result-dialog" backdropClassName="chat-result-backdrop" aria-modal="true" initialFocus={closeButton}>
      <header>
        <div><DialogTitle>{savingImage ? "保存图片到文件库" : "聊天成果"}</DialogTitle><DialogDescription>{savingImage ? "将所选图片的原文件存入文件库。" : manifest?.incomplete ? "未完成的执行 · 已保留现有内容" : "阅读、下载或保存到文件库"}</DialogDescription></div>
        <DialogClose ref={closeButton} type="button" aria-label="关闭成果"><X size={19} aria-hidden="true" /></DialogClose>
      </header>
      {!manifest ? <div className="chat-result-empty">{error ? <><p role="alert">{error}</p><button type="button" onClick={() => setAttempt(value => value + 1)}>重新加载</button></> : <p role="status">{savingImage ? "正在读取图片…" : "正在读取成果…"}</p>}</div> : !artifact ? <p className="chat-result-empty">{savingImage ? "所选图片已不可用。" : "暂无可保存的成果。"}</p> : <>
        <div className="chat-result-tools">{!savingImage ? <><label>成果<select aria-label="选择成果" value={selected} disabled={busy} onChange={event => {
          const next = manifest.artifacts.find(item => item.selector === event.target.value)!;
          setSelected(next.selector); setFilename(next.filename); setEnabled(false); setSaved(null); setError("");
        }}>{manifest.artifacts.map(item => <option key={item.selector} value={item.selector}>{item.filename}</option>)}</select></label>
          {artifact.content !== undefined ? <><button type="button" onClick={() => downloadText(artifact.content!, artifact.filename, artifact.mime_type)}><Download size={15} />{artifact.kind === "answer" ? "Markdown" : "下载源文件"}</button>{artifact.kind === "answer" ? <button type="button" onClick={() => downloadText(markdownToText(artifact.content!), artifact.filename.replace(/\.md$/, ".txt"))}>TXT</button> : null}</> : null}
          {services.onSaveResult ? <button type="button" aria-expanded={saveOpen} onClick={() => setSaveOpen(value => !value)}><FolderPlus size={15} />保存到文件库</button> : null}
          {artifact.asset && services.onLoadAttachment && artifact.mime_type !== "image/png" ? <PngExportButton key={artifact.asset.id} filename={artifact.filename} disabled={busy} load={async signal => (await services.onLoadAttachment!(artifact.asset!, signal)).file} /> : null}
          </> : null}
          {artifact.asset && services.onLoadAttachment ? <button type="button" disabled={busy} onClick={() => void downloadImage()}><Download size={15} />下载原图</button> : null}
        </div>
        {artifact.assets?.length ? <p className="chat-result-notice">Markdown 下载保留图片引用；图片可分别下载。保存到文件库会同时保存文字与图片副本。</p> : null}
        {error && !saveOpen ? <p role="alert">{error}</p> : null}
        {saveOpen ? <form className="chat-result-save" onSubmit={event => { event.preventDefault(); void save(); }}>
          {saved ? <div className="chat-result-saved" role="status"><span>{saved.reused ? "已保存，返回已有文件" : "已保存到文件库"}</span>{services.onOpenSavedResult ? <button type="button" onClick={() => { services.onOpenSavedResult?.(saved.id); onClose(); }}>打开文件</button> : null}</div> : <>
            <label>文件名<input aria-label="文件名" required maxLength={200} value={filename} disabled={busy} onChange={event => setFilename(event.target.value)} /></label>
            <label>文件夹<select aria-label="文件夹" value={folder} disabled={busy} onChange={event => setFolder(event.target.value)}><option value="">全部文件</option>{(manifest.folders ?? services.resultFolders)?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
            {!savingImage ? <>
              <label className="chat-result-knowledge"><input type="checkbox" checked={enabled} disabled={busy || !artifact.can_index} onChange={event => setEnabled(event.target.checked)} />作为知识依据使用</label>
              <p>{artifact.can_index ? "默认仅保存文件，不加入知识库；勾选后，模型可检索脱敏文本。" : "该成果没有可检索文字，将完整保存原文件。"}</p>
            </> : null}
            <button type="submit" disabled={busy || !filename.trim()}>{busy ? "正在保存…" : "确认保存"}</button>
          </>}
          {error ? <p role="alert">{error}</p> : null}
        </form> : null}
        <div className="chat-result-body">{artifact.kind === "answer" ? <MarkdownContent localEvidence={manifest.sources?.filter(isLocalEvidence)} imageLoader={imageLoader}>{artifact.content ?? ""}</MarkdownContent> : artifact.asset ? <MarkdownContent imageLoader={imageLoader}>{`![生成图片](assets/${artifact.asset.id}.${artifact.mime_type === "image/jpeg" ? "jpg" : artifact.mime_type.split("/")[1]})`}</MarkdownContent> : artifact.content !== undefined ? <pre><code>{artifact.content}</code></pre> : <p>保存原附件的独立副本；原文件可在聊天附件预览中查看和下载。</p>}</div>
      </>}
    </DialogContent>
  </Dialog>;
}

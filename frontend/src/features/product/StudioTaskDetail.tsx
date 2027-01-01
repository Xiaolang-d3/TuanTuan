import { useEffect, useRef, useState } from "react";
import { Archive, ArrowLeft, Download, Pencil, RotateCcw } from "lucide-react";
import type { StudioPreview, StudioTask } from "./imageStudioApi";
import { StudioDialog, StudioGallery, StudioOriginal, useStudioBlob } from "./StudioMedia";
import { StudioModelPicker, useStudioModelPreview } from "./StudioModelPicker";
import { downloadBlob } from "../chat/result-files";
import type { ChatAttachment } from "../chat/types";
import { statusText,sizeText,failureMessage,type StudioApi } from "./useImageWorkspace";

export type StudioEditBinding = {
  selection: NonNullable<StudioPreview["selection"]>;
  profileId: string | null;
  comparisonKey: string;
  confirmed: boolean;
};

type Props={api:StudioApi;task:StudioTask;editInitially:boolean;canEdit:boolean;busy:boolean;archived:ReadonlySet<string>;
  issue:string;onEdit:(task:StudioTask,asset:ChatAttachment,prompt:string,binding:StudioEditBinding,onConflict:(message:string)=>void)=>Promise<boolean>;onClose:()=>void;
  onArchive:(id:string)=>Promise<void>;onReuse:(t:StudioTask)=>void;onWorks:()=>void;onConversation:(id:number)=>void;onQuery?:()=>void;
  onStartEdit?:(task:StudioTask)=>void };
export function StudioTaskDetail({api,task,issue,editInitially,canEdit,busy,archived,onEdit,onArchive,onReuse,onWorks,onConversation,onQuery,onClose,onStartEdit}:Props){
  const [index,setIndex]=useState(0),[editing,setEditing]=useState(editInitially),[instruction,setInstruction]=useState("");
  const [saving,setSaving]=useState(false),[error,setError]=useState(""),[compare,setCompare]=useState(false);
  const asset=task.assets[index]||task.assets[0];
  // 长边超过 1600 像素时先看受限尺寸预览，编辑时才读取原图；预览不可用时回退原图。
  const limited = !editing && Math.max(asset?.width ?? 0, asset?.height ?? 0) > 1600;
  const shown = useStudioBlob(limited ? asset.id : undefined, api.previewImage);
  const usePreview = limited && !shown.error;
  const image = useStudioBlob(usePreview ? undefined : asset?.id, api.assetFile);
  const displayed = usePreview ? shown : image;
  const [downloading, setDownloading] = useState(false);
  const sourceId = task.source_attachment_id ?? task.source_asset_id;
  const source = useStudioBlob(compare ? sourceId || undefined : undefined, task.source_attachment_id ? api.attachmentFile : api.assetFile);
  const [editProfile, setEditProfile] = useState<string | null>(null);
  const [confirmedKey, setConfirmedKey] = useState<string | null>(null);
  const preview = useStudioModelPreview(api, editing && !!asset, {
    operation: "image.edit", profile_id: editProfile, asset_id: asset?.id,
  });
  const resolved = preview.data?.selection;
  const comparisonKey = preview.data?.comparison_key;
  const needsConfirmation = !!preview.data?.requires_confirmation;
  const confirmed = needsConfirmation && !!comparisonKey && confirmedKey === comparisonKey;
  const canSubmit = !busy && canEdit && !!instruction.trim() && !!image.file &&
    !!preview.data?.eligible && !!resolved?.service_name && !!comparisonKey && (!needsConfirmation || confirmed);
  function close(){if(editing&&instruction.trim()&&!window.confirm("放弃尚未提交的修改要求？"))return;onClose();}
  async function save(){if(!asset||saving||archived.has(asset.id))return;setSaving(true);setError("");try{await onArchive(asset.id);}catch(e){setError(failureMessage(e));}finally{setSaving(false);}}
  const focused = !!onStartEdit;
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (focused) heading.current?.focus({preventScroll:true}); }, [focused]);
  const details = <><h3>{sourceId?"修改要求":"画面描述"}</h3><p className="studio-prompt-text">{task.prompt}</p>
      <dl><dt>图片模型</dt><dd>{task.model_name || "未记录"}</dd>
       {task.service_name && <><dt>模型服务</dt><dd>{task.service_name}</dd></>}
       {task.selection_reason && <><dt>选择依据</dt><dd>{task.selection_reason}</dd></>}
       <dt>请求画幅</dt><dd>{task.size?sizeText(task.size):"未记录"}</dd>
      {asset&&<><dt>实际尺寸</dt><dd>{asset.width&&asset.height?`${asset.width} × ${asset.height}`:"未记录"}</dd></>}</dl></>;
  const comparison = <>{sourceId&&<button onClick={()=>setCompare(v=>!v)}>{compare?"返回当前版本":"与原图对比"}</button>}</>;
  const editAction = <button className="studio-primary" disabled={!canEdit} onClick={() => onStartEdit ? onStartEdit(task) : setEditing(true)}><Pencil size={15} />编辑图片</button>;
  const reuseAction = <button onClick={() => onReuse(task)}><RotateCcw size={15} />复用描述生图</button>;
  const downloadAction = <button title="下载原图" aria-label="下载原图" disabled={downloading || !displayed.file} onClick={async () => {
    setDownloading(true);
    setError("");
    try {
      // 显示预览时原图尚未读取，点击下载才请求。
      downloadBlob(image.file?.blob ?? await api.assetFile(asset.id), asset.original_filename);
    } catch (e) {
      setError(failureMessage(e));
    } finally {
      setDownloading(false);
    }
  }}><Download size={15} /><span>{downloading ? "正在下载…" : "下载原图"}</span></button>;
  const archiveAction = asset && <>{archived.has(asset.id) ? <button onClick={onWorks}>已归档 · 查看作品</button> : <button onClick={() => void save()} disabled={saving}><Archive size={15} />{saving ? "正在归档…" : "归档到我的作品"}</button>}</>;

  if (!focused && !editing && asset && task.status === "done") {
    return <StudioGallery title="图片详情" label={compare ? "来源原图" : statusText[task.status]}
      image={<StudioOriginal image={compare ? source : displayed} name={compare ? "来源原图" : asset.original_filename} />}
      items={task.assets.map(item => ({ id: item.id, load: api.thumbnail }))}
      index={task.assets.indexOf(asset)} onSelect={next => { setIndex(next); setCompare(false); setError(""); }}
      onClose={close}
      tools={!compare && downloadAction}
      actions={compare ? comparison : <>{editAction}{reuseAction}</>}>
      {details}
      <div className="studio-gallery-links">
        {!compare && <>{comparison}{archiveAction}</>}
        {task.conversation_id != null && <button onClick={() => onConversation(task.conversation_id!)}>查看所属对话</button>}
      </div>
      {!canEdit && !compare && <p className="studio-muted">请在模型设置中配置支持图片编辑的模型。</p>}
      {task.error && <p role="alert">{task.error}</p>}
      {issue && issue !== task.error && <p role="alert">{issue}</p>}
      {error && <p role="alert">{error}</p>}
    </StudioGallery>;
  }
  const content = <>
    {editing&&asset?<div className="studio-edit"><figure><StudioOriginal name={`原图：${asset.original_filename}`} image={image}/><figcaption>原图 · {asset.original_filename}</figcaption></figure>
      <form onSubmit={async event => {
        event.preventDefault();
        if (!canSubmit || !resolved || !comparisonKey) return;
        await onEdit(task, asset, instruction.trim(), { selection: resolved, profileId: editProfile, comparisonKey, confirmed }, message => {
          setConfirmedKey(null);
          preview.refresh(message);
        });
      }}>
        <label>你想改哪里？<textarea aria-label="修改要求" maxLength={4000} value={instruction} onChange={e=>setInstruction(e.target.value)} placeholder="例如：主色换成暖橙色，保留标题和构图。" rows={4}/></label><p className="studio-muted">修改会生成新版本，原图不变。</p>
        <StudioModelPicker label="编辑模型" profileId={editProfile} preview={preview} busy={busy}
          onChange={profile => { setConfirmedKey(null); preview.refresh(); setEditProfile(profile); }} />
        {needsConfirmation && comparisonKey && resolved && <label className="studio-boundary-confirmation">
          <input type="checkbox" checked={confirmed} disabled={busy}
            onChange={event => setConfirmedKey(event.target.checked ? comparisonKey : null)} />
          我同意将原图发送到「{resolved.service_name}」用于此次编辑。
        </label>}
        <div className="studio-actions"><button type="button" onClick={()=>{if(instruction.trim()&&!window.confirm("放弃尚未提交的修改要求？"))return;setEditing(false);setInstruction("");setEditProfile(null);setConfirmedKey(null);preview.refresh();}}>取消</button><button type="submit" className="studio-primary" disabled={!canSubmit}>{busy?"有任务进行中":"生成新版本"}</button></div></form>
      </div>:<div className="studio-detail-content">
      {focused && task.status === "running" && !issue && <div className="studio-generation-animation" aria-hidden="true"><span className="studio-dot-matrix"/></div>}
      {asset&&<div><StudioOriginal image={compare?source:displayed} name={compare?"来源原图":asset.original_filename}/>
        {task.assets.length>1&&<div className="studio-actions" aria-label="选择本轮图片">{task.assets.map((a,i)=><button key={a.id} aria-pressed={i===index} onClick={()=>{setIndex(i);setCompare(false);}}>第 {i+1} 张</button>)}</div>}
        {comparison}</div>}
      <div className="studio-detail-info"><span className={`studio-state ${task.status}`}>{statusText[task.status]}</span>
      {details}
      {task.status==="uncertain"&&<p role="status">暂未确认生成结果，请先{onQuery ? "查询任务状态" : "核对服务记录"}。不会自动重新提交。</p>}{task.error&&<p role="alert">{task.error}</p>}
      <div className="studio-actions">
        {!compare && <>
          {asset && editAction}
          {reuseAction}
          {asset && <>
            {!canEdit && <span className="studio-muted">请在模型设置中配置支持图片编辑的模型。</span>}
            {downloadAction}
            {archiveAction}
          </>}
        </>}
        {task.conversation_id != null && <button onClick={() => onConversation(task.conversation_id!)}>查看所属对话</button>}
        {task.status !== "done" && onQuery && <button onClick={onQuery}>查询任务状态</button>}
      </div>{error&&<p role="alert">{error}</p>}</div></div>}
    {issue&&issue!==task.error&&<p className="studio-error" role="alert">{issue}</p>}</>;
  if (!focused) return <StudioDialog title={editing ? "编辑图片" : "图片详情"} onClose={close} editing={editing}>{content}</StudioDialog>;
  const title = task.status === "done" ? "图片已生成" : task.status === "running" && issue ? "等待确认生成结果" : statusText[task.status];
  return <section className="studio-generation" aria-label="本次图片生成">
    <button type="button" onClick={onClose}><ArrowLeft size={16} aria-hidden="true"/>返回创作广场</button>
    <div className="studio-generation-panel">
      <h2 ref={heading} tabIndex={-1} aria-live="polite">{title}</h2>
      {task.status === "running" && !issue && <p className="studio-muted">正在根据描述生成图片，完成后会在这里显示。</p>}
      {content}
    </div>
  </section>;
}

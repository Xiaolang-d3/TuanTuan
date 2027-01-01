import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, AudioLines, X } from "lucide-react";
import { ActionButton } from "../../components/ui";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "../../components/ui/Dialog";
import "./VideoOmniFiles.css";

type Props = { files: File[]; onChange: (files: File[]) => void; disabled: boolean };

function OmniPreview({ file, label }: { file: File; label: string }) {
  const [url, setUrl] = useState<string>();
  const [duration, setDuration] = useState("");
  const image = file.type.startsWith("image/");
  const video = file.type.startsWith("video/");
  const title = `${label} ${file.name}`;

  useEffect(() => {
    const src = URL.createObjectURL(file);
    setUrl(src);
    setDuration("");
    return () => URL.revokeObjectURL(src);
  }, [file]);

  return <Dialog>
    <DialogTrigger className="omni-preview" aria-label={`预览${title}`} title={title}>
      {image && <img src={url} alt="" />}
      {video && <video key={url} src={url} muted playsInline preload="metadata" aria-hidden="true"
        onLoadedMetadata={event => setDuration(`${event.currentTarget.duration.toFixed(1)} 秒`)}
        onError={() => setDuration("时长未知")} />}
      {!image && !video && <AudioLines size={24} aria-hidden="true" />}
      <span><strong>{label}</strong> {duration}<span>{file.name}</span></span>
    </DialogTrigger>
    <DialogContent className="action-dialog omni-dialog" backdropClassName="action-dialog-backdrop">
      <div className="action-dialog-heading">
        <DialogTitle>{title}</DialogTitle>
        <DialogClose className="action-dialog-close" aria-label="关闭预览"><X size={18} aria-hidden="true" /></DialogClose>
      </div>
      {image && <img src={url} alt={title} />}
      {video && <video src={url} controls playsInline aria-label={title} />}
      {!image && !video && <audio src={url} controls aria-label={title} />}
    </DialogContent>
  </Dialog>;
}

/** 按类型展示已验证的 files，排序、移除及撤销通过 onChange 回传完整数组，disabled 时仅允许预览。 */
export function VideoOmniFiles({ files, onChange, disabled }: Props) {
  const [undo, setUndo] = useState<{ before: File[]; after: File[]; label: string }>();
  // 只允许撤销最近一次移除。父级替换列表后，即使切回旧数组也不能恢复旧记录。
  useEffect(() => {
    setUndo(previous => previous?.after === files ? previous : undefined);
  }, [files]);
  const groups = ([['image', '图片', 9], ['video', '视频', 3], ['audio', '音频', 3]] as const).map(([type, kind, limit]) => ({
    kind, limit, indices: files.flatMap((file, index) => file.type.startsWith(`${type}/`) ? [index] : []),
  }));
  // 只交换同类文件在原数组里的位置，跨类型提交顺序保持不变。
  function move(index: number, target: number) {
    const next = [...files];
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  }
  const remaining = 30 - files.reduce((sum, file) => sum + file.size, 0) / (1024 * 1024);

  return <div className="omni-selection">
    <div role="status">
      合计 ≤ 30 MiB · 剩余 {remaining > 0 && remaining < 0.01 ? "< 0.01" : Number(remaining.toFixed(2))} MiB
      {files.length > 0 && " · 同类按编号提交"}
    </div>
    <div className="omni-counts">{groups.map(({ kind, indices, limit }) =>
      <span key={kind}>{kind} {indices.length}/{limit}</span>)}</div>
    {groups.map(({ kind, indices }) => indices.length > 0 && <div className="omni-list" role="group" aria-label={kind} key={kind}>
      {indices.map((index, position) => {
        const file = files[index];
        const label = `${kind} ${position + 1}`;
        return <div className="omni-item" key={`${index}-${file.name}`}>
          <OmniPreview file={file} label={label} />
          {indices.length > 1 && <>
            <ActionButton variant="ghost" size="sm" aria-label={`前移${label}`} disabled={disabled || position === 0}
              onClick={() => move(index, indices[position - 1])}><ArrowUp size={16} /></ActionButton>
            <ActionButton variant="ghost" size="sm" aria-label={`后移${label}`} disabled={disabled || position === indices.length - 1}
              onClick={() => move(index, indices[position + 1])}><ArrowDown size={16} /></ActionButton>
          </>}
          <ActionButton variant="ghost" size="sm" aria-label={`移除${label} ${file.name}`} disabled={disabled}
            onClick={() => {
              const after = files.filter((_, i) => i !== index);
              setUndo({ before: files, after, label });
              onChange(after);
            }}><X size={16} aria-hidden="true" /></ActionButton>
        </div>;
      })}
    </div>)}
    {undo?.after === files && <ActionButton size="sm" disabled={disabled} onClick={() => {
      setUndo(undefined);
      onChange([...undo.before]);
    }}>撤销移除{undo.label}</ActionButton>}
  </div>;
}

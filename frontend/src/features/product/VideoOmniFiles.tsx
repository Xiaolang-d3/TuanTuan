import { useEffect, useState } from "react";
import { AudioLines, X } from "lucide-react";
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

/** 按提交顺序预览已验证的混合素材，移除和撤销时回传新的完整文件数组。 */
export function VideoOmniFiles({ files, onChange, disabled }: Props) {
  const [undo, setUndo] = useState<{ before: File[]; after: File[]; label: string }>();
  // 只允许撤销最近一次移除。父级替换列表后，即使切回旧数组也不能恢复旧记录。
  useEffect(() => {
    setUndo(previous => previous?.after === files ? previous : undefined);
  }, [files]);
  const counts = { 图片: 0, 视频: 0, 音频: 0 };
  const remaining = 30 - files.reduce((sum, file) => sum + file.size, 0) / (1024 * 1024);

  return <div className="omni-selection">
    <div role="status">
      合计 ≤ 30 MiB · 剩余 {remaining > 0 && remaining < 0.01 ? "< 0.01" : Number(remaining.toFixed(2))} MiB
      {files.length > 0 && " · 同类按编号提交"}
    </div>
    {files.length > 0 && <div className="omni-list">
      {files.map((file, index) => {
        const kind = file.type.startsWith("image/") ? "图片" : file.type.startsWith("video/") ? "视频" : "音频";
        const label = `${kind} ${++counts[kind]}`;
        return <div className="omni-item" key={`${index}-${file.name}`}>
          <OmniPreview file={file} label={label} />
          <ActionButton variant="ghost" size="sm" aria-label={`移除${label} ${file.name}`} disabled={disabled}
            onClick={() => {
              const after = files.filter((_, i) => i !== index);
              setUndo({ before: files, after, label });
              onChange(after);
            }}><X size={16} aria-hidden="true" /></ActionButton>
        </div>;
      })}
    </div>}
    {undo?.after === files && <ActionButton size="sm" disabled={disabled} onClick={() => {
      setUndo(undefined);
      onChange([...undo.before]);
    }}>撤销移除{undo.label}</ActionButton>}
  </div>;
}

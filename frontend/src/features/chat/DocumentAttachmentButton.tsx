import "./document-attachment.css";

/** 打开待发送或已发送的文档预览，始终保留完整文件名作为按钮名称。
 * @param props.actionLabel 按钮动作的无障碍名称前缀，默认为“预览”。
 */
export function DocumentAttachmentButton({ filename, onPreview, actionLabel = "预览" }: {
  filename: string;
  onPreview: () => void;
  actionLabel?: string;
}) {
  const fileType = filename.match(/\.([a-z0-9]{1,8})$/i)?.[1]?.toUpperCase() ?? "文件";
  return (
    <button type="button" className="document-attachment-button" onClick={onPreview}
      aria-label={`${actionLabel} ${filename}`} title={filename}>
      <span className="document-attachment-type" data-file-type={fileType}>{fileType}</span>
      <span className="document-attachment-name">{filename}</span>
    </button>
  );
}

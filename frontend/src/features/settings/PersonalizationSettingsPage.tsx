import { ImageGenerationProgress } from "../chat/ImageGenerationProgress";
import { IMAGE_PROGRESS_STYLES, setImageProgressStyle, useImageProgressStyle } from "../personalization/imageProgressStyle";
import "./personalization-settings.css";

export function PersonalizationSettingsPage() {
  const current = useImageProgressStyle();
  return <section className="personalization-settings" aria-labelledby="personalization-title">
    <header><h2 id="personalization-title">个性化</h2><p>调整对话里的界面细节。</p></header>
    <fieldset className="personalization-options"><legend>图片生成中的动画</legend>
      <p className="personalization-hint">在对话里生成或编辑图片时，结果出来之前显示这个动画。</p>
      <div className="personalization-grid">{IMAGE_PROGRESS_STYLES.map(({ value, title, description }) => <label key={value} className={`personalization-option ${current === value ? "is-selected" : ""}`}>
        <span className="personalization-preview"><ImageGenerationProgress variant={value} /></span>
        <span className="personalization-option-title"><strong>{title}</strong><input type="radio" name="image-progress-style" value={value} checked={current === value} onChange={() => setImageProgressStyle(value)} /></span>
        <small>{description}</small>
      </label>)}</div>
    </fieldset>
    <p className="personalization-note">修改立即生效，保存在当前设备；系统开启“减少动态效果”时动画会静止。</p>
  </section>;
}

import { useEffect, useState } from "react";
import { ActionButton } from "../../components/ui";
import type { VideoOptions } from "../../types";

const sources = { manual: "手动配置", provider: "服务声明", builtin: "内置配置", inferred: "自动识别", default: "默认配置" };
const modes = { text_to_video: "文生视频", image_to_video: "图生视频" };
const extras = { supportsEndFrame: "尾帧", supportsAudio: "音频", supportsMotionLevel: "运动强度" };
const formats = { pixels: "像素尺寸（size=1280x720）", size: "分辨率（size=768P）", resolution: "分辨率（resolution=768P）", auto: "由服务决定（不传尺寸）" };

type VideoParameters = Omit<VideoOptions, "source">;
type Draft = Omit<VideoParameters, "durations"> & { durations: string };

function toggle<T>(values: T[], value: T) {
  return values.includes(value) ? values.filter(item => item !== value) : [...values, value];
}

function validationMessage(video: VideoParameters) {
  if (!video.modes.length) return "请至少选择一种生成方式。";
  if (!video.aspectRatios.length) return "请至少选择一种画面比例。";
  if (!video.resolutions.length) return "请至少选择一种分辨率。";
  if (video.sizeFormat === "pixels" && video.resolutions.some(value => value !== "720p" && value !== "1080p")) return "像素尺寸仅支持 720P 和 1080P，请调整分辨率或传参方式。";
  if (video.sizeFormat === "auto" && video.resolutions.length > 1) return "由服务决定尺寸时只能选择一种分辨率。";
  if (video.durations.some(value => !Number.isInteger(value) || value < 2 || value > 30)) return "请输入 2 至 30 之间的整数时长，多个时长用逗号分隔。";
  return "";
}

/** 展示生效的视频参数，保存时提交手动配置，传入 null 恢复自动识别。 */
export function VideoParameterSettings({ options, disabled, onSave, onDirtyChange, onSavingChange }: {
  options: VideoOptions; disabled: boolean; onSave: (value: VideoParameters | null) => Promise<boolean>;
  onDirtyChange: (dirty: boolean) => void; onSavingChange: (saving: boolean) => void;
}) {
  const { source, ...parameters } = options;
  const baseline = { ...parameters, durations: options.durations.join(", ") };
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState("");
  const dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(baseline);
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  // 取消模型的视频能力后，编辑器会先于整个参数面板卸载。
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  const values = draft ?? baseline;
  const video = { ...values, durations: [...new Set(values.durations.trim().split(/[,，\s]+/).map(Number))] };
  const validation = draft ? validationMessage(video) : "";
  const features = Object.keys(extras) as (keyof typeof extras)[];
  function edit(next: Draft | null) {
    setDraft(next);
    setError("");
  }
  async function save(value: VideoParameters | null) {
    onSavingChange(true);
    try {
      if (await onSave(value)) return edit(null);
      setError("未确认保存，原有设置和修改已保留，请重试。");
    } catch {
      setError("保存失败，原有设置和修改已保留，请重试。");
    } finally {
      onSavingChange(false);
    }
  }
  if (options.unavailableReason) return <section className="model-output-settings video-parameters" aria-label="视频参数">
    <h4>视频参数 · 已停用</h4>
    <p>{options.unavailableReason}</p>
  </section>;
  if (options.fixedParameters) return <section className="model-output-settings video-parameters" aria-label="视频参数">
    <h4>视频参数 · 服务限定</h4>
    <p>{options.supportsReferenceVideo ? "参考视频 · 时长和画幅跟随源视频" :
      `${options.modes.map(mode => modes[mode]).join("、")} · ${options.aspectRatios.join("、")} · ${options.durations.join("、")} 秒`} · {options.resolutions.join("、").toUpperCase()}</p>
    {options.imageAspectRatios && <p>图生画幅 · {options.imageAspectRatios.join("、")}</p>}
    {options.followsFirstFrame && <p>{options.supportsOmni ? "首尾帧模式" : "图生"}画幅跟随首帧。</p>}
    {options.supportsOmni && <p>混合参考可选画幅，最多 9 张图片、3 段视频、3 段音频。</p>}
    <p>可用参数由服务商限定，请在视频工作台选择。</p>
  </section>;
  return <section className="model-output-settings video-parameters" aria-label="视频参数">
    <h4>视频参数 · {sources[source]}</h4>
    {options.sizeFormat === "auto" && !draft && <p>请求不指定分辨率，实际输出由服务决定。若服务要求指定尺寸，请按接口文档编辑传参方式。</p>}
    {draft ? <form className="unified-request-parameters" onSubmit={event => { event.preventDefault(); if (!disabled && !validation) void save(video); }}>
      <fieldset disabled={disabled}><legend>生成方式</legend>
        {(["text_to_video", "image_to_video"] as const).map(mode => <label key={mode}>
          <input type="checkbox" checked={draft.modes.includes(mode)} onChange={() => {
            const next = toggle(draft.modes, mode);
            edit({ ...draft, modes: next, supportsEndFrame: next.includes("image_to_video") && draft.supportsEndFrame });
          }} />{modes[mode]}</label>)}
      </fieldset>
      <fieldset disabled={disabled}><legend>画面比例</legend>
        {(["16:9", "9:16", "1:1"] as const).map(ratio => <label key={ratio}>
          <input type="checkbox" checked={draft.aspectRatios.includes(ratio)} onChange={() => edit({ ...draft, aspectRatios: toggle(draft.aspectRatios, ratio) })} />{ratio}</label>)}
      </fieldset>
      <fieldset disabled={disabled}><legend>分辨率</legend>
        {(["480p", "720p", "768p", "1080p", "4k"] as const).map(resolution => <label key={resolution}>
          <input type="checkbox" checked={draft.resolutions.includes(resolution)} onChange={() => edit({ ...draft, resolutions: toggle(draft.resolutions, resolution) })} />{resolution.toUpperCase()}</label>)}
      </fieldset>
      <div className="unified-connection-fields">
        <label>时长（秒）<input disabled={disabled} placeholder="例如 4, 5, 8" value={draft.durations} onChange={event => edit({ ...draft, durations: event.target.value })} /></label>
        <label>尺寸传参方式<select disabled={disabled} value={draft.sizeFormat} onChange={event => edit({ ...draft, sizeFormat: event.target.value as Draft["sizeFormat"] })}>
          {Object.entries(formats).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>
      </div>
      <fieldset disabled={disabled}><legend>可选功能</legend>
        {features.map(key => <label key={key}><input type="checkbox" checked={draft[key]} disabled={key === "supportsEndFrame" && !draft.modes.includes("image_to_video")} onChange={() => edit({ ...draft, [key]: !draft[key] })} />{extras[key]}</label>)}
      </fieldset>
      <p>请按服务文档填写，多个时长用逗号分隔。保存后，视频工作台将使用这些选项。</p>
      {validation && <div role="alert" className="unified-alert">{validation}</div>}
      <div className="unified-actions">
        <ActionButton type="submit" disabled={disabled || !!validation}>保存视频参数</ActionButton>
        <ActionButton disabled={disabled} onClick={() => edit(null)}>取消视频参数修改</ActionButton>
      </div>
    </form> : <>
      <p>{options.modes.map(mode => modes[mode]).join("、")} · {options.aspectRatios.join("、")} · {options.durations.join("、")} 秒 · {options.resolutions.join("、").toUpperCase()}</p>
      <p>{[formats[options.sizeFormat], ...features.filter(key => options[key]).map(key => extras[key])].join(" · ")}</p>
      <div className="unified-actions">
        <ActionButton disabled={disabled} onClick={() => edit(baseline)}>编辑视频参数</ActionButton>
        {source === "manual" && <ActionButton disabled={disabled} onClick={() => void save(null)}>恢复自动视频参数</ActionButton>}
      </div>
    </>}
    {error && <div role="alert" className="unified-alert">{error}</div>}
  </section>;
}

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  Activity, Aperture, ArrowUpRight, Check, ChevronDown, Clock, Copy, Film, Image,
  RefreshCw, RotateCcw, ScanLine, SlidersHorizontal, Type, Video, WandSparkles, X,
} from "lucide-react";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "../../components/ui/Dialog";
import { DropdownMenu, DropdownMenuContent } from "../../components/ui/DropdownMenu";
import { Popover, PopoverContent } from "../../components/ui/Popover";
import { useMediaQuery } from "../../hooks/useKeyboardHints";
import {
  defaultVideoResolution, VIDEO_MODE_TEXT, VIDEO_MOTION_TEXT,
  type VideoAspectRatio, type VideoMode, type VideoModelOption, type VideoMotionLevel, type VideoResolution,
  VIDEO_STYLE_PRESETS, type VideoStylePreset,
} from "./videoStudioApi";
import { VideoModelPicker } from "./VideoModelPicker";
import "./VideoComposer15.css";

/** 编辑中的视频描述与参数。视频编辑模式由工作区按参考视频接口提交。 */
export type VideoDraft15 = {
  mode: VideoMode | "video_edit";
  omni?: boolean;
  prompt: string;
  modelId: string;
  durationSec: number;
  aspectRatio: VideoAspectRatio;
  resolution: VideoResolution;
  withAudio: boolean;
  motionLevel: VideoMotionLevel;
  negativePrompt: string;
  seed: string;
  count: number;
  camera: string;
  style?: VideoStylePreset;
};

type ComposerProps = {
  draft: VideoDraft15;
  models: VideoModelOption[];
  onChange: (patch: Partial<VideoDraft15>) => void;
  onGenerate: () => void;
  submittedPrompt?: string;
  duplicate?: { done?: boolean; show: () => void; repeat: () => void };
  disabledReason?: string;
  reasonTone?: "hint" | "warning" | "error";
  busy?: boolean;
  children?: ReactNode;
  onExample?: () => void;
  onSettings?: () => void;
  saveStatus?: string;
  draftStatus?: string;
  hasOutput?: boolean;
};

const modes = [
  { mode: "text_to_video", label: VIDEO_MODE_TEXT.text_to_video, Icon: Type, hint: "描述你想看到的画面、动作和镜头运动…" },
  { mode: "image_to_video", label: VIDEO_MODE_TEXT.image_to_video, Icon: Image, hint: "描述画面如何动起来，例如风吹过草地，镜头慢慢拉远…" },
  { mode: "video_edit", label: "视频编辑", Icon: Video, hint: "描述想对参考视频做的修改…" },
] as const;
const movements = [
  ["", "translate(-4px,-3px) scale(1.15)"], ["固定", "none"], ["推进", "scale(1.35)"],
  ["拉远", "scale(.78)"], ["左移", "translateX(18px)"], ["右移", "translateX(-18px)"],
];
const ratioLabels = { "16:9": "横屏", "9:16": "竖屏", "1:1": "方形", "4:3": "经典", "3:4": "竖幅", "21:9": "超宽屏", "9:21": "长竖屏" };

function shape(value: string) {
  const [w, h] = value.split(":").map(Number);
  const style = w === h ? "square" : w < h ? "portrait" : w === 4 ? "classic" : "";
  return <i aria-hidden="true" className={`shape ${style}`} />;
}

type Portal = React.RefObject<HTMLDivElement | null>;

type Choice = { label: string; value: string | number | boolean; detail?: string; disabled?: boolean };
function Pick<T extends Choice>({ kind, title, icon, value, options, custom, portal, choose, disabled }: {
  kind: string;
  title: string;
  icon: ReactNode;
  value: Choice["value"];
  options: T[];
  custom?: boolean;
  portal: Portal;
  choose: (option: T) => void;
  disabled?: boolean;
}) {
  const current = options.find(option => option.value === value)?.label ?? String(value);
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger data-pick={kind} data-label={title} title={title} aria-label={`${title} ${current}`}
        className={`pick${custom ? " custom" : ""}`} disabled={disabled || !options.length}>
        {icon}<span>{kind === "time" ? `${value}s` : current}</span>
        {kind !== "time" && kind !== "ratio" && <ChevronDown />}
      </DropdownMenu.Trigger>
      <DropdownMenuContent id="picker" data-kind={kind} container={portal} sideOffset={7}>
        <small>{title}</small>
        {options.map(option => (
          <DropdownMenu.Item key={String(option.value)} render={<button type="button" />} nativeButton
            aria-pressed={option.value === value} disabled={option.disabled} onClick={() => choose(option)}>
            {kind === "ratio" && shape(option.label)}
            <span>{option.label}{option.detail && <small>{option.detail}</small>}</span>
            {option.value === value && <Check />}
          </DropdownMenu.Item>
        ))}
      </DropdownMenuContent>
    </DropdownMenu.Root>
  );
}

function CameraPicker({ portal, value, choose }: { portal: Portal; value: string; choose: (camera: string) => void }) {
  return (
    <Dialog>
      <DialogTrigger data-a="camera" className={`motion${value ? " custom" : ""}`} title="镜头运动">
        <Aperture />{value || "自动运镜"}
      </DialogTrigger>
      <DialogContent container={portal} backdropClassName="composerShade" className="cameraDialog15">
        <div className="spread"><DialogTitle>选择镜头运动</DialogTitle><DialogClose aria-label="关闭"><X /></DialogClose></div>
        <p className="muted">悬停或聚焦查看运动示意，选择后应用到当前草稿。</p>
        <div className="motionGrid">
          {movements.map(([name, transform]) => (
            <DialogClose key={name} aria-pressed={name === value} onClick={() => choose(name)}>
              <svg viewBox="0 0 160 86" aria-hidden="true">
                <g style={{ "--pan": transform } as CSSProperties}>
                  <circle cx="102" cy="31" r="17" fill="#ffae75" />
                  <path d="M-35 65L28 21L65 59L125 23L195 74V110H-35" fill="#a5b6ed" />
                  <path d="M-35 54L25 38L75 77L132 42L195 63V110H-35" fill="#5268af" />
                  <path d="M-35 75Q48 53 98 72T195 60V110H-35" fill="#263d79" />
                </g>
                <path d="M10 20V10H20 M140 10H150V20 M150 66V76H140 M20 76H10V66" stroke="white" fill="none" />
              </svg>
              <b>{name || "自动运镜"}</b>
            </DialogClose>
          ))}
        </div>
        <small>此处演示运镜方向，实际支持范围取决于模型。</small>
      </DialogContent>
    </Dialog>
  );
}

function MoreSettings({ draft, model, portal, onChange, free }: PickProps & { free: string }) {
  const mobile = useMediaQuery("(max-width: 620px)");
  // 与工作区的新草稿默认值比较：分辨率按模型默认，声音在支持时默认开启，只有改动过才标记。
  const custom = draft.count > 1 || (draft.style && draft.style !== "none") || draft.negativePrompt || (!model?.publicMediaUpload && draft.seed)
    || draft.motionLevel !== "normal" || (model && draft.resolution !== defaultVideoResolution(model))
    || Boolean(model?.supportsAudio && !model.nativeAudio && !draft.withAudio);
  const trigger = {
    "data-a": "more", title: "更多设置", "aria-label": custom ? "更多设置，已调整" : "更多设置",
    className: custom ? "custom" : "", children: <><SlidersHorizontal /><span>设置</span></>,
  };
  const controls = (
    <div className="extra">
      <strong>生成规格</strong>
      <Pick kind="batch" title="生成数量" value={draft.count} icon={<Copy />} portal={portal}
        options={[1, 2].map(value => ({ label: `${value} 个版本`, value }))} choose={({ value }) => onChange({ count: value })} />
      <Pick kind="res" title="分辨率" value={draft.resolution} icon={<ScanLine />} portal={portal}
        options={model?.resolutions.map(value => ({ label: value, value })) ?? []} disabled={model?.resolutions.length === 1}
        choose={({ value }) => onChange({ resolution: value })} />
      <strong>画面与声音</strong>
      <Pick kind="style" title="画面风格" value={draft.style ?? "none"} icon={<WandSparkles />} portal={portal}
        options={VIDEO_STYLE_PRESETS.map(item => ({ label: item.id === "none" ? "自然" : item.label, value: item.id }))}
        choose={({ value }) => onChange({ style: value })} />
      <Pick kind="audio" title="声音" value={Boolean(model?.nativeAudio || draft.withAudio)} icon={<Film />} portal={portal}
        options={[{ label: "静音", value: false }, { label: model?.nativeAudio ? "自带声音" : "有声", value: true }]}
        disabled={!model?.supportsAudio || model.nativeAudio} choose={({ value }) => onChange({ withAudio: value })} />
      {model?.supportsMotionLevel && <Pick kind="level" title="运动强度" value={draft.motionLevel} icon={<Activity />} portal={portal}
        options={(["gentle", "normal", "dynamic"] as const).map(value => ({ label: VIDEO_MOTION_TEXT[value], value }))}
        choose={({ value }) => onChange({ motionLevel: value })} />}
      <details className="advanced15">
        <summary>高级参数{(draft.negativePrompt || (!model?.publicMediaUpload && draft.seed)) && " · 已调整"}</summary>
        {!model?.publicMediaUpload && <label>随机种子<input value={draft.seed} placeholder="随机" onChange={event => onChange({ seed: event.target.value })} /></label>}
        <label>反向提示词<input value={draft.negativePrompt} placeholder="不希望出现的内容" onChange={event => onChange({ negativePrompt: event.target.value })} /></label>
      </details>
      <button type="button" className="bare reset15" disabled={!model || !custom} onClick={() => model && onChange({
        count: 1, resolution: defaultVideoResolution(model), withAudio: model.supportsAudio,
        motionLevel: "normal", style: "none", negativePrompt: "", seed: "",
      })}><RotateCcw />恢复默认设置</button>
      <small role="status">{draft.count === 2 ? "2 个版本 · 调用模型 2 次" : "1 个版本"}{free}</small>
    </div>
  );
  if (mobile) return (
    <Dialog>
      <DialogTrigger {...trigger} />
      <DialogContent id="settingsSheet" container={portal} backdropClassName="composerShade" aria-label="生成设置">
        <div className="sheetBar"><DialogTitle>生成设置</DialogTitle><DialogClose>完成</DialogClose></div>
        {controls}
      </DialogContent>
    </Dialog>
  );
  return (
    <Popover.Root>
      <Popover.Trigger {...trigger} />
      <PopoverContent container={portal} className="settings15" aria-label="生成设置" side="top" align="end" sideOffset={10}>
        {controls}
      </PopoverContent>
    </Popover.Root>
  );
}

type PickProps = Pick<ComposerProps, "draft" | "onChange"> & { model?: VideoModelOption; portal: Portal };

/** 渲染受控的视频编辑区，向工作区提交草稿变动与生成意图，素材控件由 children 提供。 */
export function VideoComposer15({
  draft, models, onChange, onGenerate, submittedPrompt, duplicate, disabledReason, reasonTone = "hint", busy, children, onExample, onSettings, saveStatus, draftStatus, hasOutput,
}: ComposerProps) {
  const portal = useRef<HTMLDivElement>(null);
  const prompt = useRef<HTMLTextAreaElement>(null);
  const polish = useRef<HTMLButtonElement>(null);
  const composing = useRef(false);
  const [writing, setWriting] = useState(false);
  const [phrases, setPhrases] = useState<string[]>();
  const preview = phrases !== undefined;
  const [error, setError] = useState("");
  const [undo, setUndo] = useState<{ before: string; after: string }>();
  const { mode, camera, prompt: text } = draft;
  const available = models.filter(item => mode === "video_edit" ? item.supportsReferenceVideo : !item.supportsReferenceVideo && item.modes.includes(mode));
  const model = available.find(item => item.id === draft.modelId);
  const usesFrames = mode === "image_to_video" && !draft.omni;
  const followsFrame = usesFrames && (model?.followsFirstFrame ||
    (model?.fixedParameters && model.name.toLowerCase() === "kling-v2-6"));
  const ratios = usesFrames ? model?.imageAspectRatios ?? model?.aspectRatios : model?.aspectRatios;
  // 远程服务没有可靠的单价数据，只在本地服务时说明不计费，其余情况不显示费用。
  const free = model?.isLocalFree ? " · 本地免费" : "";
  const calls = duplicate ? 1 : draft.count;
  const reason = disabledReason || model?.unavailableReason || (!model ? "请选择可用的视频模型" : "");
  const blocked = busy || !!reason || !text.trim();
  const viewLabel = duplicate?.done ? "查看成片" : "查看生成进度";
  const primaryAction = duplicate?.show ?? onGenerate;
  const primaryDisabled = !duplicate && blocked;
  const options = [
    ["运镜", camera ? `采用${camera}镜头` : "镜头平稳推进"],
    ["光线", "侧逆光勾勒主体轮廓"],
    ["景深", "背景由虚到实"],
  ];
  const base = text.trimEnd();
  const addition = phrases?.length ? `${/[。！？.!?，,]$/.test(base) ? "" : "。"}${phrases.join("，")}。` : "";
  const tooLong = (base + addition).length > 1500;

  const inputError = tooLong ? "追加后将超过 1500 字，请减少短语或精简描述。" : error;
  const tone = inputError ? "error" : reasonTone;

  useEffect(() => {
    setPhrases(undefined);
    setError("");
    setUndo(previous => previous?.after === text ? previous : undefined);
  }, [text, mode, camera]);

  useLayoutEffect(() => {
    const area = prompt.current!;
    const grow = () => {
      const top = area.scrollTop;
      area.style.height = "0px";
      area.style.height = `${Math.min(320, area.scrollHeight + 1)}px`;
      area.scrollTop = top;
    };
    grow();
    window.addEventListener("resize", grow);
    return () => window.removeEventListener("resize", grow);
  }, [text, writing, hasOutput]);

  function cancelPreview() {
    setPhrases(undefined);
    polish.current?.focus();
  }

  function offerPolish() {
    const message = !text.trim() ? "写下画面描述后才能补充镜头细节。" : "";
    setError(message);
    if (message) return prompt.current?.focus();
    setPhrases([]);
  }

  return (
    <>
      <div ref={portal} className="composerPortal15" />
      <section className={`editor${writing ? " writing" : ""}`} aria-label="视频编辑器" data-filled={Boolean(text.trim())}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setWriting(false); }}
        onKeyDown={event => {
          if (event.key === "Escape" && preview && !event.defaultPrevented && !event.nativeEvent.isComposing) cancelPreview();
        }}>
        <div className="spread">
          <div className="tabs" role="group" aria-label="创作模式">
            {modes.map(({ mode: next, label, Icon }, i) => (
              <button type="button" key={next} data-a={`mode${i}`} aria-pressed={mode === next}
                onClick={() => { if (mode !== next) onChange({ mode: next }); }}>
                <Icon />{label}{mode === next && <i className="slider" />}
              </button>
            ))}
          </div>
          {onExample && <button type="button" data-a="random" className="bare hide" onClick={onExample}><RefreshCw />换个灵感</button>}
        </div>
        {children}
        <div className="prompt" onClick={event => {
          if (event.target === event.currentTarget) prompt.current?.focus();
        }}>
          <textarea id="prompt" ref={prompt} rows={3} maxLength={1500} value={text} aria-label="画面描述" aria-describedby="err"
            placeholder={draft.omni ? "描述想如何结合参考素材、画面动作和声音…" : modes.find(item => item.mode === mode)?.hint} onChange={event => onChange({ prompt: event.target.value })}
            onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
            onFocus={() => setWriting(true)} onBlur={() => { composing.current = false; }}
            onKeyDown={event => {
              if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
              // 输入法候选确认期间，部分浏览器会先结束 composition 再派发 229。
              if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              if (!event.repeat && !primaryDisabled) primaryAction();
            }} />
          <div className="spread">
            {draftStatus && <span id="draftStatus" role="status">{draftStatus}</span>}
            {saveStatus && <span id="save15" className={saveStatus.includes("失败") ? "problem" : ""} role="status">{saveStatus}</span>}
            <span id="count" className={`count${text.length >= 1350 ? " near" : ""}`}>{text.length} / 1500</span>
            <div className="row">
              {undo?.after === text && <button type="button" data-a="undo" className="bare" onClick={() => {
                onChange({ prompt: undo.before });
                prompt.current?.focus();
              }}><RotateCcw />撤销</button>}
              {/* 只追加固定的运镜、光线、景深短语，不调用模型，所以不叫「AI 润色」。 */}
              <button type="button" ref={polish} data-a="polish" className="bare" title="选择要追加的运镜、光线或景深短语，预览后再决定"
                aria-expanded={preview} onClick={preview ? cancelPreview : offerPolish}><WandSparkles />补充镜头细节</button>
            </div>
          </div>
        </div>
        {preview && <section id="proposal" aria-label="镜头细节建议">
          <strong><WandSparkles />可追加的镜头细节</strong>
          <div className="phraseChoices" role="group" aria-label="选择要追加的短语">
            {options.map(([label, phrase]) => (
              <button type="button" key={label} aria-pressed={phrases.includes(phrase)} onClick={() => setPhrases(
                phrases.includes(phrase) ? phrases.filter(item => item !== phrase) : [...phrases, phrase],
              )}>{label} · {phrase}</button>
            ))}
          </div>
          <p>{base}<mark>{addition}</mark></p>
          <div className="row">
            <button type="button" autoFocus className="bare" onClick={cancelPreview}>保留原文</button>
            <button type="button" className="primary" disabled={!addition || tooLong} onClick={() => {
              setUndo({ before: text, after: base + addition });
              onChange({ prompt: base + addition });
              prompt.current?.focus();
            }}>采用建议</button>
          </div>
        </section>}
        {submittedPrompt && <details className="submittedPrompt">
          <summary>实际提交描述</summary>
          <p>{submittedPrompt}</p>
        </details>}
        <div id="err" className={tone} role={tone === "error" ? "alert" : "status"}>{inputError || (!busy && reason)}</div>
        <div className="rule" />
        <div className="params">
          <VideoModelPicker models={available} value={draft.modelId} portal={portal} onSettings={onSettings}
            onSelect={modelId => onChange({ modelId })} />
          {followsFrame ? <button type="button" className="pick" disabled title="画幅跟随首帧">跟随首帧</button> : <Pick
            title="画幅" kind="ratio" value={draft.aspectRatio} icon={shape(draft.aspectRatio)} portal={portal}
            disabled={ratios?.length === 1}
            options={ratios?.map(value => ({ label: value, value, detail: ratioLabels[value] })) ?? []}
            choose={({ value }) => onChange({ aspectRatio: value })} />}
          <Pick title="时长" kind="time" value={draft.durationSec} icon={<Clock className="durationIcon" />} portal={portal}
            disabled={model?.durations.length === 1} options={model?.durations.map(value => ({ label: `${value} 秒`, value })) ?? []}
            choose={({ value }) => onChange({ durationSec: value })} />
          <CameraPicker portal={portal} value={camera} choose={value => onChange({ camera: value })} />
          <MoreSettings draft={draft} model={model} portal={portal} onChange={onChange} free={free} />
          {duplicate && <button type="button" className="repeatVideo" disabled={blocked} onClick={duplicate.repeat}>再生成一版</button>}
          <button key={duplicate ? "view" : "generate"} type="button" data-a="generate" aria-keyshortcuts="Control+Enter Meta+Enter" disabled={primaryDisabled}
            className={`primary${primaryDisabled && !busy ? " idle" : ""}`} title={duplicate ? `${viewLabel} (Ctrl / ⌘ + Enter)` : reason || "生成视频 (Ctrl / ⌘ + Enter)"}
            onClick={primaryAction}>
            {duplicate ? viewLabel : busy ? <><RefreshCw />生成中</> : <>{hasOutput || draftStatus ? "再次生成" : "生成视频"}{draft.count > 1 && " ×2"}<ArrowUpRight /></>}
          </button>
        </div>
        <div className="generationSummary" role="status">
          {duplicate && "再生成时 · "}{calls} 版 · 每版 {draft.durationSec} 秒 · 调用 {calls} 次{free}
        </div>
      </section>
    </>
  );
}

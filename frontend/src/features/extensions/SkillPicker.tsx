import { Feedback } from "../../components/ui/Feedback";
import { useContext, useEffect, useState } from "react";
import { ArrowUpRight, BookOpen } from "lucide-react";
import { Popover, PopoverContent } from "../../components/ui/Popover";
import { useExtensionPreview } from "./ExtensionPreviewContext";
import type { ImageStudioApi } from "../product/imageStudioApi";
import "./extensions.css";

export type ImageModeProps = {
  selectedSkillId?: string | null;
  onSelectSkill?: (id: string | null) => void;
  imageOptions?: ImageStudioApi["options"];
};

/** 检查所选生图技能的模型可用性，仅在不可用时返回提示。 */
export function useImageMode({ selectedSkillId, imageOptions }: ImageModeProps) {
  const active = selectedSkillId === "imagegen";
  const [result, setResult] = useState<{ available: boolean; error?: string }>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    setResult(undefined);
    if (!active || !imageOptions) return;
    const controller = new AbortController();
    void imageOptions(controller.signal).then(({ models, default_profile_id }) => {
      if (controller.signal.aborted) return;
      setResult({ available: models.some(model => model.id === default_profile_id) });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setResult({ available: false, error: error instanceof Error ? error.message : "图片模型读取失败" });
    });
    return () => controller.abort();
  }, [active, imageOptions, attempt]);
  const blocked = active && !!imageOptions && !result?.available;
  const issue = blocked && result && <div className="composer-image-issue" role="alert">
    {result.error ? <>{result.error}<button type="button" onClick={() => retry(n => n + 1)}>重新检查</button></>
      : <>暂无可用的图片生成模型<a href="#/settings/model">模型设置</a></>}
  </div>;
  return { active, blocked, issue };
}

/** 选择或取消当前技能，并向工作区提示生效的选择。 */
export function SkillPicker({
  selectedSkillId,
  onSelectSkill,
  side = "top",
  disabled = false,
}: {
  selectedSkillId?: string | null;
  onSelectSkill?: (id: string | null) => void;
  side?: "top" | "bottom";
  disabled?: boolean;
}) {
  const preview = useExtensionPreview();
  const feedback = useContext(Feedback);
  const [open, setOpen] = useState(false);
  const selected = preview.items.find(item => item.id === selectedSkillId)?.name ?? (selectedSkillId === "imagegen" ? "生图与改图" : undefined);
  const skills = preview.isPreview ? [] : preview.items.filter((item) => item.kind === "skill" && item.enabled && item.user_invocable !== false);

  return <div className="extension-skill-picker">
    <Popover.Root open={open} onOpenChange={(next) => {
      if (next) void preview.refresh().catch(() => undefined);
      setOpen(next);
    }}>
      <Popover.Trigger className="composer-tool" aria-label="技能" disabled={disabled} data-selected={selected ? "true" : undefined} title={selected ? `当前技能：${selected}` : "选择技能"}><BookOpen size={17} /><span>{selected || "技能"}</span></Popover.Trigger>
      <PopoverContent className="extension-skill-popover" aria-label="可用技能" side={side} sideOffset={14}>
        {preview.loading ? <p role="status" className="extension-skill-state">正在读取技能…</p> : null}
        {preview.error ? <p className="extension-error" role="alert">{preview.error}</p> : null}
        <ul className="extension-skill-list" aria-label="可选技能">
          {skills.map((item) => <li key={item.id}><Popover.Close className="extension-skill-option" title={item.description} aria-pressed={selectedSkillId === item.id} onClick={() => {
            if (!onSelectSkill) return;
            const clear = selectedSkillId === item.id;
            onSelectSkill(clear ? null : item.id);
            feedback?.add({ id: "skill-choice", title: clear ? "已取消技能" : "已选择技能 · " + item.name, timeout: 2600 });
          }}>
            <span className="extension-skill-option-icon" aria-hidden="true"><BookOpen size={16} /></span><span className="extension-skill-option-name">{item.name}</span>
          </Popover.Close></li>)}
        </ul>
        {!preview.isPreview && !skills.length && !preview.loading && !preview.error ? <p className="extension-skill-empty">暂无启用的技能</p> : null}
        <a className="extension-skill-manage" href="#/settings/extensions" onClick={() => setOpen(false)}>管理技能<ArrowUpRight size={14} aria-hidden="true" /></a>
      </PopoverContent>
    </Popover.Root>
  </div>;
}
